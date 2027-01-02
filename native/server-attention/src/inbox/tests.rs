//! The cases of the Bun tests that matter, on fake ports and local fake servers.
//! Nothing leaves the machine and nothing is sent.

use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use topics_server_core::rusqlite::Connection;
use topics_server_core::Db;

use super::abort::Abort;
use super::contract::*;
use super::gmail::*;
use super::imap_watch::*;
use super::inbox::*;
use super::mailboxes::{parse_mailboxes, Mailbox};
use super::read::handle_mail_read;
use super::rules::engine::*;
use super::rules::store;
use crate::ports::inbox::*;

const MIGRATIONS: [&str; 4] = [
    include_str!("../../../../runtime/db/migrations/20261128100000-mail-inbox.sql"),
    include_str!("../../../../runtime/db/migrations/20261129190000-mail-rules.sql"),
    include_str!("../../../../runtime/db/migrations/20261212080000-mail-rule-chat-action.sql"),
    include_str!("../../../../runtime/db/migrations/20261212180000-mail-inbox-last-bell.sql"),
];
const TABLES: [&str; 5] = ["mail_messages", "mail_inbox_state", "mail_rules", "mail_rule_owed", "mail_rule_actions"];
const START: i64 = 1_795_860_000_000; // 2026-11-28T10:00:00Z

fn database(name: &str) -> (PathBuf, Db) {
    let path = std::env::temp_dir().join(format!("attention-inbox-{name}-{}.db", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let db = Connection::open(&path).unwrap();
    db.execute_batch("PRAGMA journal_mode = WAL; CREATE TABLE app_settings (id INTEGER);").unwrap();
    for sql in MIGRATIONS {
        db.execute_batch(sql).unwrap();
    }
    (path.clone(), Db::new(Some(path), TABLES.map(String::from)))
}

fn boxes(patch: Value) -> Vec<Mailbox> {
    let mut one = json!({ "name": "box", "addresses": ["me@example.test"], "adapter": { "argv": ["/bin/adapter"], "canDraft": true },
        "trustedAuthserv": "mx", "agentsMayWait": true, "rulesEnabled": true, "classifier": { "argv": ["/bin/model"] } });
    for (k, v) in patch.as_object().into_iter().flatten() {
        one[k] = v.clone();
    }
    parse_mailboxes(Some(&json!([one]).to_string()))
}

fn message(id: &str, patch: Value) -> Value {
    let mut m = json!({ "id": id, "from": "who@example.test", "subject": format!("Subject {id}"), "snippet": "text", "messageId": format!("<{id}@x>"),
        "authResults": "ok", "receivedAt": "2026-11-28T09:00:00Z" });
    for (k, v) in patch.as_object().into_iter().flatten() {
        m[k] = v.clone();
    }
    m
}

fn response(messages: Vec<Value>, cursor: &str) -> ListResponse {
    parse_list_response(&json!({ "messages": messages, "cursor": cursor }).to_string()).unwrap()
}

#[derive(Default)]
struct World {
    boxes: Mutex<Vec<Mailbox>>,
    answers: Arc<Mutex<Vec<Result<ListResponse, AdapterError>>>>,
    requests: Arc<Mutex<Vec<Option<String>>>>,
    now: AtomicI64,
    alerts: Mutex<Vec<InboxAlert>>,
    hooks: Option<Arc<Hooks>>,
    watches: AtomicUsize,
}

struct Scripted(Arc<Mutex<Vec<Result<ListResponse, AdapterError>>>>, Arc<Mutex<Vec<Option<String>>>>);

impl ListAdapter for Scripted {
    fn list(&self, request: ListRequest) -> BoxFuture<'_, Result<ListResponse, AdapterError>> {
        self.1.lock().unwrap().push(request.cursor);
        let mut answers = self.0.lock().unwrap();
        let answer = if answers.is_empty() { Ok(response(Vec::new(), "same")) } else { answers.remove(0) };
        Box::pin(async move { answer })
    }
}

#[derive(Default)]
struct Hooks {
    fail: Mutex<bool>,
    fresh: Mutex<usize>,
}

impl InboxHooks for Hooks {
    fn on_stored(&self, db: &Connection, mailbox: &crate::inbox::mailboxes::Mailbox, fresh: &[crate::inbox::store::StoredMessage]) -> Result<(), String> {
        if *self.fail.lock().unwrap() {
            return Err("the matcher broke".into());
        }
        *self.fresh.lock().unwrap() += fresh.len();
        let stored: Vec<_> = db
            .prepare("SELECT id, mailbox, own, in_reply_to FROM mail_messages")
            .and_then(|mut s| s.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)? == 1)))?.collect())
            .map_err(|e| e.to_string())?;
        for (id, name, own) in stored {
            if !own && mailbox.rules_enabled {
                db.execute("INSERT OR IGNORE INTO mail_rule_owed VALUES (?, ?, 'now')", topics_server_core::rusqlite::params![id, name]).map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }
    fn next_wait_expiry(&self, _: &str) -> Option<i64> {
        None
    }
    fn open_waits(&self, _: &str) -> i64 {
        1
    }
}

