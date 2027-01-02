//! What only the person does, asked to the server's own routes with a real key
//! registered: the interface mark alone is a header any process can write.
//! The key store is the file of a home of the test, with no root anchor.

use std::os::unix::fs::PermissionsExt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::http::Request;
use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use topics_server_core::js::now_ms;
use topics_server_core::{Caller, Role};
use topics_server_system_around::security::person_key::{key_fingerprint, PersonKeyCode, PersonKeys};
use tower::ServiceExt;

use super::anchored_tests::anchored;
use super::switch_on_tests::{built, built_with_front, Scratch};
use crate::App;

/// Who sends a request; all of them but the first write the interface mark.
#[derive(Clone, Copy)]
enum Who<'a> {
    /// No mark: a script on this computer.
    Bare,
    /// The mark and nothing else.
    Mark,
    /// The mark and a signature made with this key.
    Signed(&'a SigningKey),
    /// The same, plus an agent credential.
    Agent(&'a SigningKey),
}

pub(super) fn key(seed: u8) -> SigningKey {
    SigningKey::from_bytes(&[seed; 32])
}

fn base64_of(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

pub(super) fn public(key: &SigningKey) -> String {
    base64_of(&key.verifying_key().to_bytes())
}

/// The used nonces are of the whole process: this counter starts far from the other tests.
fn nonce() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0x9a7e_0000_0000);
    format!("{:032x}", NEXT.fetch_add(1, Ordering::Relaxed))
}

pub(super) fn signature(key: &SigningKey, method: &str, path: &str, body: &str) -> String {
    let (ts, nonce) = (now_ms(), nonce());
    let digest: String = Sha256::digest(body.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    let signed = key.sign(format!("v2\n{method}\n{path}\n{digest}\n{ts}\n{nonce}").as_bytes());
    format!("{ts}.{nonce}.{}", base64_of(&signed.to_bytes()))
}

async fn sent(app: &Arc<App>, who: Who<'_>, method: &str, path: &str, body: Value) -> (u16, Value) {
    let body = body.to_string();
    let mut request = Request::builder().method(method).uri(path).header("host", "localhost").header("content-type", "application/json");
    if !matches!(who, Who::Bare) {
        request = request.header("x-topics-action-origin", "interface");
    }
    if let Who::Signed(key) | Who::Agent(key) = who {
        request = request.header("x-topics-person-signature", signature(key, method, path, &body));
    }
    if let Who::Agent(_) = who {
        request = request.header("x-daemon-token", "an-agent");
    }
    let mut request = request.body(Body::from(body)).unwrap();
    request.extensions_mut().insert(Caller { role: Some(Role::Owner), address: std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST), via_tunnel: false, ..Caller::unknown() });
    let response = app.router().with_state(app.ctx.clone()).oneshot(request).await.unwrap();
    let status = response.status().as_u16();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned())))
}

/// A key store of the test in the place of the machine's.
fn own_store(app: &Arc<App>) -> Arc<PersonKeys> {
    let keys = Arc::new(PersonKeys::new(app.root.join("person"), None, None));
    app.services.swap::<PersonKeys>(keys.clone());
    keys
}

/// The app of a person whose key is registered.
async fn with_key(name: &str, mine: &SigningKey) -> (Scratch, Arc<App>) {
    let (at, app) = built(name).await;
    own_store(&app).write(&public(mine), false).expect("registered");
    (at, app)
}

/// One text of the database.
fn read(app: &Arc<App>, sql: &str) -> String {
    app.ctx.db.read_blocking(|db| db.query_row(sql, [], |r| r.get::<_, String>(0))).unwrap()
}

fn person_only(answer: &(u16, Value), what: &str) {
    assert_eq!((answer.0, answer.1["code"].as_str()), (403, Some("person_only")), "{what}: {}", answer.1);
}

/// `enabled awaiting_owner` of a job or of a scheduled card.
fn row(app: &Arc<App>, id: &str) -> String {
    read(app, &format!("SELECT enabled || ' ' || awaiting_owner FROM scheduled_jobs WHERE id = '{id}'"))
}

