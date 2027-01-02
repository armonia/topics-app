//! The services over fake ports: who is woken, what is sent, and only once.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, Connection};

use super::digest::apply::CardCommentResult;
use super::digest::items::{CardDetail, DigestRow, JobSummary};
use super::digest::render::LocalClock;
use super::digest::service::DigestService;
use super::digest::state::DigestState;
use super::fakes::{lock, FakeMail, SqlRegister};
use super::js;
use super::ledger::{MailLedger, MailPayload};
use super::send::{MailSend, MailSendOptions, MailTask};
use super::waits::routes::mail_wait_screen_routes;
use super::waits::store::{NewWait, WaitMailbox, WaitMessage};
use super::waits::wake::*;
use super::waits::wiring::mail_waits;
use crate::api::WaitOwnerKind;
use crate::ports::*;

const NOW: i64 = 1_795_860_000_000;

fn block<T>(future: impl std::future::Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap().block_on(future)
}

fn database() -> Arc<Mutex<Connection>> {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, archived INTEGER DEFAULT 0, wait_reason TEXT, project_id TEXT);
         CREATE TABLE mail_inbox_state (mailbox TEXT PRIMARY KEY, failures INTEGER DEFAULT 0, last_error TEXT);
         CREATE TABLE mail_messages (id INTEGER PRIMARY KEY, mailbox TEXT, provider_id TEXT, thread_id TEXT, message_id TEXT, in_reply_to TEXT, from_addr TEXT, subject TEXT, auth_results TEXT, received_at TEXT, own INTEGER);
         CREATE TABLE deliveries (key TEXT PRIMARY KEY, kind TEXT, state TEXT, attempts INTEGER DEFAULT 0, detail TEXT, payload_json TEXT, created_at TEXT, updated_at TEXT);",
    )
    .unwrap();
    for migration in [include_str!("../../../../runtime/db/migrations/20261128140000-mail-waits.sql")] {
        db.execute_batch(migration).unwrap();
    }
    Arc::new(Mutex::new(db))
}

struct App {
    db: Arc<Mutex<Connection>>,
    comments: Mutex<Vec<(String, String)>>,
    chats: Mutex<Vec<String>>,
    requeued: Mutex<Vec<String>>,
    busy_once: AtomicBool,
    armed: bool,
}

impl CardWrites for App {
    fn add_wake_comment(&self, task_id: &str, content: &str) -> rusqlite::Result<()> {
        drop(lock(&self.db));
        lock(&self.comments).push((task_id.into(), content.into()));
        Ok(())
    }
    fn requeue_waiting_card(&self, task_id: &str, reason: &str, _at: &str) -> rusqlite::Result<bool> {
        // The connection is free here: the port may use it.
        drop(lock(&self.db));
        lock(&self.requeued).push(format!("{task_id} {reason}"));
        Ok(true)
    }
}

impl WaitWiringPorts for App {
    fn now_ms(&self) -> i64 {
        NOW
    }
    fn new_id(&self) -> String {
        format!("w{}", lock(&self.db).query_row("SELECT COUNT(*) FROM mail_waits", [], |r| r.get::<_, i64>(0)).unwrap() + 1)
    }
    fn mailboxes(&self) -> Vec<WaitMailbox> {
        vec![WaitMailbox { name: "box".into(), trusted_authserv: "mx.test".into(), agents_may_wait: true, pec: false, readable: true }]
    }
    fn quiet(&self) -> bool {
        // Quiet arms no round: the one test that runs them asks for them.
        !self.armed
    }
    fn changed(&self, _wait_id: &str) {}
    fn broadcast(&self, _frame: Value) {}
    fn chat_open(&self, session: &str) -> bool {
        session != "closed"
    }
    fn on_card_requeued(&self, _card: &CardRequeued) {}
    fn wake_chat<'a>(&'a self, wait: &'a super::waits::store::MailWait) -> BoxFuture<'a, Wake> {
        // A turn that does not end within the test.
        if wait.owner_id == "topic:long" {
            lock(&self.chats).push(wait.owner_id.clone());
            return Box::pin(std::future::pending());
        }
        let verdict = if self.busy_once.swap(false, Ordering::SeqCst) {
            Wake::Retry
        } else {
            lock(&self.chats).push(wait.owner_id.clone());
            Wake::Done
        };
        Box::pin(std::future::ready(verdict))
    }
}