impl InboxWorld for World {
    fn mailboxes(&self) -> Vec<Mailbox> {
        self.boxes.lock().unwrap().clone()
    }
    fn adapter_for(&self, _: &Mailbox) -> Arc<dyn ListAdapter> {
        Arc::new(Scripted(self.answers.clone(), self.requests.clone()))
    }
    fn now_ms(&self) -> i64 {
        self.now.load(Ordering::SeqCst)
    }
    fn can_watch(&self) -> bool {
        true
    }
    fn watch(&self, _: Mailbox, mut on_bell: Box<dyn FnMut() + Send>, abort: Abort) -> Option<BoxFuture<'static, Result<(), AdapterError>>> {
        self.watches.fetch_add(1, Ordering::SeqCst);
        Some(Box::pin(async move {
            on_bell();
            abort.wait().await;
            Ok(())
        }))
    }
    fn alert(&self, alert: InboxAlert) {
        self.alerts.lock().unwrap().push(alert);
    }
    fn hooks(&self) -> Option<Arc<dyn InboxHooks>> {
        self.hooks.clone().map(|h| h as Arc<dyn InboxHooks>)
    }
}

fn world(patch: Value, hooks: bool) -> Arc<World> {
    let world = World { hooks: hooks.then(Arc::default), ..Default::default() };
    *world.boxes.lock().unwrap() = boxes(patch);
    world.now.store(START, Ordering::SeqCst);
    Arc::new(world)
}

