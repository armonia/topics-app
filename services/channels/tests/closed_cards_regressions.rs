//! Regression tests for three channel failures that were closed without a test: private Discord messages lost after a
//! connection gap, double sends after a restart (and sends from superseded turns), and WhatsApp alerts that never left.
//! Each one fails when its cure is taken out (see the comments on each test).
use async_trait::async_trait;
use jarvis_channels::channel::{Channel, Inbound, SendResult};
use jarvis_channels::outbox::{Outbox, delivery_id};
use jarvis_channels::store::{self, Db};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc::UnboundedSender;

/// A channel that records the chat, text and delivery id of every send, and always delivers.
#[derive(Default)]
struct Recorder {
    name: &'static str,
    sent: Mutex<Vec<(String, String, String)>>,
}

#[async_trait]
impl Channel for Recorder {
    fn name(&self) -> &str {
        self.name
    }
    async fn start(&self, _: UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, chat: &str, text: &str, thread: Option<&str>) -> SendResult {
        self.send_once(chat, text, thread, "").await
    }
    async fn send_once(&self, chat: &str, text: &str, _: Option<&str>, delivery: &str) -> SendResult {
        let mut sent = self.sent.lock().unwrap();
        sent.push((chat.to_string(), text.to_string(), delivery.to_string()));
        SendResult::ok_id(format!("r-{}", sent.len()))
    }
    async fn stop(&self) {}
}