fn wait(kind: WaitOwnerKind, owner: &str) -> NewWait {
    NewWait {
        owner_kind: Some(kind),
        owner_id: owner.into(),
        mailbox: "box".into(),
        from: "a@x.test".into(),
        expires_at: js::iso_time(NOW + 3_600_000),
        ..NewWait::default()
    }
}

#[test]
fn a_matched_wait_wakes_once_and_a_card_is_requeued_through_its_owner() {
    let db = database();
    lock(&db)
        .execute_batch("INSERT INTO tasks (id, status, wait_reason, project_id) VALUES ('c1', 'todo', 'mail-wait:w2', 'p'), ('gone', 'done', NULL, 'p')")
        .unwrap();
    let app = Arc::new(App { db: db.clone(), comments: Mutex::default(), chats: Mutex::default(), requeued: Mutex::default(), busy_once: AtomicBool::new(true), armed: false });
    let waits = mail_waits(db.clone(), app.clone());
    waits.create(wait(WaitOwnerKind::Chat, "topic:1")).unwrap();
    waits.create(wait(WaitOwnerKind::Card, "c1")).unwrap();
    waits.create(wait(WaitOwnerKind::Card, "gone")).unwrap();
    let message = WaitMessage {
        row_id: 1,
        id: "m".into(),
        from: "a@x.test".into(),
        subject: "s".into(),
        auth_results: Some("mx.test; dmarc=pass header.from=x.test".into()),
        received_at: js::iso_time(NOW),
        ..WaitMessage::default()
    };
    let boxed = app.mailboxes().remove(0);
    waits.on_stored(&lock(&db), &boxed, &[message]).unwrap();
    let first = block(waits.sweep()).unwrap();
    // The chat was busy, the card woke, the closed card's wake is dropped.
    assert_eq!((first.delivered, first.dropped), (1, 1));
    let second = block(waits.sweep()).unwrap();
    assert_eq!(second.delivered, 1);
    assert_eq!(block(waits.sweep()).unwrap(), Default::default());
    assert_eq!(*lock(&app.chats), ["topic:1"]);
    assert_eq!(*lock(&app.requeued), ["c1 mail-wait:w2"]);
    assert_eq!(lock(&app.comments).len(), 1);
    // Quiet mode arms no round.
    block(waits.run());
}

#[test]
fn the_screens_list_and_withdraw() {
    let db = database();
    let app = Arc::new(App { db: db.clone(), comments: Mutex::default(), chats: Mutex::default(), requeued: Mutex::default(), busy_once: AtomicBool::new(false), armed: false });
    let waits = mail_waits(db.clone(), app);
    waits.create(wait(WaitOwnerKind::Chat, "topic:1")).unwrap();
    let ask = |method: &str, path: &str, query: &[(&str, &str)]| {
        let query: Vec<(String, String)> = query.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        mail_wait_screen_routes(Some(&waits), method, path, &query).unwrap()
    };
    assert_eq!(ask("GET", "/api/mail-waits", &[]).unwrap().1["waits"][0]["health"], "ok");
    assert_eq!(ask("GET", "/api/mail-waits", &[("owner_kind", "card")]).unwrap().0, 400);
    assert_eq!(ask("DELETE", "/api/mail-waits/nope", &[]).unwrap().0, 404);
    assert_eq!(ask("DELETE", "/api/mail-waits/w1", &[]).unwrap().1, json!({ "waitId": "w1", "cancelled": true }));
    assert_eq!(ask("DELETE", "/api/mail-waits/w1", &[]).unwrap().1["cancelled"], false);
    assert!(ask("PUT", "/api/mail-waits/w1", &[]).is_none());
    assert!(ask("GET", "/api/other", &[]).is_none());
    assert_eq!(mail_wait_screen_routes(None, "DELETE", "/api/mail-waits/w1", &[]).unwrap().unwrap().0, 503);
}