async fn count(db: &Db, sql: &'static str) -> i64 {
    db.read(move |c| c.query_row(sql, [], |r| r.get(0))).await.unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_round_stores_once_holds_the_cursor_on_failure_and_alerts() {
    let (_, db) = database("round");
    let w = world(json!({ "rulesEnabled": false }), true);
    let inbox = Inbox::new(db.clone(), w.clone(), Some("me".into()));
    let mailbox = w.boxes.lock().unwrap()[0].clone();
    w.answers.lock().unwrap().push(Ok(response(vec![message("m1", json!({}))], "c1")));
    assert_eq!(inbox.read_mailbox(&mailbox, false).await.unwrap(), RoundOutcome::Read);
    assert_eq!(inbox.read_mailbox(&mailbox, false).await.unwrap(), RoundOutcome::NotDue);

    // A hook that fails leaves no message and the old cursor.
    *w.hooks.as_ref().unwrap().fail.lock().unwrap() = true;
    w.answers.lock().unwrap().push(Ok(response(vec![message("m2", json!({}))], "c2")));
    assert_eq!(inbox.read_mailbox(&mailbox, true).await.unwrap(), RoundOutcome::Failed);
    assert_eq!(count(&db, "SELECT COUNT(*) FROM mail_messages").await, 1);
    let state = db.read(|c| super::store::read_state(c, "box")).await.unwrap();
    assert_eq!((state.cursor.as_deref(), state.failures, state.last_error.as_deref()), (Some("c1"), 1, Some("the matcher broke")));
    *w.hooks.as_ref().unwrap().fail.lock().unwrap() = false;

    // A forgotten cursor reads the window again, never "from now".
    let expired = parse_list_response(r#"{"expired":true}"#).unwrap();
    w.answers.lock().unwrap().extend([Ok(expired), Ok(response(vec![message("m1", json!({}))], "c3"))]);
    assert_eq!(inbox.read_mailbox(&mailbox, true).await.unwrap(), RoundOutcome::Read);
    assert_eq!(w.requests.lock().unwrap().last().unwrap(), &None);
    assert_eq!(*w.hooks.as_ref().unwrap().fresh.lock().unwrap(), 1);

    for _ in 0..3 {
        w.answers.lock().unwrap().push(Err(AdapterError("down".into())));
        inbox.read_mailbox(&mailbox, true).await.unwrap();
    }
    w.now.fetch_add(STALE_AFTER_MS + 1, Ordering::SeqCst);
    w.answers.lock().unwrap().push(Err(AdapterError("down".into())));
    inbox.tick().await.unwrap();
    let scopes: Vec<String> = w.alerts.lock().unwrap().iter().map(|a| a.scope.clone()).collect();
    assert_eq!(scopes, ["mail-inbox:box:failing", "mail-inbox:box:stale"]);

    db.write(|c| super::store::take_lease(c, "box", "other", START * 2, 1000)).await.unwrap();
    assert_eq!(inbox.read_mailbox(&mailbox, true).await.unwrap(), RoundOutcome::Busy);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bell_reads_before_the_round_is_due_and_a_watcher_follows_the_list() {
    let (_, db) = database("bell");
    let w = world(json!({ "adapter": { "argv": ["/bin/a"], "canWatch": true } }), false);
    let inbox = Inbox::new(db.clone(), w.clone(), Some("me".into()));
    inbox.sync_watchers();
    inbox.sync_watchers();
    for _ in 0..200 {
        if !w.requests.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert_eq!((w.watches.load(Ordering::SeqCst), w.requests.lock().unwrap().len()), (1, 1));
    assert_eq!(count(&db, "SELECT COUNT(*) FROM mail_inbox_state WHERE last_bell_at IS NOT NULL").await, 1);
    w.boxes.lock().unwrap().clear();
    inbox.sync_watchers();
    inbox.stop();
}

#[derive(Default)]
struct Fake {
    calls: Mutex<Vec<String>>,
    class: Mutex<String>,
    quiet: Mutex<bool>,
    wake: Mutex<Option<String>>,
}

impl Commands for Fake {
    fn base_env(&self) -> Vec<(String, String)> {
        vec![("PATH".into(), "/usr/bin:/bin".into())]
    }
    fn which(&self, _: &str) -> Option<String> {
        None
    }
    fn run(&self, call: AdapterCall, _: u64) -> BoxFuture<'_, Result<AdapterResult, String>> {
        self.calls.lock().unwrap().push(format!("{} {}", call.argv[0], call.stdin));
        let stdout = if call.argv[0].ends_with("model") {
            json!({ "class": *self.class.lock().unwrap() }).to_string()
        } else if call.stdin.contains("\"draft\"") {
            r#"{"id":"d1"}"#.into()
        } else {
            r#"{"body":"the text"}"#.into()
        };
        Box::pin(async move { Ok(AdapterResult { exit_code: 0, timed_out: false, stdout }) })
    }
}

impl WaitWords for Fake {
    fn sender_fits(&self, criterion: &str, from: &str) -> bool {
        from.ends_with(criterion.trim_start_matches('@'))
    }
    fn sender_verified(&self, auth: Option<&str>, _: &str, _: &str) -> bool {
        auth == Some("ok")
    }
    fn flat(&self, value: &str, _: usize) -> String {
        value.into()
    }
    fn fence_for(&self, _: &[String]) -> String {
        "```".into()
    }
}

impl SentMail for Fake {
    fn origin_of_sent(&self, _: &Connection, ids: &[String]) -> Option<String> {
        ids.iter().any(|i| i == "<sent@x>").then(|| "session-7".into())
    }
}

impl RuleEffects for Fake {
    fn create_card(&self, input: Value) -> BoxFuture<'_, Result<String, String>> {
        self.calls.lock().unwrap().push(format!("card {input}"));
        Box::pin(async { Ok("task-1".into()) })
    }
    fn card_created(&self, id: &str, project: &str) {
        self.calls.lock().unwrap().push(format!("created {id} {project}"));
    }
    fn alert(&self, subject: &str, _: &str, title: &str, _: &str) -> BoxFuture<'_, String> {
        self.calls.lock().unwrap().push(format!("alert {subject} {title}"));
        let verdict = if *self.quiet.lock().unwrap() { "quiet" } else { "sent" };
        Box::pin(async move { verdict.into() })
    }
    fn wake_chat(&self, _: &str, session: &str, text: &str) -> BoxFuture<'_, Result<Option<String>, String>> {
        self.calls.lock().unwrap().push(format!("wake {session} {text}"));
        let answer = self.wake.lock().unwrap().clone();
        Box::pin(async move { Ok(answer) })
    }
}

