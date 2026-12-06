// «Sta scrivendo» per i lavori in background: command e agent sì, pid e cron no, un lavoro chiuso non più.
use async_trait::async_trait;
use jarvis_channels::bg::{self, NewJob};
use jarvis_channels::channel::{Activity, Capabilities, Channel, Inbound, SendResult};
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::Rules;
use jarvis_channels::store;
use jarvis_channels::turn::{Meta, TurnConfig, TurnQueue};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc::UnboundedSender;

#[derive(Default)]
struct Fake {
    seen: Mutex<Vec<(String, Option<String>, Activity)>>,
}

#[async_trait]
impl Channel for Fake {
    fn name(&self) -> &str {
        "discord"
    }
    // ⏳ sul messaggio d'origine lo mette chi dichiara di reagire (qui il finto lo dichiara: il nome non conta)
    fn capabilities(&self) -> Capabilities {
        Capabilities { edits: true, reacts: true }
    }
    async fn start(&self, _: UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, _: &str, _: &str, _: Option<&str>) -> SendResult {
        SendResult::ok()
    }
    async fn show_activity(&self, chat: &str, _: Option<&str>, msg: Option<&str>, s: Activity) {
        self.seen.lock().unwrap().push((chat.into(), msg.map(str::to_string), s));
    }
    async fn stop(&self) {}
}

fn setup(name: &str) -> (Arc<TurnQueue>, store::Db, Arc<Fake>) {
    let dir = std::env::temp_dir().join(format!("jc-typing-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    let fake = Arc::new(Fake::default());
    let mut channels: HashMap<String, Arc<dyn Channel>> = HashMap::new();
    channels.insert("discord".into(), fake.clone());
    let outbox = Arc::new(Outbox::new(db.clone(), channels, None));
    let cfg = TurnConfig { cmd: vec!["/bin/true".into()], max_seconds: 5 };
    (TurnQueue::new(db.clone(), outbox, cfg, Rules::default()), db, fake)
}

fn add(db: &store::Db, key: &str, chat: &str, kind: &str, reference: &str) -> i64 {
    let meta = Meta { msg_id: Some("m1".into()), ..Default::default() };
    bg::register(
        db,
        &NewJob { turn_id: 1, key, channel: "discord", chat, thread: None, chat_type: "dm", topic_id: "T", kind, reference, label: "x", eta_min: None, meta: &serde_json::to_string(&meta).unwrap(), wakes: true, started: 1 },
    )
    .unwrap()
}

async fn settle_tasks() {
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
}

fn count(f: &Fake, s: Activity) -> usize {
    f.seen.lock().unwrap().iter().filter(|(_, _, a)| *a == s).count()
}

#[tokio::test]
async fn command_job_types_once_per_chat() {
    let (q, db, f) = setup("cmd");
    add(&db, "discord:c1", "c1", "command", "p1");
    add(&db, "discord:c1", "c1", "agent", "a1");
    q.bg_typing(100_000);
    settle_tasks().await;
    assert_eq!(count(&f, Activity::Typing), 1, "uno solo per chat");
    q.bg_typing(101_000);
    settle_tasks().await;
    assert_eq!(count(&f, Activity::Typing), 1, "non prima di 8 s");
    q.bg_typing(108_500);
    settle_tasks().await;
    assert_eq!(count(&f, Activity::Typing), 2);
    assert_eq!(count(&f, Activity::Working), 2, "⏳ una volta per lavoro");
}

#[tokio::test]
async fn pid_and_cron_jobs_stay_silent() {
    let (q, db, f) = setup("pid");
    add(&db, "discord:c1", "c1", "pid", "7");
    add(&db, "cron:daily", "c2", "command", "p2");
    q.bg_typing(100_000);
    settle_tasks().await;
    assert!(f.seen.lock().unwrap().is_empty());
}

#[tokio::test]
async fn closed_job_stops_and_gets_outcome() {
    let (q, db, f) = setup("closed");
    let id = add(&db, "discord:c1", "c1", "command", "p1");
    q.bg_typing(100_000);
    bg::settle(&db, id, "ended", Some(0), 105_000);
    q.bg_typing(120_000);
    settle_tasks().await;
    assert_eq!(count(&f, Activity::Typing), 1);
    assert_eq!(count(&f, Activity::Done), 1);
    q.bg_typing(140_000);
    settle_tasks().await;
    assert_eq!(count(&f, Activity::Typing), 1);
    assert_eq!(count(&f, Activity::Done), 1);
}