struct Chat {
    status: u16,
    code: Option<&'static str>,
    busy: bool,
    leave_open: bool,
    held: Mutex<Vec<tokio::sync::mpsc::Sender<()>>>,
    sent: Mutex<Vec<(String, Value)>>,
}

impl ChatWakePorts for Chat {
    fn chat_open(&self, session: &str) -> bool {
        session != "closed"
    }
    fn is_busy(&self, _session: &str) -> bool {
        self.busy
    }
    fn post_chat<'a>(&'a self, key: String, body: Value) -> BoxFuture<'a, Option<ChatReply>> {
        lock(&self.sent).push((key, body));
        let (send, stream) = tokio::sync::mpsc::channel(4);
        send.try_send(()).unwrap();
        if self.leave_open {
            lock(&self.held).push(send);
        }
        Box::pin(std::future::ready((self.status > 0).then(|| ChatReply { status: self.status, code: self.code.map(Value::from), stream: Some(stream) })))
    }
}

#[test]
fn a_chat_wake_is_keyed_and_reads_the_turn_to_its_end() {
    let chat = |status, code, busy, leave_open| Chat { status, code, busy, leave_open, held: Mutex::default(), sent: Mutex::default() };
    let target = |owner: &str| ChatWakeTarget { id: "keyed".into(), owner_id: owner.into(), wake_text: Some("hi".into()) };
    let timing = ChatWakeTiming { poll_ms: 5, end_grace_ms: 20 };
    let wake = |c: &Chat, owner: &str| block(chat_wake(c, &timing, &target(owner)));
    assert_eq!(wake(&chat(200, None, false, false), "closed"), Wake::Gone);
    assert_eq!(wake(&chat(200, None, true, false), "s"), Wake::Retry);
    assert_eq!(wake(&chat(409, Some("duplicate_message"), false, false), "s"), Wake::Done);
    assert_eq!(wake(&chat(409, None, false, false), "s"), Wake::Retry);
    assert_eq!(wake(&chat(500, None, false, false), "s"), Wake::Retry);
    assert_eq!(wake(&chat(0, None, false, false), "s"), Wake::Retry);
    let open = chat(200, None, false, true);
    assert_eq!(wake(&open, "s"), Wake::Done);
    let sent = lock(&open.sent);
    assert_eq!(sent[0].0, "mail-wait:keyed");
    assert_eq!(sent[0].1["cardOutcome"], true);
}

#[tokio::test(start_paused = true)]
async fn a_wake_refused_as_busy_is_not_posted_again_for_thirty_seconds() {
    let chat = Chat { status: 409, code: Some("stream_in_flight"), busy: false, leave_open: false, held: Mutex::default(), sent: Mutex::default() };
    let target = ChatWakeTarget { id: "refused".into(), owner_id: "s".into(), wake_text: None };
    // A round every 5 s, as the sweeps go.
    for _ in 0..6 {
        assert_eq!(chat_wake(&chat, &ChatWakeTiming::default(), &target).await, Wake::Retry);
        tokio::time::advance(std::time::Duration::from_secs(5)).await;
    }
    assert_eq!(lock(&chat.sent).len(), 1);
    chat_wake(&chat, &ChatWakeTiming::default(), &target).await;
    assert_eq!(lock(&chat.sent).len(), 2);
}

struct Digest {
    sent: Mutex<Vec<DigestSendRequest>>,
    posted: Mutex<Vec<Value>>,
    configured: bool,
}

impl CommentPoster for Digest {
    fn post_card_comment<'a>(&'a self, project_id: String, task_id: String, body: Value) -> BoxFuture<'a, Result<CardCommentResult, String>> {
        lock(&self.posted).push(json!([project_id, task_id, body]));
        Box::pin(std::future::ready(Ok(CardCommentResult { ok: true, status: 201, ..CardCommentResult::default() })))
    }
}