impl BridgeThreads for Fake {
    fn session_key_of_bridge_thread(&self, _: &str) -> Option<String> {
        None
    }
}

impl RulesWorld for World {
    fn mailboxes(&self) -> Vec<Mailbox> {
        self.boxes.lock().unwrap().clone()
    }
    fn now_ms(&self) -> i64 {
        START
    }
}

fn starting(calls: &[String], prefix: &str) -> usize {
    calls.iter().filter(|c| c.starts_with(prefix)).count()
}

#[tokio::test(flavor = "multi_thread")]
async fn rules_act_once_in_order_and_replies_reach_their_chat() {
    let (_, db) = database("rules");
    let w = world(json!({}), true);
    let fake = Arc::new(Fake::default());
    *fake.class.lock().unwrap() = "IMPORTANT".into();
    let rules = MailRules::new(db.clone(), RulesPorts { world: w.clone(), commands: fake.clone(), words: fake.clone(), sent: fake.clone(), effects: fake.clone() });
    let (mailboxes, bridge) = (w.boxes.lock().unwrap().clone(), fake.clone());
    db.write(move |c| {
        for (id, input) in [
            ("a", json!({ "mailbox": "box", "name": "first", "condition": { "from": "@example.test" }, "actions": [{ "kind": "alert" }, { "kind": "card", "projectId": "p" }, { "kind": "draft" }, { "kind": "chat", "topic": "session-1", "brief": "look" }] })),
            ("b", json!({ "mailbox": "box", "name": "class", "condition": { "messageClass": "important" }, "actions": [{ "kind": "alert" }], "stop": true })),
            ("c", json!({ "mailbox": "box", "name": "never", "condition": { "subjectContains": "Subject" }, "actions": [{ "kind": "alert" }] })),
        ] {
            store::create_rule(c, id, &input, &mailboxes, &*bridge, START).map_err(|_| topics_server_core::rusqlite::Error::InvalidQuery)?;
        }
        Ok(())
    })
    .await
    .unwrap();
    let inbox = Inbox::new(db.clone(), w.clone(), Some("me".into()));
    let mailbox = w.boxes.lock().unwrap()[0].clone();
    w.answers.lock().unwrap().push(Ok(response(vec![message("m1", json!({})), message("m2", json!({ "from": "no-reply@other.test", "authResults": null, "inReplyTo": "<sent@x>" }))], "c")));
    inbox.read_mailbox(&mailbox, true).await.unwrap();

    *fake.quiet.lock().unwrap() = true;
    let first = rules.sweep().await.unwrap();
    // m1: four of rule a, one of b. m2: the reply route and rule c (the model is skipped).
    assert_eq!((first.looked, first.planned, first.failed), (2, 7, 0));
    {
        let calls = fake.calls.lock().unwrap();
        assert_eq!(starting(&calls, "/bin/model"), 1);
        assert_eq!((starting(&calls, "card "), starting(&calls, "created task-1 p"), starting(&calls, "/bin/adapter")), (1, 1, 1));
        assert!(calls.iter().any(|c| c.starts_with("wake session-1") && c.contains("excerpt: text") && c.ends_with("Instruction from the owner of this rule: look")));
        assert!(calls.iter().any(|c| c.starts_with("wake session-7") && c.contains("A reply arrived") && !c.contains("excerpt:")));
        assert!(!calls.iter().any(|c| c.starts_with("card ") && c.contains("Subject m1")));
    }
    // A quiet alert and a chat with no route stay pending; the rest is not repeated.
    *fake.quiet.lock().unwrap() = false;
    *fake.wake.lock().unwrap() = Some("gone".into());
    let second = rules.sweep().await.unwrap();
    assert_eq!((second.looked, second.done, second.failed), (0, 3, 2));
    assert_eq!(rules.sweep().await.unwrap(), Swept::default());
    assert_eq!(starting(&fake.calls.lock().unwrap(), "card "), 1);
    assert_eq!(count(&db, "SELECT COUNT(*) FROM mail_rule_actions WHERE detail = 'the chat is closed or gone'").await, 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn read_mail_frames_the_body_and_names_what_it_refuses() {
    let (_, db) = database("read");
    let fake = Fake::default();
    let mailboxes = boxes(json!({}));
    let ask = |op: &'static str, body: Value| {
        let (db, mailboxes, fake) = (db.clone(), mailboxes.clone(), &fake);
        async move { handle_mail_read(&db, &mailboxes, fake, op, Some(&body)).await.unwrap() }
    };
    let (status, answer) = ask("read", json!({ "mailbox": "box", "id": "m1" })).await;
    assert!(status == 200 && answer["text"].as_str().unwrap().contains("\nthe text\n"));
    assert_eq!(ask("read", json!({ "mailbox": "box" })).await, (400, json!({ "error": "a message id is required", "code": "mail_refused" })));
    assert_eq!(ask("search", json!({ "mailbox": "no" })).await.1["error"], "the mailbox \"no\" is not declared");
    let mut broken = boxes(json!({ "adapter": { "argv": ["missing"] } }));
    let (status, answer) = handle_mail_read(&db, &broken, &fake, "read", Some(&json!({ "mailbox": "box", "id": "1" }))).await.unwrap();
    assert_eq!((status, answer["error"].as_str()), (502, Some("the mailbox adapter failed: the adapter \"missing\" was not found")));
    broken[0].adapter = None;
    assert_eq!(command_read(&fake, &broken[0], "1").await, Err(AdapterError("mailbox box has no adapter".into())));
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_watch_command_rings_once_per_changed_line() {
    let mailbox = boxes(json!({ "adapter": { "argv": ["/bin/sh", "-c", "printf '{\"changed\":true}\\nnoise\\n{\"changed\":true}'"] } })).remove(0);
    let mut bells = 0;
    command_watch(&Fake::default(), &mailbox, || bells += 1, Abort::default()).await.unwrap();
    assert_eq!(bells, 2);
}

/// A local fake IMAP server: greets, answers each command, pushes one EXISTS in
/// the first IDLE (or NOOP), then drops the first connection.
async fn fake_imap(idle: bool, log: Arc<Mutex<Vec<String>>>) -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let mut connections = 0;
        while let Ok((stream, _)) = listener.accept().await {
            connections += 1;
            let (log, number) = (log.clone(), connections);
            tokio::spawn(async move {
                let (read, mut write) = stream.into_split();
                let mut lines = BufReader::new(read).lines();
                let mut idling = String::new();
                write.write_all(b"* OK ready\r\n").await.unwrap();
                while let Ok(Some(line)) = lines.next_line().await {
                    log.lock().unwrap().push(line.clone());
                    if line == "DONE" {
                        write.write_all(format!("{idling} OK idle done\r\n").as_bytes()).await.unwrap();
                        continue;
                    }
                    let (tag, command) = line.split_once(' ').unwrap();
                    let answer = match command.split(' ').next().unwrap() {
                        "CAPABILITY" => format!("* CAPABILITY IMAP4rev1{}\r\n{tag} OK\r\n", if idle { " IDLE" } else { "" }),
                        "EXAMINE" => format!("* 3 EXISTS\r\n{tag} OK [READ-ONLY]\r\n"),
                        "IDLE" => {
                            idling = tag.into();
                            "+ idling\r\n* 4 EXISTS\r\n".into()
                        }
                        "NOOP" => format!("* 4 EXISTS\r\n{tag} OK\r\n"),
                        _ => format!("{tag} OK\r\n"),
                    };
                    write.write_all(answer.as_bytes()).await.unwrap();
                    if number == 1 && matches!(command, "IDLE" | "NOOP") {
                        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                        return;
                    }
                }
            });
        }
    });
    port
}