/// The title on the bell for a job; the row can come just after the answer.
async fn bell(app: &Arc<App>, id: &str) -> String {
    let sql = format!("SELECT COALESCE(group_concat(title, ' / '), '') FROM notification_log WHERE group_key = 'job:{id}'");
    for _ in 0..100 {
        if !read(app, &sql).is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    read(app, &sql)
}

/// @covers PERSON-SIG-06
#[tokio::test(flavor = "multi_thread")]
async fn reserved_switches_refuse_the_mark_alone_and_pass_signed() {
    let (mine, theirs) = (key(31), key(32));
    let (_at, app) = with_key("gates-switches", &mine).await;
    // Toward more control nothing is asked.
    let tighter = json!({ "claudeCodePermissionMode": "plan", "codexApprovalMode": "auto" });
    let done = sent(&app, Who::Mark, "PUT", "/api/app-settings", tighter).await;
    assert_eq!(done.0, 200, "{}", done.1);

    let settings = "/api/app-settings";
    let delivery = |value: Value| json!({ "scheduledDelivery": value.to_string() });
    let owner = json!({ "channel": "c", "chat": "1" });
    let sender = json!({ "argv": ["true"] });
    let delivered = |path: &str| format!("SELECT COALESCE(json_extract(scheduled_delivery_json, '{path}'), 'none') FROM app_settings WHERE id = 1");
    let cases = [
        ("the Claude mode", "PUT", settings, json!({ "claudeCodePermissionMode": "bypassPermissions" }), "SELECT claude_code_permission_mode FROM app_settings WHERE id = 1".to_string(), "plan", "bypassPermissions"),
        ("the Codex mode", "PUT", settings, json!({ "codexApprovalMode": "full-access" }), "SELECT codex_approval_mode FROM app_settings WHERE id = 1".to_string(), "auto", "full-access"),
        ("a new receiver", "PUT", settings, delivery(json!({ "owner": owner })), delivered("$.owner.chat"), "none", "1"),
        ("a new sending command", "PUT", settings, delivery(json!({ "owner": owner, "adapter": sender })), delivered("$.adapter.argv[0]"), "none", "true"),
        ("jobs that agents start", "PUT", settings, delivery(json!({ "owner": owner, "adapter": sender, "agentJobs": "auto" })), delivered("$.agentJobs"), "none", "auto"),
        ("moving chats", "PUT", "/api/sessions/topic:t/move-grant", json!({ "granted": true }), "SELECT COUNT(*) || '' FROM chat_move_grants".to_string(), "0", "1"),
        ("the delegated sight-ok", "PATCH", "/api/boards/p/settings", json!({ "delegateSightOk": true }), "SELECT COALESCE(MAX(delegate_sight_ok), 0) || '' FROM board_settings WHERE project_id = 'p'".to_string(), "0", "1"),
    ];
    for (what, method, path, body, sql, before, after) in cases {
        for (who, name) in [(Who::Mark, "the mark alone"), (Who::Signed(&theirs), "another key"), (Who::Agent(&mine), "an agent credential")] {
            person_only(&sent(&app, who, method, path, body.clone()).await, &format!("{what}, {name}"));
            assert_eq!(read(&app, &sql), before, "{what}, {name}: nothing changed");
        }
        let signed = sent(&app, Who::Signed(&mine), method, path, body).await;
        assert_eq!(signed.0, 200, "{what}, signed: {}", signed.1);
        assert_eq!(read(&app, &sql), after, "{what}, signed");
    }

    // Signed, it goes on to the payment provider: `system_around/billing_tests.rs`.
    person_only(&sent(&app, Who::Mark, "POST", "/api/billing/checkout", json!({ "seats": 3 })).await, "the checkout");
}

/// @covers PERSON-SIG-06
#[tokio::test(flavor = "multi_thread")]
async fn reserved_scheduled_cards_are_born_off_and_only_a_signature_switches_them_on() {
    let mine = key(33);
    let (_at, app) = with_key("gates-cards", &mine).await;
    let cards = "/api/boards/p/scheduled-cards";
    let card = |text: &str| json!({ "text": text, "status": "todo", "labels": [], "cron": "0 9 * * 1", "timeZone": "UTC" });
    let mut asked_on = card("Weekly report");
    asked_on["enabled"] = json!(true);

    let (status, made) = sent(&app, Who::Mark, "POST", cards, asked_on.clone()).await;
    assert_eq!((status, &made["enabled"], &made["awaitingOwner"]), (201, &json!(false), &json!(true)), "{made}");
    let id = made["id"].as_str().expect("id").to_string();
    let told = bell(&app, &id).await;
    assert!(told.contains("The scheduled card \"Weekly report\" is waiting for you"), "{told}");

    // An edit that says nothing about `enabled` leaves it off and waiting.
    let (on_board, as_job) = (format!("{cards}/{id}"), format!("/api/scheduled-jobs/{id}"));
    let edited = sent(&app, Who::Mark, "PATCH", &on_board, card("Edited")).await;
    assert_eq!((edited.0, row(&app, &id).as_str()), (200, "0 1"), "{}", edited.1);

    for path in [&on_board, &as_job] {
        for who in [Who::Mark, Who::Agent(&mine)] {
            person_only(&sent(&app, who, "PATCH", path, json!({ "enabled": true })).await, path);
            assert_eq!(row(&app, &id), "0 1", "{path}");
        }
    }
    let on = sent(&app, Who::Signed(&mine), "PATCH", &on_board, json!({ "enabled": true })).await;
    assert_eq!((on.0, row(&app, &id).as_str()), (200, "1 0"), "{}", on.1);

    // The other door, once an agent has switched it off, which anyone may.
    let off = sent(&app, Who::Agent(&mine), "PATCH", &on_board, json!({ "enabled": false })).await;
    assert_eq!((off.0, row(&app, &id).as_str()), (200, "0 0"), "{}", off.1);
    person_only(&sent(&app, Who::Mark, "PATCH", &as_job, json!({ "enabled": true })).await, "the jobs door");
    let seen = sent(&app, Who::Mark, "GET", &as_job, Value::Null).await.1["contentDigest"].clone();
    let on = sent(&app, Who::Signed(&mine), "PATCH", &as_job, json!({ "enabled": true, "seen": seen })).await;
    assert_eq!((on.0, row(&app, &id).as_str()), (200, "1 0"), "{}", on.1);

    let (status, born_on) = sent(&app, Who::Signed(&mine), "POST", cards, asked_on).await;
    assert_eq!((status, &born_on["enabled"], &born_on["awaitingOwner"]), (201, &json!(true), &json!(false)), "{born_on}");
}

/// As in the app, which signs nothing here: the mark is enough, because the choice
/// can be taken back, and an agent's credential is refused whatever else it sends.
#[tokio::test(flavor = "multi_thread")]
async fn an_agent_never_chooses_the_channels_of_a_project_and_the_app_does() {
    let mine = key(9);
    let (_at, app) = with_key("channels-gate", &mine).await;
    app.ctx
        .db
        .write(|db| db.execute_batch("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('one', 'One', 'one', '/nowhere/one', 'x', 'x');"))
        .await
        .unwrap();
    let to = |chats: Value| json!({ "channelChats": chats });
    for who in [Who::Bare, Who::Agent(&mine)] {
        let refused = sent(&app, who, "PATCH", "/api/projects/one", to(json!(["-1"]))).await;
        assert_eq!((refused.0, refused.1["error"].as_str()), (403, Some("Only the person chooses the channels of a project, from the app.")));
    }
    let set = sent(&app, Who::Mark, "PATCH", "/api/projects/one", to(json!(["-1"]))).await;
    assert_eq!((set.0, &set.1["channelChats"]), (200, &json!(["-1"])), "{}", set.1);
}

/// The `jarvis-channels` of the test, first on the PATH the server builds: it writes
/// down what it is asked. The answer is all it was asked so far.
fn scheduler(app: &Arc<App>) -> impl Fn() -> String {
    let bin = app.ctx.home.join(".local/bin");
    std::fs::create_dir_all(&bin).unwrap();
    let (file, asked) = (bin.join("jarvis-channels"), bin.join("asked"));
    std::fs::write(&file, format!("#!/bin/sh\necho \"$*\" >> '{}'\necho '{{\"ok\":true,\"jobs\":[]}}'\n", asked.display())).unwrap();
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
    move || std::fs::read_to_string(&asked).unwrap_or_default()
}

/// A job of the other scheduler starts with a click, and with nobody else's request.
async fn a_click_starts_a_job_of_the_scheduler(app: &Arc<App>) {
    let asked = scheduler(app);
    let agent = key(39);
    let path = "/api/cron/jobs/nightly";
    let run = format!("{path}/run");
    let starts = [("PATCH", path, json!({ "enabled": true }), "cron enable --id nightly"), ("POST", run.as_str(), json!({}), "cron run --id nightly --json")];
    for (method, path, body, _) in &starts {
        for who in [Who::Bare, Who::Agent(&agent)] {
            person_only(&sent(app, who, method, path, body.clone()).await, path);
        }
    }
    assert_eq!(asked(), "", "the scheduler heard nothing");
    for (method, path, body, command) in starts {
        let clicked = sent(app, Who::Mark, method, path, body).await;
        assert_eq!(clicked.0, 200, "{path}: {}", clicked.1);
        assert!(asked().contains(command), "{command}: {}", asked());
    }
    let off = sent(app, Who::Agent(&agent), "PATCH", path, json!({ "enabled": false })).await;
    assert_eq!(off.0, 200, "{}", off.1);
    assert!(asked().contains("cron disable --id nightly"), "switching off is anyone's: {}", asked());
}

/// As approved by hand, on or off: with no key on macOS no route approves a card.
async fn approve(app: &Arc<App>, id: &str, on: bool) {
    let id = id.to_string();
    // A second notice with the key of one written in the last ten seconds is dropped: the key is freed.
    // Not by making the row old, which the retention would delete.
    let freed = "UPDATE notification_log SET dedupe_key = dedupe_key || ' before'";
    app.ctx
        .db
        .write(move |db| {
            db.execute(freed, [])?;
            db.execute("UPDATE scheduled_jobs SET enabled = ?1, awaiting_owner = 0 WHERE id = ?2", (on, &id))
        })
        .await
        .unwrap();
}

/// The text and the hour of an approved scheduled card: the person's click changes
/// them and leaves it approved, an agent's change takes the approval away.
async fn a_click_changes_an_approved_card(app: &Arc<App>) {
    let agent = key(38);
    let cards = "/api/boards/p/scheduled-cards";
    let card = |text: &str, cron: &str| json!({ "text": text, "status": "todo", "labels": [], "cron": cron, "timeZone": "UTC" });
    let (status, made) = sent(app, Who::Mark, "POST", cards, card("Weekly", "0 9 * * 1")).await;
    assert_eq!(status, 201, "{made}");
    let id = made["id"].as_str().expect("id").to_string();
    let path = format!("{cards}/{id}");
    let content = || read(app, &format!("SELECT json_extract(action_json, '$.text') || ', ' || json_extract(schedule_json, '$.expr') FROM scheduled_jobs WHERE id = '{id}'"));
    let told = || read(app, &format!("SELECT COUNT(*) || '' FROM notification_log WHERE group_key = 'job:{id}' AND title = 'An agent changed the scheduled card \"Theirs\"'"));

    for (on, approved) in [(true, "1 0"), (false, "0 0")] {
        approve(app, &id, on).await;
        for (text, cron) in [("Weekly report", "0 9 * * 1"), ("Weekly report", "0 10 * * 1"), ("Weekly", "0 9 * * 1")] {
            let clicked = sent(app, Who::Mark, "PATCH", &path, card(text, cron)).await;
            assert_eq!((clicked.0, content(), row(app, &id).as_str()), (200, format!("{text}, {cron}"), approved), "{}", clicked.1);
        }
        // The same content again is no change, whoever sends it.
        let same = sent(app, Who::Agent(&agent), "PATCH", &path, card("Weekly", "0 9 * * 1")).await;
        assert_eq!((same.0, row(app, &id).as_str()), (200, approved), "{}", same.1);
    }
    assert_eq!(told(), "0", "nothing to tell so far");

    for (who, on, cron, notices) in [(Who::Agent(&agent), true, "0 9 * * 1", "1"), (Who::Bare, false, "0 3 * * 1", "2")] {
        approve(app, &id, on).await;
        let theirs = sent(app, who, "PATCH", &path, card("Theirs", cron)).await;
        assert_eq!((theirs.0, content(), row(app, &id).as_str()), (200, format!("Theirs, {cron}"), "0 1"), "{}", theirs.1);
        assert_eq!((&theirs.1["awaitingOwner"], theirs.1.get("approvalRemoved")), (&json!(true), None), "{}", theirs.1);
        assert_eq!(told(), notices, "the person is told on the bell");
        // Already waiting: one more change is not told again, and a click on the text does not approve it.
        for who in [Who::Agent(&agent), Who::Mark] {
            let more = sent(app, who, "PATCH", &path, card("Theirs", "0 5 * * 1")).await;
            assert_eq!((more.0, row(app, &id).as_str(), told().as_str()), (200, "0 1", notices), "{}", more.1);
        }
    }
}

/// @covers PERSON-SIG-16
#[tokio::test(flavor = "multi_thread")]
async fn with_a_key_registered_a_click_is_enough_for_the_persons_own_automations() {
    let (_at, app) = with_key("gates-click-key", &key(37)).await;
    a_click_starts_a_job_of_the_scheduler(&app).await;
    a_click_changes_an_approved_card(&app).await;
}

/// The gate of macOS on any system: the root anchor is on and holds no key.
///
/// @covers PERSON-SIG-16
#[tokio::test(flavor = "multi_thread")]
async fn on_macos_without_a_key_the_click_passes() {
    let (_at, app) = anchored("gates-click-macos", None).await;
    // What is reserved to the signature is refused here, so what passes below asks for none.
    person_only(&sent(&app, Who::Mark, "PATCH", "/api/boards/p/scheduled-cards/none", json!({ "enabled": true })).await, "switching a card on");
    a_click_starts_a_job_of_the_scheduler(&app).await;
    a_click_changes_an_approved_card(&app).await;
}

/// @covers PERSON-SIG-06
#[tokio::test(flavor = "multi_thread")]
async fn reserved_scheduled_jobs_start_only_with_the_signature() {
    let mine = key(34);
    let (_at, app) = built("gates-jobs").await;
    let store = own_store(&app);
    let jobs = "/api/scheduled-jobs";
    let job = json!({ "name": "Daily", "schedule": { "kind": "cron", "expr": "0 9 * * *", "tz": "UTC" }, "action": { "kind": "command", "argv": ["true"], "cwd": "/" } });
    let with = |name: &str, value: Value| {
        let mut job = job.clone();
        job[name] = value;
        job
    };

    // With no key the click on the interface is the person.
    let (status, made) = sent(&app, Who::Mark, "POST", jobs, job.clone()).await;
    assert_eq!((status, &made["enabled"]), (201, &json!(true)), "{made}");

    store.write(&public(&mine), false).expect("registered");
    person_only(&sent(&app, Who::Mark, "POST", jobs, job.clone()).await, "a job asked on");
    assert_eq!(read(&app, "SELECT COUNT(*) || '' FROM scheduled_jobs"), "1", "a refused job is not saved");
    let (status, made) = sent(&app, Who::Signed(&mine), "POST", jobs, job.clone()).await;
    assert_eq!((status, &made["enabled"]), (201, &json!(true)), "{made}");

    // An agent's is saved off and waits, whatever name it declares; one asked off waits for nobody.
    let (status, made) = sent(&app, Who::Agent(&mine), "POST", jobs, with("createdBy", json!("jarvis-channels"))).await;
    assert_eq!(status, 201, "{made}");
    let id = made["id"].as_str().expect("id").to_string();
    assert_eq!(row(&app, &id), "0 1");
    assert!(bell(&app, &id).await.contains("Daily"), "the owner is told");
    let (status, quiet) = sent(&app, Who::Agent(&mine), "POST", jobs, with("enabled", json!(false))).await;
    assert_eq!((status, row(&app, quiet["id"].as_str().expect("id")).as_str()), (201, "0 0"), "{quiet}");

    let path = format!("{jobs}/{id}");
    for who in [Who::Mark, Who::Agent(&mine)] {
        person_only(&sent(&app, who, "PATCH", &path, json!({ "enabled": true })).await, "switching it on");
        person_only(&sent(&app, who, "POST", &format!("{path}/run"), json!({})).await, "running it while off");
    }
    // The answer of a question that names the job is one more way to switch it on.
    let call = json!([{ "id": "ask1", "name": "ask_user_question", "status": "waiting_for_input", "args": { "questions": [{ "question": "On?", "options": [{ "label": "Yes", "enable_job_ids": [id] }, { "label": "No" }] }] } }]).to_string();
    app.ctx
        .db
        .write(move |db| db.execute("INSERT INTO messages (id, session_key, role, content, tool_calls, partial, timestamp, sort_order) VALUES ('m1', 'topic:t', 'assistant', '', ?1, 0, 'x', 0)", [call]))
        .await
        .unwrap();
    let answer = json!({ "sessionKey": "topic:t", "toolCallId": "ask1", "response": { "kind": "questions", "answers": { "On?": "Yes" } } });
    person_only(&sent(&app, Who::Mark, "POST", "/api/chat/tool-response", answer).await, "a question that names it");
    assert_eq!(row(&app, &id), "0 1", "still off, still waiting");

    let seen = sent(&app, Who::Mark, "GET", &path, Value::Null).await.1["contentDigest"].clone();
    let on = sent(&app, Who::Signed(&mine), "PATCH", &path, json!({ "enabled": true, "seen": seen })).await;
    assert_eq!((on.0, row(&app, &id).as_str()), (200, "1 0"), "{}", on.1);
}

/// A card in review on the board of the test project.
async fn card_in_review(app: &Arc<App>) {
    app.ctx
        .db
        .write(|db| db.execute("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('seen', 'p', 'a', 'review', '2026-01-01', '2026-01-01')", []))
        .await
        .unwrap();
}

/// @covers PERSON-SIG-06
#[tokio::test(flavor = "multi_thread")]
async fn reserved_sight_ok_is_never_an_agents() {
    let mine = key(35);
    let (_at, app) = with_key("gates-sight", &mine).await;
    card_in_review(&app).await;
    let (status, said) = sent(&app, Who::Agent(&mine), "POST", "/api/boards/p/tasks/seen/comments", json!({ "content": "ok" })).await;
    assert_eq!((status, said["code"].as_str()), (403, Some("agent_ok_refused")), "{said}");
    assert_eq!(read(&app, "SELECT COUNT(*) || '' FROM task_comments WHERE task_id = 'seen'"), "0", "nothing was saved");
    assert_eq!(read(&app, "SELECT status FROM tasks WHERE id = 'seen'"), "review");
}

type Frames = Arc<Mutex<Vec<Value>>>;

/// The front the server posts its window frames to.
async fn front() -> (u16, Frames) {
    let frames = Frames::default();
    let seen = frames.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let router = axum::Router::new().fallback(move |body: axum::body::Bytes| {
        seen.lock().unwrap().extend(serde_json::from_slice(&body).ok());
        async { "{}" }
    });
    tokio::spawn(async move { axum::serve(listener, router).await });
    (port, frames)
}

/// The windows were told that the key went `from` one `to` another.
async fn told(frames: &Frames, from: &str, to: &str) -> bool {
    let wanted = json!({ "type": "person-key:changed", "from": key_fingerprint(from), "to": key_fingerprint(to) });
    for _ in 0..100 {
        if frames.lock().unwrap().contains(&wanted) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    false
}

/// `<ts>.<nonce>.<signature>` over the replacement of the key with `next`.
fn replacement(key: &SigningKey, next: &str, ts: i64, nonce: &str) -> String {
    let signed = key.sign(format!("enroll\n{next}\n{ts}\n{nonce}").as_bytes());
    format!("{ts}.{nonce}.{}", base64_of(&signed.to_bytes()))
}

/// @covers PERSON-SIG-04
#[tokio::test(flavor = "multi_thread")]
async fn enrol_the_first_key_wins_and_another_needs_its_signature() {
    let (port, frames) = front().await;
    let (_at, app) = built_with_front("enrol-first", port).await;
    let store = own_store(&app);
    let (mine, theirs, third) = (key(41), key(42), key(43));
    let (first, second) = (public(&mine), public(&theirs));
    let file = store.home.join("person-key.pub");
    let kept = || std::fs::read_to_string(&file).unwrap_or_default().trim().to_string();
    let path = "/api/person-key";

    person_only(&sent(&app, Who::Agent(&mine), "POST", path, json!({ "publicKey": first })).await, "an agent");
    assert_eq!(kept(), "");
    assert_eq!(sent(&app, Who::Mark, "POST", path, json!({ "publicKey": "AAAA" })).await.0, 400);
    assert_eq!(sent(&app, Who::Mark, "POST", path, json!({ "publicKey": first })).await, (200, json!({ "enrolled": true, "replaced": false })));
    assert_eq!(kept(), first);
    let shown = sent(&app, Who::Mark, "GET", path, Value::Null).await.1;
    assert_eq!((&shown["enrolled"], &shown["fingerprint"]), (&json!(true), &json!(key_fingerprint(&first))));
    assert!(!shown.to_string().contains(&first), "the key itself is never shown");

    let now = now_ms();
    for (why, body) in [
        ("nothing", json!({ "publicKey": second })),
        ("a guessed code", json!({ "publicKey": second, "code": "000000" })),
        ("signed by the new key", json!({ "publicKey": second, "replaceSignature": replacement(&theirs, &second, now, &nonce()) })),
        ("signed for a third key", json!({ "publicKey": second, "replaceSignature": replacement(&mine, &public(&third), now, &nonce()) })),
        ("an old signature", json!({ "publicKey": second, "replaceSignature": replacement(&mine, &second, now - 600_000, &nonce()) })),
    ] {
        let refused = sent(&app, Who::Mark, "POST", path, body).await;
        assert_eq!((refused.0, kept().as_str()), (403, first.as_str()), "{why}: {}", refused.1);
    }
    let good = nonce();
    let proof = json!({ "publicKey": second, "replaceSignature": replacement(&mine, &second, now_ms(), &good) });
    person_only(&sent(&app, Who::Agent(&mine), "POST", path, proof.clone()).await, "an agent with the right signature");
    assert_eq!(sent(&app, Who::Mark, "POST", path, proof).await, (200, json!({ "enrolled": true, "replaced": true })));
    assert_eq!(kept(), second);
    assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600, "the file is the owner's alone");
    assert!(told(&frames, &first, &second).await, "the change is told: {:?}", frames.lock().unwrap());

    // A nonce already spent on a replacement does not serve another one.
    let again = json!({ "publicKey": first, "replaceSignature": replacement(&theirs, &first, now_ms(), &good) });
    assert_eq!((sent(&app, Who::Mark, "POST", path, again).await.0, kept()), (403, second));
}

/// @covers PERSON-SIG-04
#[tokio::test(flavor = "multi_thread")]
async fn enrol_another_key_with_the_code_of_the_channel_once() {
    let (_at, app) = built("enrol-code").await;
    let store = own_store(&app);
    let inbox = app.root.join("inbox");
    app.services.swap(Arc::new(PersonKeyCode::new(Some(format!("cat > '{}'", inbox.display())))));
    let (first, second, third) = (public(&key(44)), public(&key(45)), public(&key(46)));
    store.write(&first, false).expect("registered");
    let path = "/api/person-key";

    person_only(&sent(&app, Who::Agent(&key(44)), "POST", "/api/person-key/code", json!({})).await, "an agent asks for a code");
    let asked = sent(&app, Who::Mark, "POST", "/api/person-key/code", json!({})).await;
    assert_eq!(asked, (202, json!({ "sent": true })), "the code is not in the answer");
    let code = std::fs::read_to_string(&inbox).unwrap().trim().to_string();
    let wrong = if code == "000000" { "111111" } else { "000000" };

    assert_eq!(sent(&app, Who::Mark, "POST", path, json!({ "publicKey": second, "code": wrong })).await.0, 403);
    assert_eq!(store.read(), Some(first));
    assert_eq!(sent(&app, Who::Mark, "POST", path, json!({ "publicKey": second, "code": code })).await, (200, json!({ "enrolled": true, "replaced": true })));
    assert_eq!(sent(&app, Who::Mark, "POST", path, json!({ "publicKey": third, "code": code })).await.0, 403, "a code serves once");
    assert_eq!(store.read(), Some(second));
}

/// @covers PERSON-SIG-04
#[tokio::test(flavor = "multi_thread")]
async fn enrol_a_change_after_a_restart_is_told_to_the_person() {
    let (port, frames) = front().await;
    let (_at, app) = built_with_front("enrol-restart", port).await;
    let mine = key(47);
    let (first, second) = (public(&mine), public(&key(48)));
    own_store(&app).write(&first, false).expect("registered");
    // A new store on the same file is the server started again; it sees the key it has.
    own_store(&app);
    assert_eq!(sent(&app, Who::Mark, "GET", "/api/person-key", Value::Null).await.1["enrolled"], true);

    let proof = json!({ "publicKey": second, "replaceSignature": replacement(&mine, &second, now_ms(), &nonce()) });
    assert_eq!(sent(&app, Who::Mark, "POST", "/api/person-key", proof).await.0, 200);
    assert!(told(&frames, &first, &second).await, "the change is told: {:?}", frames.lock().unwrap());
}