impl DigestPorts for Digest {
    fn now_ms(&self) -> i64 {
        NOW
    }
    fn settings(&self) -> DigestSettings {
        DigestSettings {
            has_adapter: self.configured,
            owner: self.configured.then(|| json!({ "channel": "c", "chat": "1", "thread": "" })),
            quiet_hours: None,
            digest: Some(DigestSchedule { hours: vec![9], tz: None, max_decisions: 5, max_lines: 28 }),
        }
    }
    fn rows(&self) -> Vec<DigestRow> {
        vec![DigestRow { key: "task:c1".into(), source: "card".into(), title: "Ship".into(), task_id: Some("c1".into()), ..DigestRow::default() }]
    }
    fn card_of(&self, _task_id: &str) -> Option<CardDetail> {
        serde_json::from_value(json!({ "projectId": "p", "group": "Alpha", "question": { "text": "Go?", "options": ["Yes (recommended)", "No"], "askId": "q" } })).ok()
    }
    fn jobs(&self) -> Vec<JobSummary> {
        Vec::new()
    }
    fn local_clock(&self, _at_ms: i64, _tz: Option<&str>) -> LocalClock {
        LocalClock { minute: 540, day: "2026-11-28".into() }
    }
    fn due_now(&self, _at: i64, _tz: Option<&str>, _hours: &[u32], _quiet: Option<&Value>, state: Option<&DigestState>, _items: &[(String, String)]) -> Option<String> {
        state.is_none().then(|| "2026-11-28@09".into())
    }
    fn send(&self, request: DigestSendRequest) -> BoxFuture<'_, Result<String, String>> {
        lock(&self.sent).push(request);
        Box::pin(std::future::ready(Ok("delivered".into())))
    }
    fn poster(&self) -> &dyn CommentPoster {
        self
    }
    fn is_primary(&self) -> bool {
        false
    }
}