#[tokio::test(flavor = "multi_thread")]
async fn the_imap_watch_examines_rings_and_reconnects() {
    for idle in [true, false] {
        let log: Arc<Mutex<Vec<String>>> = Arc::default();
        let port = fake_imap(idle, log.clone()).await;
        let plain: Dial = Arc::new(|host, port| {
            Box::pin(async move { tokio::net::TcpStream::connect((host.as_str(), port)).await.map(|s| Box::new(s) as Box<dyn Stream>).map_err(|e| e.to_string()) })
        });
        let connections = Arc::new(AtomicUsize::new(0));
        let opened = connections.clone();
        let connect = move || -> BoxFuture<'static, Result<Arc<dyn ImapWatchConnection>, String>> {
            opened.fetch_add(1, Ordering::SeqCst);
            let target = ImapWatchTarget { host: "127.0.0.1".into(), port, user: "u".into(), pass: "p\"q".into(), folder: "Posta & più".into() };
            Box::pin(connect_imap(target, plain.clone()))
        };
        let (abort, rung) = (Abort::default(), Arc::new(AtomicUsize::new(0)));
        let (stop, bells) = (abort.clone(), rung.clone());
        let options = ImapWatch {
            connect: &connect,
            changed: Arc::new(move || {
                if bells.fetch_add(1, Ordering::SeqCst) == 1 {
                    stop.abort();
                }
            }),
            abort: abort.clone(),
            base_backoff_ms: 10,
            max_backoff_ms: 40,
            stable_ms: 60_000,
            poll_ms: 20,
            on_error: &|_| {},
        };
        tokio::time::timeout(std::time::Duration::from_secs(10), run_imap_watch(options)).await.unwrap();
        assert_eq!((rung.load(Ordering::SeqCst), connections.load(Ordering::SeqCst)), (2, 2), "idle {idle}");
        let log = log.lock().unwrap();
        assert!(log.iter().any(|l| l.ends_with("EXAMINE \"Posta &- pi&APk-\"")), "{log:?}");
        assert!(log.iter().any(|l| l.ends_with("LOGIN \"u\" \"p\\\"q\"")));
        assert!(!log.iter().any(|l| l.contains("SELECT") || l.contains("STORE") || l.contains("APPEND")));
    }
}