fn home(name: &str) -> (PathBuf, Db) {
    let dir = std::env::temp_dir().join(format!("channels-closed-{name}-{}-{}", std::process::id(), store::now_ms()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    (dir, db)
}

/// Points the home's engine.json at a local listener nobody answers, so no test of this file can reach a real Topics
/// server (without engine.json the address falls back to the default one). The listener tells whether anything knocked.
fn quiet_engine(dir: &Path) -> std::net::TcpListener {
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    l.set_nonblocking(true).unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    std::fs::write(dir.join("engine.json"), serde_json::json!({ "topics": url }).to_string()).unwrap();
    l
}

fn outbox_over(db: &Db, ch: &Arc<Recorder>, now: &Arc<AtomicI64>) -> Outbox {
    let n = Arc::clone(now);
    let channels: HashMap<String, Arc<dyn Channel>> = HashMap::from([(ch.name.to_string(), ch.clone() as Arc<dyn Channel>)]);
    Outbox::new(db.clone(), channels, Some(Arc::new(move || n.load(Ordering::SeqCst))))
}

fn said_by_health(home: &Path) -> String {
    let mut said = String::new();
    let mut diary = String::new();
    assert!(jarvis_channels::health::round(home, store::now_ms(), &mut |t| said.push_str(&format!("{t}\n")), &mut |t, _| {
        diary.push_str(&format!("{t}\n"));
        true
    }));
    said + &diary
}

/// Private Discord messages lost after a gap. Discord does not list a bot's private chats, so the gap recovery re-reads
/// the ones already seen. Cure: `store::dm_chats` takes them from the turns AND from the messages stopped before a turn
/// (a private chat that never got a turn was lost for good). Without the second source "333" disappears.
#[test]
fn the_gap_recovery_rereads_private_chats_seen_as_turns_and_as_stopped_messages() {
    let (dir, db) = home("dm-gap");
    {
        let c = db.lock().unwrap();
        let ins = "INSERT INTO turns (key, channel, chat, chat_type, text, status, created) VALUES (?1, ?2, ?3, ?4, '', 'done', 1)";
        c.execute(ins, ("k1", "discord", "111", "dm")).unwrap();
        c.execute(ins, ("k2", "discord", "222", "group")).unwrap();
        c.execute(ins, ("k3", "whatsapp", "999", "dm")).unwrap();
    }
    store::note(&db, "fermato:dm_non_ammesso", "discord:default:333 u1 «hello»");
    store::note(&db, "fermato:dm_non_ammesso", "discord:other:444 u2");
    assert_eq!(store::dm_chats(&db, "discord"), ["111", "333"], "turns and stopped messages, no groups, no other channel");
    assert_eq!(store::dm_chats(&db, "discord:other"), ["444"]);
    std::fs::remove_dir_all(&dir).ok();
}

/// Double sends after a restart, and sends from old turns. Cures: (1) a row left `sending` by a crash goes out again
/// under the SAME delivery id, so the channel drops the second copy; (2) a reply of an old turn is dropped when a newer
/// turn answered the same incoming message. Without (1) the id changes per attempt, without (2) both replies go out.
#[tokio::test]
async fn a_restart_resends_under_the_same_delivery_id_and_an_old_turn_reply_is_dropped() {
    let (dir, db) = home("double");
    let ch = Arc::new(Recorder { name: "discord", ..Default::default() });
    let now = Arc::new(AtomicI64::new(store::now_ms()));
    let old = now.load(Ordering::SeqCst) - 3_600_000;
    let (crashed, stale, fresh) = {
        let c = db.lock().unwrap();
        let turn = "INSERT INTO turns (key, channel, chat, chat_type, text, status, created, meta) VALUES (?1, 'discord', '55', 'group', 'q', 'done', ?2, '{\"msg_id\":\"m1\"}')";
        c.execute(turn, ("a", old)).unwrap();
        let t_old = c.last_insert_rowid();
        c.execute(turn, ("b", old + 1)).unwrap();
        let t_new = c.last_insert_rowid();
        let out = "INSERT INTO outbox (channel, chat, text, origin, status, next_at, created) VALUES ('discord', ?1, ?2, ?3, ?4, ?5, ?6)";
        c.execute(out, ("77", "crashed mid-send", "manda:", "sending", old, old)).unwrap();
        let crashed = c.last_insert_rowid();
        c.execute(out, ("55", "answer of the old turn", format!("turno:{t_old}"), "pending", old, old)).unwrap();
        let stale = c.last_insert_rowid();
        c.execute(out, ("55", "answer of the new turn", format!("turno:{t_new}"), "pending", old, old + 1)).unwrap();
        (crashed, stale, c.last_insert_rowid())
    };
    // the restart: a new Outbox over the same database puts the interrupted row back in the queue
    let outbox = outbox_over(&db, &ch, &now);
    outbox.tick().await;
    let sent = ch.sent.lock().unwrap().clone();
    let created: i64 = db.lock().unwrap().query_row("SELECT created FROM outbox WHERE id = ?1", [crashed], |r| r.get(0)).unwrap();
    assert!(sent.contains(&("77".into(), "crashed mid-send".into(), delivery_id(crashed, created))), "{sent:?}");
    assert!(sent.iter().any(|s| s.1 == "answer of the new turn"), "{sent:?}");
    assert!(!sent.iter().any(|s| s.1 == "answer of the old turn"), "old turn must not send: {sent:?}");
    let status = |id: i64| -> String { db.lock().unwrap().query_row("SELECT status FROM outbox WHERE id = ?1", [id], |r| r.get(0)).unwrap() };
    assert_eq!((status(stale).as_str(), status(fresh).as_str()), ("superato", "sent"));
    std::fs::remove_dir_all(&dir).ok();
}

/// WhatsApp alerts that never left: a message waiting in the queue for over 15 minutes means the channel is stuck even
/// if the session looks alive, and `health` must say so. Cure: the «fermi in coda» check in `health::round`.
#[test]
fn health_reports_a_whatsapp_message_stuck_in_the_queue_for_over_fifteen_minutes() {
    let (dir, db) = home("wa-stuck");
    let _engine = quiet_engine(&dir); // health asks Topics which chats stream: it must knock here, never on a real server
    let t = store::now_ms();
    let ins = "INSERT INTO outbox (channel, chat, text, origin, status, next_at, created) VALUES ('whatsapp', '300000000000', 'alert', 'manda:', 'pending', ?1, ?1)";
    db.lock().unwrap().execute(ins, [t - 5 * 60_000]).unwrap();
    assert!(!said_by_health(&dir).contains("fermi in coda"), "five minutes is not stuck");
    db.lock().unwrap().execute(ins, [t - 20 * 60_000]).unwrap();
    let h = said_by_health(&dir);
    assert!(h.contains("messaggi fermi in coda su whatsapp da oltre 15 minuti"), "{h}");
    std::fs::remove_dir_all(&dir).ok();
}