/// @covers HOLD-43
#[test]
fn the_digest_goes_out_once_per_slot_and_its_reply_answers_the_card() {
    let dir = std::env::temp_dir().join(format!("attention-digest-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let digest = |configured, file: &str| DigestService { ports: Digest { sent: Mutex::default(), posted: Mutex::default(), configured }, state_file: dir.join(file) };
    let off = digest(false, "off.json");
    assert_eq!(block(off.send_now()).unwrap().state, "not_configured");
    assert!(!off.state_file.exists());
    let on = digest(true, "on.json");
    assert_eq!(block(on.reply("ok")).errors, ["No digest has been sent yet."]);
    assert_eq!(block(on.tick()).unwrap().unwrap().state, "delivered");
    assert!(block(on.tick()).unwrap().is_none());
    assert_eq!(lock(&on.ports.sent)[0].key, "digest:2026-11-28@09");
    assert_eq!(lock(&on.ports.sent)[0].values["title"], "Digest");
    let reply = block(on.reply("ok"));
    assert!(reply.ok && reply.understood);
    assert_eq!(*lock(&on.ports.posted), [json!(["p", "c1", { "content": "Yes (recommended)", "answerTo": "q" }])]);
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn a_yes_sends_once_through_a_local_script() {
    use std::os::unix::fs::PermissionsExt;
    let dir = std::env::temp_dir().join(format!("attention-cli-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let cli = dir.join("cli");
    std::fs::write(&cli, "#!/bin/sh\necho '{\"id\":\"g1\"}'\n").unwrap();
    std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();

    let db = database();
    let payload = MailPayload { session_key: "s".into(), account: "box".into(), to: "a@x.test".into(), subject: "S".into(), ask_id: Some("q".into()), ..MailPayload::default() };
    lock(&db)
        .execute("INSERT INTO deliveries VALUES ('mail:k', 'mail', 'pending', 0, NULL, ?, ?, ?)", [serde_json::to_string(&payload).unwrap(), js::iso_time(NOW), js::iso_time(NOW)])
        .unwrap();
    let ports = FakeMail {
        accounts: vec![MailAccount { name: "box".into(), address: "me@x.test".into(), transport: "default".into(), cli: cli.display().to_string() }],
        ..FakeMail::default()
    };
    let log = ports.log.clone();
    let ledger = MailLedger { db: db.clone(), registry: Arc::new(SqlRegister { db: db.clone(), now: js::iso_time(NOW) }) };
    let send = MailSend::new(ports, ledger, MailSendOptions::new(5_000));
    assert!(send.answer_pending_mail_from_thread(Some("q"), "Conferma"));
    // The same yes again finds no pending row.
    assert!(!send.answer_pending_mail_from_thread(Some("q"), "Conferma"));
    let tasks: Vec<MailTask> = lock(&log).scheduled.iter().map(|t| t.0.clone()).collect();
    assert_eq!(tasks.len(), 1);
    for task in tasks {
        block(send.run_task(task));
    }
    assert_eq!(send.answer_known("mail:k", None).unwrap().body["messageId"], "g1");
    assert_eq!(lock(&log).requests.len(), 1);
    assert_eq!(lock(&log).requests[0].env.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(), ["PATH", "HOME", "USER"]);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_quiet_copy_neither_checks_nor_resends_a_mail_cut_mid_send() {
    let db = database();
    let payload = MailPayload { session_key: "s".into(), account: "box".into(), to: "a@x.test".into(), subject: "S".into(), body: "b".into(), ..MailPayload::default() };
    lock(&db)
        .execute("INSERT INTO deliveries VALUES ('mail:cut', 'mail', 'delivering', 1, NULL, ?, ?, ?)", [serde_json::to_string(&payload).unwrap(), js::iso_time(NOW), js::iso_time(NOW)])
        .unwrap();
    let boot = |quiet: bool| {
        let ports = FakeMail { quiet, ..FakeMail::default() };
        let log = ports.log.clone();
        let ledger = MailLedger { db: db.clone(), registry: Arc::new(SqlRegister { db: db.clone(), now: js::iso_time(NOW) }) };
        (MailSend::new(ports, ledger, MailSendOptions::new(5_000)), log)
    };
    let (copy, log) = boot(true);
    assert!(lock(&log).scheduled.is_empty() && lock(&log).requests.is_empty());
    assert_eq!(copy.ledger.registry.get("mail:cut").unwrap().unwrap().state, "unknown");
    // A later boot without the switch still picks the row up.
    let (_primary, log) = boot(false);
    assert!(matches!(lock(&log).scheduled.as_slice(), [(MailTask::Reconcile { .. }, _)]));
}

#[test]
fn dates_are_read_as_date_parse_reads_them() {
    assert_eq!(js::date_parse("1970-01-02", 0), Some(86_400_000));
    assert_eq!(js::date_parse("2026-11-28T12:00:00+02:00", 0), js::date_parse("2026-11-28T10:00:00.000Z", 0));
    assert_eq!(js::date_parse("2026-02-30", 0), js::date_parse("2026-03-02", 0));
    assert_eq!(js::date_parse("2026-13-01", 0), None);
    assert_eq!(js::date_parse("soon", 0), None);
    let noon = js::date_parse("2026-11-28T10:00:00.000Z", 0);
    assert_eq!(js::date_parse("Sat, 28 Nov 2026 12:00:00 +0200", 0), noon);
    assert_eq!(js::date_parse("28 November 2026 10:00:00 GMT", 0), noon);
}

/// The round of the server used to await each chat wake: one long turn kept the
/// wakes of every other chat waiting for its end.
#[tokio::test]
async fn a_long_turn_does_not_hold_the_wake_of_another_chat() {
    let db = database();
    let app = Arc::new(App { db: db.clone(), comments: Mutex::default(), chats: Mutex::default(), requeued: Mutex::default(), busy_once: AtomicBool::new(false), armed: true });
    let waits = mail_waits(db.clone(), app.clone());
    for chat in ["topic:long", "topic:other"] {
        let id = waits.create(wait(WaitOwnerKind::Chat, chat)).unwrap().wait.id;
        lock(&db).execute("UPDATE mail_waits SET status = 'matched', wake_state = 'pending', wake_text = 't' WHERE id = ?", [id]).unwrap();
    }
    let rounds = tokio::spawn(async move { waits.run().await });
    for _ in 0..80 {
        if lock(&app.chats).len() == 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    rounds.abort();
    let mut woken = lock(&app.chats).clone();
    woken.sort();
    assert_eq!(woken, ["topic:long", "topic:other"]);
}