struct Pubsub(Mutex<Vec<(String, String)>>, Mutex<Vec<(u16, String)>>);

impl HttpPost for Pubsub {
    fn post(&self, url: String, headers: Vec<(String, String)>, body: String) -> BoxFuture<'_, Result<(u16, String), String>> {
        assert_eq!(headers[0].1, "Bearer t");
        self.0.lock().unwrap().push((url, body));
        let answer = self.1.lock().unwrap().remove(0);
        Box::pin(async move { Ok(answer) })
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_gmail_watch_renews_rings_acks_and_ends_on_a_refusal() {
    let http = Arc::new(Pubsub(
        Mutex::default(),
        Mutex::new(vec![(200, "{}".into()), (200, r#"{"receivedMessages":[{"ackId":"a"},{}]}"#.into()), (200, "{}".into()), (503, String::new())]),
    ));
    let pubsub = PubsubHttp { subscription: "projects/p/subscriptions/s".into(), token: Box::new(|| Box::pin(async { Ok("t".into()) })), http: http.clone() };
    let (watches, bells) = (AtomicUsize::new(0), AtomicUsize::new(0));
    let start = || -> BoxFuture<'static, Result<(), String>> {
        watches.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(()) })
    };
    let ring = || {
        bells.fetch_add(1, Ordering::SeqCst);
    };
    let result = run_gmail_watch(GmailWatch { start_watch: &start, pubsub: &pubsub, on_bell: &ring, abort: Abort::default(), now: &|| 0, renew_ms: RENEW_MS, idle_ms: 1 }).await;
    assert_eq!(result, Err("pubsub pull answered 503".into()));
    assert_eq!((watches.load(Ordering::SeqCst), bells.load(Ordering::SeqCst)), (1, 1));
    let sent = http.0.lock().unwrap();
    assert_eq!(sent[2], ("https://pubsub.googleapis.com/v1/projects/p/subscriptions/s:acknowledge".into(), r#"{"ackIds":["a"]}"#.into()));
}
