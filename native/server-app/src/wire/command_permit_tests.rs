//! The one-time permission of a command (AGENT-PERMIT-01) through the server's own
//! routes: the question on its row, the click, and the permission a CLI asks.

use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{HeaderMap, HeaderName, Request};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use p256::ecdsa::signature::Signer;
use p256::pkcs8::EncodePublicKey;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use topics_server_core::js::now_ms;
use topics_server_core::{Caller, Role};
use topics_server_shared::server::command_permit::{ApprovedCommand, COMMAND_PERMITS};
use topics_server_system_around::security::person_key::{AdminAnchor, PersonKeys};
use tower::ServiceExt;

use super::anchored_tests::anchored;
use super::chat_api::approvals::ssh_landing::SshProgram;
use super::chat_around::person::Person;
use super::person_gates_tests::{key, public, signature};
use super::switch_on_tests::{ask, built, Scratch};
use crate::App;

const TAKE: &str = "/api/chat/command-permit/take";

/// A row of the chat that carries this call, as its turn writes it.
async fn row(app: &Arc<App>, session: &str, call: Value) {
    let (session, id, calls) = (session.to_string(), format!("row-{}", call["id"].as_str().unwrap()), json!([call]).to_string());
    app.ctx
        .db
        .write(move |db| {
            db.execute(
                "INSERT INTO messages (id, session_key, role, content, tool_calls, partial, timestamp, sort_order) VALUES (?1, ?2, 'assistant', '', ?3, 0, 'x', (SELECT COUNT(*) FROM messages))",
                [id, session, calls],
            )
        })
        .await
        .unwrap();
}

/// The permission a CLI asks for a shell line, once the line is on the chat's row.
async fn bash(app: &Arc<App>, session: &str, id: &str, command: &str) -> Value {
    row(app, session, json!({ "id": id, "name": "Bash", "status": "running", "args": { "command": command } })).await;
    asked(app, session, id, command).await
}

async fn asked(app: &Arc<App>, session: &str, id: &str, command: &str) -> Value {
    let body = json!({ "toolName": "Bash", "toolUseId": id, "input": { "command": command }, "legMs": 100 });
    ask(app, "POST", &format!("/api/sessions/{session}/permission"), body, true).await.1
}

const ANSWER: &str = "/api/chat/tool-response";

