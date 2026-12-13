//! A channel that comes back releases its queue at once, and what went stale while it was down is checked again
//! before it leaves: a system error the chat already moved past, an old progress notice, a duplicated reply.
use async_trait::async_trait;
use jarvis_channels::channel::{Channel, Inbound, SendResult};
use jarvis_channels::outbox::{Outbox, release_channel};
use jarvis_channels::store::{self, Db};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc::UnboundedSender;

const HOUR: i64 = 3_600_000;
const GROUP: &str = "120363000000000000@g.us";

#[derive(Default)]
struct Recorder {
    sent: Mutex<Vec<String>>,
}

#[async_trait]
impl Channel for Recorder {
    fn name(&self) -> &str {
        "whatsapp"
    }
    async fn start(&self, _: UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, chat: &str, text: &str, _: Option<&str>) -> SendResult {
        self.sent.lock().unwrap().push(format!("{chat} {text}"));
        SendResult::ok_id("wa-1")
    }
    async fn stop(&self) {}
}

fn setup() -> (Db, Arc<Recorder>, Outbox) {
    static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let home = std::env::temp_dir().join(format!("channels-ripartenza-{}-{}", std::process::id(), N.fetch_add(1, std::sync::atomic::Ordering::SeqCst)));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).unwrap();
    let db = store::open(home.join("channels.sqlite").to_str().unwrap()).unwrap();
    let ch = Arc::new(Recorder::default());
    let channels: HashMap<String, Arc<dyn Channel>> = HashMap::from([("whatsapp".to_string(), ch.clone() as Arc<dyn Channel>)]);
    let outbox = Outbox::new(db.clone(), channels, None);
    (db, ch, outbox)
}

/// A pending row born `age` ms ago whose retry time is still 20 minutes away, as after a night of failures.
fn queue(db: &Db, chat: &str, text: &str, origin: &str, age: i64) -> i64 {
    let now = store::now_ms();
    let c = db.lock().unwrap();
    c.execute(
        "INSERT INTO outbox (channel, chat, text, origin, status, attempts, next_at, created) VALUES ('whatsapp', ?1, ?2, ?3, 'pending', 13, ?4, ?5)",
        (chat, text, origin, now + 20 * 60_000, now - age),
    )
    .unwrap();
    c.last_insert_rowid()
}

fn status(db: &Db, id: i64) -> String {
    db.lock().unwrap().query_row("SELECT status FROM outbox WHERE id = ?1", [id], |r| r.get(0)).unwrap()
}

#[tokio::test]
async fn reconnect_sends_only_the_answer_not_the_old_error() {
    let (db, ch, outbox) = setup();
    let err = queue(&db, "c1", "❌ Non riesco a rispondere ora: riprova tra qualche minuto.", "turno:1", 7 * HOUR);
    let ans = queue(&db, "c1", "Ecco la risposta", "turno:2", 6 * HOUR);
    outbox.tick().await;
    assert!(ch.sent.lock().unwrap().is_empty(), "before the reconnect the retry time holds the answer");
    assert_eq!(release_channel(&db, "whatsapp"), 1, "the stale error was already dropped, only the answer is released");
    outbox.tick().await;
    assert_eq!(ch.sent.lock().unwrap().clone(), vec!["c1 Ecco la risposta".to_string()]);
    assert_eq!((status(&db, err).as_str(), status(&db, ans).as_str()), ("superato", "sent"));
}

