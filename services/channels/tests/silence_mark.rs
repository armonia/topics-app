// Card 260bfab0: a turn closed by the real queue writes its chosen silence (NO_REPLY, or a handoff to Jarvis) in
// `turns.silence`, and the health query counts every other quiet end as lost. The engine is a script on a file DB.
use async_trait::async_trait;
use jarvis_channels::channel::{Channel, Inbound, SendResult};
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::{Group, Rules};
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{TurnConfig, TurnQueue};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::mpsc::UnboundedSender;

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");
const GROUP: &str = "120363000000000001@g.us";

struct Fake;

#[async_trait]
impl Channel for Fake {
    fn name(&self) -> &str {
        "whatsapp"
    }
    async fn start(&self, _: UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, _chat: &str, _text: &str, _: Option<&str>) -> SendResult {
        SendResult::ok_id("out-1".to_string())
    }
    async fn stop(&self) {}
}

fn run(tag: &str, script: &str) -> (PathBuf, Db, Arc<TurnQueue>, Arc<Outbox>) {
    let dir = std::env::temp_dir().join(format!("jc-silence-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    let channels: HashMap<String, Arc<dyn Channel>> = HashMap::from([("whatsapp".to_string(), Arc::new(Fake) as Arc<dyn Channel>)]);
    let outbox = Arc::new(Outbox::new(db.clone(), channels, None));
    let rules = Rules {
        groups: vec![Group { channel: "whatsapp".into(), chat: GROUP.into(), active: true, mention: false, ..Default::default() }],
        ..Default::default()
    };
    let cmd = vec!["sh".into(), "-c".into(), format!("export JARVIS_CHANNELS_HOME='{}' BIN='{BIN}'; {script}", dir.display())];
    let queue = TurnQueue::new(db.clone(), outbox.clone(), TurnConfig { cmd, max_seconds: 20 }, rules);
    (dir, db, queue, outbox)
}

fn guest(text: &str, id: &str) -> Inbound {
    Inbound {
        channel: "whatsapp".into(),
        account: "default".into(),
        chat: GROUP.into(),
        user: "390000000009@s.whatsapp.net".into(),
        user_name: Some("Cliente".into()),
        chat_type: "group",
        text: text.into(),
        msg_id: Some(id.into()),
        ..Default::default()
    }
}

fn lost(dir: &std::path::Path) -> Vec<String> {
    jarvis_channels::health::problems(dir, store::now_ms()).unwrap().into_iter().filter(|l| l.contains("senza silenzio voluto")).collect()
}

#[tokio::test]
async fn a_turn_that_chooses_silence_is_marked_and_not_lost() {
    let (dir, db, queue, outbox) = run("chosen", "cat >/dev/null; echo NO_REPLY");
    queue.receive(&guest("ok grazie", "m1"));
    queue.idle().await;
    outbox.tick().await;
    let marks: Vec<Option<String>> = {
        let c = db.lock().unwrap();
        let mut q = c.prepare("SELECT silence FROM turns WHERE status = 'done' AND key NOT LIKE 'jarvis:%'").unwrap();
        q.query_map([], |r| r.get(0)).unwrap().flatten().collect()
    };
    assert_eq!(marks, [Some("voluto".to_string())]);
    assert!(lost(&dir).is_empty(), "{:?}", lost(&dir));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_walled_turn_that_hands_over_to_jarvis_is_marked_as_chosen_silence() {
    let script = r#"cat >/dev/null
if [ "$JARVIS_TURN_WALLED" = 1 ]; then printf 'Passo.\nPER JARVIS: controlla il manuale.\n'; else echo NO_REPLY; fi"#;
    let (dir, db, queue, outbox) = run("handoff", script);
    queue.receive(&guest("serve il manuale", "m1"));
    queue.idle().await;
    outbox.tick().await;
    let walled: Option<String> = db.lock().unwrap().query_row("SELECT silence FROM turns WHERE key NOT LIKE 'jarvis:%' AND status = 'done'", [], |r| r.get(0)).unwrap();
    assert_eq!(walled.as_deref(), Some("voluto"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_turn_that_ends_without_a_message_and_without_the_mark_is_lost() {
    let (dir, db, queue, outbox) = run("lost", "cat >/dev/null; echo ''");
    queue.receive(&guest("ciao", "m1"));
    queue.idle().await;
    outbox.tick().await;
    let marked: i64 = db.lock().unwrap().query_row("SELECT COUNT(*) FROM turns WHERE silence IS NOT NULL", [], |r| r.get(0)).unwrap();
    assert_eq!(marked, 0);
    assert_eq!(lost(&dir).len(), 1, "{:?}", lost(&dir));
    let _ = std::fs::remove_dir_all(&dir);
}