/// Who answers, and what goes with the request.
enum By {
    /// The registered key signs this very request.
    Person,
    /// The mark of the interface alone: any process of this computer can send it.
    Mark,
    /// The same signature, from a request that carries an agent's credential.
    Agent,
    /// Headers made elsewhere.
    Headers(Vec<(&'static str, String)>),
}

/// The app of a person whose key an administrator installed.
async fn signing(name: &str) -> (Scratch, Arc<App>) {
    let (at, app) = built(name).await;
    let mut keys = PersonKeys::new(app.root.join("person"), None, None);
    keys.admin = Some(AdminAnchor { read: Arc::new(|| Some(public(&key(1)))), install: Arc::new(|_| Ok(())), can_ask: true });
    app.services.put(Arc::new(keys));
    (at, app)
}

/// The question on its row, and an answer to it from the panel that drew the command.
async fn answered(app: &Arc<App>, id: &str, command: &str, answer: &str, by: By) {
    let (status, said) = answered_from(app, id, command, answer, by, json!([command])).await;
    assert_eq!(status, 200, "{said}");
}

/// `drawn`: the commands of the options pressed, as the panel that answers drew them.
async fn answered_from(app: &Arc<App>, id: &str, command: &str, answer: &str, by: By, drawn: Value) -> (u16, Value) {
    question(app, id, command).await;
    post(app, &answer_body(id, answer, &drawn), by).await
}

async fn question(app: &Arc<App>, id: &str, command: &str) {
    let options = json!([{ "label": "Delete them", "approve_command": command }, { "label": "Leave them" }]);
    row(app, "topic:t", json!({ "id": id, "name": "ask_user_question", "status": "waiting_for_input", "args": { "questions": [{ "question": id, "class": "irreversible", "options": options }] } })).await;
}

fn answer_body(id: &str, answer: &str, drawn: &Value) -> String {
    json!({ "sessionKey": "topic:t", "toolCallId": id, "response": { "kind": "questions", "answers": { id: answer }, "approves": drawn } }).to_string()
}

async fn post(app: &Arc<App>, body: &str, by: By) -> (u16, Value) {
    let signed = || ("x-topics-person-signature", signature(&key(1), "POST", ANSWER, body));
    let more = match by {
        By::Person => vec![signed()],
        By::Mark => vec![],
        By::Agent => vec![signed(), ("x-topics-session-token", "an-agent".to_string())],
        By::Headers(headers) => headers,
    };
    let mut request = Request::builder().method("POST").uri(ANSWER).header("host", "localhost").header("content-type", "application/json").header("x-topics-action-origin", "interface");
    for (name, value) in more {
        request = request.header(name, value);
    }
    let mut request = request.body(Body::from(body.to_string())).unwrap();
    request.extensions_mut().insert(Caller { role: Some(Role::Owner), address: std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST), via_tunnel: false, ..Caller::unknown() });
    let response = app.router().with_state(app.ctx.clone()).oneshot(request).await.unwrap();
    let status = response.status().as_u16();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

fn held(command: &str) -> bool {
    COMMAND_PERMITS.holds("topic:t", command, None, now_ms())
}

fn passed(answer: &Value) -> bool {
    answer["decision"] == "allow"
}

/// @covers AGENT-PERMIT-01
#[tokio::test(flavor = "multi_thread")]
async fn a_click_lets_the_command_on_the_panel_run_once_in_its_chat() {
    let (_at, app) = signing("permit-click").await;
    let command = "find /opt/permit-click/shots /opt/permit-click/clips -delete";
    let before = bash(&app, "topic:t", "b1", command).await;
    assert!(before["reason"].as_str().is_some_and(|r| r.contains("Comando bloccato") && r.contains("approve_command")), "{before}"); // allow-italian: the refusal the model reads

    for (id, answer, by) in [("q1", "Leave them", By::Person), ("q2", "Delete them, go on", By::Person), ("q3", "I say: Delete them", By::Person), ("q4", "Delete them", By::Agent)] {
        answered(&app, id, command, answer, by).await;
        assert!(!passed(&bash(&app, "topic:t", &format!("after-{id}"), command).await), "{answer}");
    }

    answered(&app, "q5", command, "Delete them", By::Person).await;
    assert!(!passed(&bash(&app, "topic:t", "b2", "find /opt/permit-click/shots /opt/permit-click/clipz -delete").await), "one letter changed");
    assert!(!passed(&bash(&app, "topic:u", "b3", command).await), "another chat");
    assert!(!passed(&asked(&app, "topic:t", "nobody-said", command).await), "a call the chat's turn never made");
    assert_eq!(bash(&app, "topic:t", "b4", command).await, json!({ "decision": "allow" }));
    assert!(!passed(&bash(&app, "topic:t", "b5", command).await), "the second time");
}

const HOSTS: &str = "/api/chat/command-hosts";
const FOUR: &str = "/srv/a/one /srv/a/two /srv/a/three /srv/a/four";

/// The app with an `ssh` of its own: the real program, reading a made up configuration.
async fn with_ssh(name: &str, config: &str) -> (Scratch, Arc<App>, std::path::PathBuf) {
    let (at, app) = signing(name).await;
    let (program, file) = (app.root.join("ssh"), app.root.join("ssh_config"));
    std::fs::write(&file, config).unwrap();
    std::fs::write(&program, format!("#!/bin/sh\nexec /usr/bin/ssh -F '{}' \"$@\"\n", file.display())).unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
    app.services.put(Arc::new(SshProgram(program)));
    (at, app, file)
}

/// What the panel shows under the command of this question.
async fn hosts(app: &Arc<App>, id: &str) -> Value {
    ask(app, "GET", &format!("{HOSTS}?sessionKey=topic:t&toolCallId={id}"), Value::Null, false).await.1["hosts"].clone()
}

/// The signed click of a panel that drew this command, landing there.
async fn answers(app: &Arc<App>, id: &str, command: &str, lands: &str) {
    let response = json!({ "kind": "questions", "answers": { id: "Delete them" }, "approves": [command], "lands": [lands] });
    let body = json!({ "sessionKey": "topic:t", "toolCallId": id, "response": response }).to_string();
    let (status, said) = post(app, &body, By::Person).await;
    assert_eq!(status, 200, "{said}");
}

/// @covers AGENT-PERMIT-01
#[tokio::test(flavor = "multi_thread")]
async fn a_click_lets_one_deletion_on_another_machine_run_once() {
    let config = "Host box\n  HostName 10.9.8.7\n  User root\n  Port 2222\n";
    let (_at, app, file) = with_ssh("permit-ssh", config).await;
    let on = |host: &str, folders: &str| format!("ssh {host} 'rm -r {folders}'");
    let command = on("box", FOUR);
    let before = bash(&app, "topic:t", "s1", &command).await;
    assert!(!passed(&before) && before["reason"].as_str().is_some_and(|r| r.contains("approve_command")), "{before}");

    question(&app, "s-q", &command).await;
    assert_eq!(hosts(&app, "s-q").await, json!([{ "command": command, "host": "10.9.8.7", "user": "root", "port": "2222" }]));
    answers(&app, "s-q", &command, "root@10.9.8.7:2222").await;
    for (id, other) in [("s2", on("box", &format!("{FOUR} /srv/a/five"))), ("s3", on("other", FOUR)), ("s4", format!("ssh box rm -r {FOUR}"))] {
        assert!(!passed(&bash(&app, "topic:t", id, &other).await), "{other}");
    }
    // The configuration changes after the click: another host, or any other line of it.
    for (id, changed) in [("s5", "Host box\n  HostName 10.9.8.8\n  User root\n  Port 2222\n"), ("s6", "Host box\n  HostName 10.9.8.7\n  User root\n  Port 2222\n  Compression yes\n"), ("s7", "Host box\n  ProxyCommand nc elsewhere 22\n"), ("s8", "not a configuration\n")] {
        std::fs::write(&file, changed).unwrap();
        let said = bash(&app, "topic:t", id, &command).await;
        assert!(!passed(&said) && said["reason"].as_str().is_some_and(|r| r.contains("configurazione di ssh")), "{changed}: {said}"); // allow-italian: the refusal the model reads
    }
    std::fs::write(&file, config).unwrap();
    assert_eq!(bash(&app, "topic:t", "s9", &command).await, json!({ "decision": "allow" }));
    assert!(!passed(&bash(&app, "topic:t", "s10", &command).await), "the second time");

    let root = on("box", "/srv/a/one /root");
    question(&app, "s-root", &root).await;
    hosts(&app, "s-root").await;
    answers(&app, "s-root", &root, "root@10.9.8.7:2222").await;
    assert!(!passed(&bash(&app, "topic:t", "s11", &root).await));
}

/// @covers AGENT-PERMIT-01
#[tokio::test(flavor = "multi_thread")]
async fn an_ssh_that_can_lead_elsewhere_is_not_approved() {
    let (_at, app, file) = with_ssh("permit-ssh-away", "").await;
    let plain = "Host box\n  HostName 10.9.8.7\n  User root\n";
    for (n, (more, why)) in [
        ("  ProxyCommand nc elsewhere 22\n", "proxy"),
        ("  ProxyJump elsewhere\n", "proxy"),
        ("  ControlPath /tmp/permit-ssh-%C\n", "control_path"),
        ("  KnownHostsCommand /opt/x %H\n", "known_hosts_command"),
        ("  PermitLocalCommand yes\n  LocalCommand /opt/x\n", "local_command"),
        ("  NoSuchOption yes\n", "unreadable"),
    ]
    .into_iter()
    .enumerate()
    {
        std::fs::write(&file, format!("{plain}{more}")).unwrap();
        let (id, command) = (format!("away-{n}"), format!("ssh box 'rm -r /srv/away/{n}'"));
        question(&app, &id, &command).await;
        assert_eq!(hosts(&app, &id).await, json!([{ "command": command, "refused": why }]), "{more}");
        answers(&app, &id, &command, "root@10.9.8.7:22").await;
        assert!(!held(&command), "{more}");
    }
    // One connection of its own, said on the line.
    std::fs::write(&file, format!("{plain}  ControlPath /tmp/permit-ssh-%C\n")).unwrap();
    let command = "ssh -o ControlPath=none box 'rm -r /srv/away/alone'";
    question(&app, "alone", command).await;
    assert_eq!(hosts(&app, "alone").await[0]["host"], "10.9.8.7");
    answers(&app, "alone", command, "root@10.9.8.7:22").await;
    assert!(held(command));

    // The panel never read the host, or read another one first.
    std::fs::write(&file, plain).unwrap();
    let unread = "ssh box 'rm -r /srv/away/unread'";
    question(&app, "unread", unread).await;
    answers(&app, "unread", unread, "root@10.9.8.7:22").await;
    assert!(!held(unread));
    let moved = "ssh box 'rm -r /srv/away/moved'";
    question(&app, "moved", moved).await;
    hosts(&app, "moved").await;
    std::fs::write(&file, "Host box\n  HostName 10.9.8.8\n").unwrap();
    assert_eq!(hosts(&app, "moved").await[0]["refused"], "changed");
    answers(&app, "moved", moved, "root@10.9.8.7:22").await;
    assert!(!passed(&bash(&app, "topic:t", "m1", moved).await));

    // The server read one host, and the panel the person looked at said another.
    std::fs::write(&file, plain).unwrap();
    let other = "ssh box 'rm -r /srv/away/other'";
    for (id, lands) in [("other-1", "root@10.9.8.8:22"), ("other-2", "")] {
        question(&app, id, other).await;
        assert_eq!(hosts(&app, id).await[0]["host"], "10.9.8.7");
        answers(&app, id, other, lands).await;
        assert!(!held(other), "{lands:?}");
    }
}

/// @covers AGENT-PERMIT-01
#[tokio::test(flavor = "multi_thread")]
async fn an_ssh_that_does_not_answer_is_a_refusal() {
    let (_at, app) = signing("permit-ssh-slow").await;
    let program = app.root.join("ssh");
    std::fs::write(&program, "#!/bin/sh\nexec sleep 60\n").unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
    app.services.put(Arc::new(SshProgram(program)));
    let command = "ssh box 'rm -r /srv/slow/one'";
    question(&app, "slow", command).await;
    assert_eq!(hosts(&app, "slow").await[0]["refused"], "unreadable");
}

/// A place that answers without the command on screen only answers.
///
/// @covers AGENT-PERMIT-01
#[tokio::test(flavor = "multi_thread")]
async fn an_answer_from_where_the_command_is_not_shown_approves_nothing() {
    let (_at, app) = signing("permit-unseen").await;
    let command = "rm -rf /opt/permit-unseen/x";
    for (n, drawn) in [Value::Null, json!([]), json!([null]), json!(["rm -rf /opt/permit-unseen/y"])].into_iter().enumerate() {
        let (status, said) = answered_from(&app, &format!("q{n}"), command, "Delete them", By::Person, drawn).await;
        assert_eq!(status, 200, "{said}");
        assert!(!passed(&bash(&app, "topic:t", &format!("b{n}"), command).await));
    }
}

/// @covers AGENT-PERMIT-01
#[tokio::test(flavor = "multi_thread")]
async fn a_click_does_not_lift_what_is_not_the_persons_to_lift() {
    let (_at, app) = signing("permit-beyond").await;
    let root = app.root.to_string_lossy().into_owned();
    for (n, command) in ["rm -rf /", "git reset --hard; rm -rf /", "pkill -f permit-beyond -P 1", "rm -rf /opt/permit-beyond; pkill -f permit-beyond -P 1", "rm -rf relative", "rm -rf $HOME"].iter().enumerate() {
        answered(&app, &format!("q{n}"), command, "Delete them", By::Person).await;
        let said = bash(&app, "topic:t", &format!("b{n}"), command).await;
        assert!(!passed(&said) && !said["reason"].as_str().unwrap_or_default().contains("approve_command"), "{root}: {command}: {said}");
    }
}

/// @covers AGENT-PERMIT-01
#[tokio::test(flavor = "multi_thread")]
async fn a_ticket_without_the_daemon_token_spends_nothing() {
    let (_at, app) = built("permit-ticket").await;
    let command = "rm -rf /opt/permit-ticket";
    COMMAND_PERMITS.grant("topic:permit-ticket", &ApprovedCommand { command: command.into(), cwd: None }, None, now_ms());
    let ticket = COMMAND_PERMITS.open_turn("topic:permit-ticket").unwrap();
    let (status, body) = ask(&app, "POST", TAKE, json!({ "command": command, "sessionKey": "topic:permit-ticket", "ticket": ticket }), true).await;
    assert_eq!(status, 401, "{body}");
    assert!(COMMAND_PERMITS.holds("topic:permit-ticket", command, None, now_ms()));
}

/// The mark of the interface is a header any process of this computer can send.
///
/// @covers AGENT-PERMIT-01
#[tokio::test(flavor = "multi_thread")]
async fn without_the_persons_signature_a_click_is_only_an_answer() {
    // No key anywhere; the owner's «off» behind the root anchor; the same with no «off».
    for (n, protection) in [None, Some(Some("off\n")), Some(None)].into_iter().enumerate() {
        let (_at, app) = match protection {
            None => built("permit-no-key").await,
            Some(word) => anchored(&format!("permit-off-{n}"), word).await,
        };
        let command = format!("rm -rf /opt/permit-unsigned-{n}/x");
        answered(&app, "q", &command, "Delete them", By::Mark).await;
        assert!(!held(&command), "{protection:?}");
        assert!(!passed(&bash(&app, "topic:t", "b", &command).await), "{protection:?}");
        // A key nobody registered signs nothing.
        answered(&app, "q2", &command, "Delete them", By::Person).await;
        assert!(!held(&command), "{protection:?}");
    }
}

/// @covers AGENT-PERMIT-01
#[tokio::test(flavor = "multi_thread")]
async fn a_key_left_in_the_home_folder_signs_no_command() {
    let (_at, app) = built("permit-home-key").await;
    let home = app.root.join("person");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(home.join("person-key.pub"), public(&key(1))).unwrap();
    app.services.put(Arc::new(PersonKeys::new(home, None, None)));
    let command = "rm -rf /opt/permit-home-key/x";
    answered(&app, "q", command, "Delete them", By::Person).await;
    assert!(!held(command));
}

/// @covers AGENT-PERMIT-01
#[tokio::test(flavor = "multi_thread")]
async fn one_signature_approves_the_body_it_was_made_for_and_once() {
    let (_at, app) = signing("permit-signed").await;
    let command = "rm -rf /opt/permit-signed/x";
    question(&app, "q", command).await;
    let (yes, other) = (answer_body("q", "Delete them", &json!([command])), answer_body("q", "Leave them", &json!([command])));
    let made_for = |body: &str| ("x-topics-person-signature", signature(&key(1), "POST", ANSWER, body));

    // Told to sign, and nothing else happened: the answer still waits on the panel.
    let (status, said) = post(&app, &yes, By::Mark).await;
    assert_eq!((status, said["code"].as_str()), (403, Some("person_only")), "{said}");
    assert!(!held(command));
    let wrong = [made_for(&other), ("x-topics-person-signature", signature(&key(2), "POST", ANSWER, &yes)), ("x-topics-person-signature", signature(&key(1), "POST", "/api/chat/other", &yes))];
    for header in wrong {
        assert_eq!(post(&app, &yes, By::Headers(vec![header])).await.0, 403);
        assert!(!held(command));
    }

    // The signature of the person, and then the same one again.
    let header = made_for(&yes);
    assert_eq!(post(&app, &yes, By::Headers(vec![header.clone()])).await.0, 200);
    assert!(COMMAND_PERMITS.take("topic:t", command, None, None, now_ms()));
    post(&app, &yes, By::Headers(vec![header])).await;
    assert!(!held(command));
    let person = Person::new(&app, &app.ctx);
    let (name, value) = made_for(&yes);
    let headers = [("x-topics-action-origin", "interface"), (name, value.as_str())];
    let headers: HeaderMap = headers.iter().map(|(n, v)| (HeaderName::from_static(n), v.parse().unwrap())).collect();
    let signed = || tokio::task::block_in_place(|| person.signed_by_installed_key("POST", ANSWER, &headers, yes.as_bytes()));
    assert!(signed() && !signed(), "good for one reading");

    // Refused the signature, the person can still send the answer alone.
    let (status, said) = answered_from(&app, "q-plain", command, "Delete them", By::Mark, json!([])).await;
    assert_eq!(status, 200, "{said}");
    assert!(!held(command));
}

/// The header a phone sends for this body, by the passkey of this seed.
fn passkey(seed: u8, body: &str) -> (&'static str, String) {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0x9a7e_ffff_0000);
    let (ts, nonce) = (now_ms(), format!("{:032x}", NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
    let digest: String = Sha256::digest(body).iter().map(|b| format!("{b:02x}")).collect();
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(format!("v2\nPOST\n{ANSWER}\n{digest}\n{ts}\n{nonce}")));
    let client = json!({ "type": "webauthn.get", "challenge": challenge, "origin": "https://phone.example" }).to_string();
    let device = [&Sha256::digest("phone.example")[..], &[5, 0, 0, 0, 0]].concat();
    let signed: p256::ecdsa::Signature = phone(seed).sign(&[&device[..], &Sha256::digest(&client)].concat());
    let encoded = [&device[..], client.as_bytes(), signed.to_der().as_bytes()].map(|part| URL_SAFE_NO_PAD.encode(part)).join(".");
    ("x-topics-passkey", format!("{ts}.{nonce}.Y3JlZA.{encoded}"))
}

fn phone(seed: u8) -> p256::ecdsa::SigningKey {
    p256::ecdsa::SigningKey::from_slice(&[seed; 32]).unwrap()
}

/// The protection switched off and a passkey on the phone: the phone approves, the
/// computer, which can sign nothing, only answers.
///
/// @covers AGENT-PERMIT-01
#[tokio::test(flavor = "multi_thread")]
async fn the_passkey_of_the_phone_approves_and_the_computer_without_a_key_only_answers() {
    let (_at, app) = anchored("permit-phone", Some("off\n")).await;
    let file = app.root.join("anchor/person-passkeys");
    let public = p256::PublicKey::from(phone(7).verifying_key()).to_public_key_der().unwrap();
    std::fs::write(&file, format!("Y3JlZA:{}:phone.example", URL_SAFE_NO_PAD.encode(public.as_bytes()))).unwrap();
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
    let command = "rm -rf /opt/permit-phone/x";

    // The app of the computer knows it cannot sign, and says it approves nothing.
    let (status, said) = answered_from(&app, "q1", command, "Delete them", By::Mark, json!([])).await;
    assert_eq!(status, 200, "{said}");
    assert!(!held(command));

    question(&app, "q2", command).await;
    let yes = answer_body("q2", "Delete them", &json!([command]));
    assert_eq!(post(&app, &yes, By::Headers(vec![passkey(8, &yes)])).await.0, 403, "another phone");
    assert!(!held(command));
    assert_eq!(post(&app, &yes, By::Headers(vec![passkey(7, &yes)])).await.0, 200);
    assert!(held(command));
}