#[tokio::test]
async fn an_error_with_no_later_answer_still_goes_out() {
    let (db, ch, outbox) = setup();
    queue(&db, "c1", "❌ Non riesco a rispondere ora: riprova tra qualche minuto.", "turno:1", 2 * HOUR);
    release_channel(&db, "whatsapp");
    outbox.tick().await;
    assert_eq!(ch.sent.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn an_error_followed_only_by_a_job_notice_or_a_cron_line_still_goes_out() {
    let (db, ch, outbox) = setup();
    queue(&db, "c1", "❌ Non riesco a rispondere ora: riprova tra qualche minuto.", "turno:1", 2 * HOUR);
    queue(&db, "c1", "esito di un altro lavoro", "bg:9:esito", HOUR);
    queue(&db, "c1", "riga di un cron", "cron:3", HOUR);
    release_channel(&db, "whatsapp");
    outbox.tick().await;
    assert_eq!(ch.sent.lock().unwrap().first().map(String::as_str), Some("c1 ❌ Non riesco a rispondere ora: riprova tra qualche minuto."));
}

#[tokio::test]
async fn only_the_newest_progress_notice_of_a_job_goes_out() {
    let (db, ch, outbox) = setup();
    let old = queue(&db, "c1", "⏳ lavoro: 15 minuti", "bg:7:15", 40 * 60_000);
    queue(&db, "c1", "⏳ lavoro: 45 minuti", "bg:7:45", 10 * 60_000);
    queue(&db, "c1", "⏳ altro lavoro", "bg:8:15", 10 * 60_000);
    release_channel(&db, "whatsapp");
    outbox.tick().await;
    let sent = ch.sent.lock().unwrap().clone();
    assert_eq!(sent, vec!["c1 ⏳ lavoro: 45 minuti".to_string(), "c1 ⏳ altro lavoro".to_string()]);
    assert_eq!(status(&db, old), "superato");
}

#[tokio::test]
async fn two_replies_to_the_same_incoming_message_send_only_the_newest() {
    let (db, ch, outbox) = setup();
    {
        let c = db.lock().unwrap();
        let ins = "INSERT INTO turns (id, key, channel, chat, chat_type, text, status, created, meta) VALUES (?1, 'k', 'whatsapp', 'c1', 'dm', '', 'done', 1, '{\"msg_id\":\"MSG-A\"}')";
        c.execute(ins, [10]).unwrap();
        c.execute(ins, [11]).unwrap();
        c.execute("INSERT INTO turns (id, key, channel, chat, chat_type, text, status, created, meta) VALUES (12, 'k', 'whatsapp', 'c1', 'dm', '', 'done', 1, '{\"msg_id\":\"MSG-B\"}')", []).unwrap();
    }
    let first = queue(&db, "c1", "risposta vecchia", "turno:10", 50 * 60_000);
    queue(&db, "c1", "risposta nuova", "invio:11", 49 * 60_000);
    queue(&db, "c1", "altro messaggio", "turno:12", 48 * 60_000);
    release_channel(&db, "whatsapp");
    outbox.tick().await;
    assert_eq!(ch.sent.lock().unwrap().clone(), vec!["c1 risposta nuova".to_string(), "c1 altro messaggio".to_string()]);
    assert_eq!(status(&db, first), "superato");
}

#[tokio::test]
async fn a_superseded_group_message_goes_to_the_owner_in_one_line() {
    let (db, ch, outbox) = setup();
    *outbox.owner_dm.lock().unwrap() = Some(("whatsapp".into(), "owner".into()));
    queue(&db, GROUP, "❌ Non riesco a rispondere ora: riprova tra qualche minuto.", "turno:1", 7 * HOUR);
    queue(&db, GROUP, "Risposta vera", "turno:2", 6 * HOUR);
    release_channel(&db, "whatsapp");
    outbox.tick().await;
    outbox.tick().await;
    let sent = ch.sent.lock().unwrap().clone();
    assert!(sent.contains(&format!("{GROUP} Risposta vera")), "{sent:?}");
    let dm: Vec<_> = sent.iter().filter(|s| s.starts_with("owner ")).collect();
    assert_eq!(dm.len(), 1, "{sent:?}");
    assert!(dm[0].contains("Non mandato") && dm[0].contains("Non riesco a rispondere"), "{dm:?}");
    assert!(!sent.iter().any(|s| s.starts_with(GROUP) && s.contains("❌")), "{sent:?}");
}
