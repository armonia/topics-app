//! The administrator rights of a run a person started (CHAT-RUN-06): on Linux
//! the password `sudo` asks for, in the run's own block; on a Mac the
//! confirmation of the installed service, which shows the command and asks
//! Touch ID. The server never learns a Mac password, and keeps no password.
//!
//! Both are offered only for a command the reply itself holds, to the window
//! that pressed Run: it sent a key of its own with the Run, and only the
//! request carrying that key sees the question and may answer it.
//!
//! A Run pressed on a phone away from the computer asks no window: the person
//! signs the command there with their passkey, and the Mac service verifies it.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, Weak};

use axum::http::HeaderMap;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use topics_server_attention::api::{topic_subject, AttentionStore};
use topics_server_core::{dirs, Ctx};
use topics_server_fleet::api::commands::*;
#[cfg(unix)]
use topics_server_system_around::security::passkey::{assertion_is_signed, phone_run_is_on, read_passkeys, Assertion, Passkey};

use super::host::guard;
#[cfg(unix)]
use super::mac_service;
use super::Fleet;
use crate::wire::chat_around::person::Person;
use crate::App;

/// The key of the window that pressed Run, sent to read and answer its question.
pub(super) const KEY_HEADER: &str = "x-topics-run-key";
const KEY_MIN: usize = 32;
const PASSWORD_MAX: usize = 1024;
/// Sent with Run by an app that can sign with a passkey of this device.
const CONFIRM_HEADER: &str = "x-topics-run-confirm";

struct Ask {
    session: String,
    key: String,
    way: Way,
}

enum Way {
    #[cfg(target_os = "linux")]
    Password(Arc<PasswordChannel>),
    /// The call to the Mac service; `Some` when a phone is to sign.
    #[cfg(unix)]
    Mac(mac_service::Open, Option<Phone>),
    /// Windows offers neither.
    #[cfg(not(unix))]
    Never(std::convert::Infallible),
}

/// What the passkey of the phone signs, and which passkeys can.
#[cfg(unix)]
#[derive(Clone)]
struct Phone {
    cwd: String,
    command: String,
    passkeys: Vec<Passkey>,
}

/// The challenge of one confirmation: the command to the character, its folder
/// and the nonce of the one request. `request.swift` and the app build the same.
#[cfg(unix)]
fn admin_challenge(nonce: &str, phone: &Phone) -> [u8; 32] {
    Sha256::digest(format!("topics-admin-run\nv1\n{nonce}\n{}\n{}", phone.cwd, phone.command)).into()
}

/// The passkeys of the person registered on the very origin the Run came from,
/// none while root has not switched the phone on. A debug build also takes the
/// files of the tests (`Person::keys`).
#[cfg(unix)]
fn passkeys_for(app: &Arc<App>, ctx: &Ctx, headers: &HeaderMap) -> Vec<Passkey> {
    let origin = headers.get("origin").and_then(|v| v.to_str().ok()).unwrap_or_default();
    let keys = Person::new(app, ctx).keys();
    if !phone_run_is_on(&keys) {
        return Vec::new();
    }
    read_passkeys(&keys).into_iter().filter(|k| k.origin.as_deref() == Some(origin)).collect()
}

/// The runs that ask, or may ask, for administrator rights. Memory only.
#[derive(Default)]
pub(super) struct Asks {
    runs: Mutex<HashMap<String, Ask>>,
    cancelled: Mutex<HashSet<String>>,
    /// The runs that ended refused, with the exit code recorded for them.
    refused: Mutex<HashMap<String, Option<i64>>>,
}

/// Does the command name `sudo` as a word of its own?
pub(super) fn wants_admin(command: &str) -> bool {
    command.split(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | '-'))).any(|word| word == "sudo")
}

fn same_key(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0, |d, (x, y)| d | (x ^ y)) == 0
}

fn publish(app: &App, session: &str, message: &str, run: &str) {
    app.ctx.events.publish(json!({ "type": "command-run:updated", "sessionKey": session, "messageId": message, "runId": run, "status": "running" }));
}

/// The chat in the column wears the sign of a question waiting for the person.
fn hold(app: &App, topic: Option<&str>, run: &str, waiting: Option<(&str, &str)>) {
    let (Some(topic), Some(store)) = (topic, app.services.find::<Mutex<AttentionStore>>()) else { return };
    let (subject, source) = (topic_subject(topic), format!("sudo:{run}"));
    let mut store = guard(&store);
    match waiting {
        Some((id, text)) => {
            store.open_hold(&subject, &source, "question", &format!("sudo:{id}"), Some(text), None);
        }
        None => {
            store.close_hold(&subject, &source);
        }
    }
}

/// What a run being started will tell the chat, before it has an id.
#[derive(Clone)]
pub(super) struct About {
    pub session: String,
    pub message: String,
    pub topic: Option<String>,
}

#[cfg(target_os = "linux")]
struct RunEvents {
    app: Weak<App>,
    fleet: Weak<Fleet>,
    about: About,
    run: Arc<OnceLock<String>>,
}

#[cfg(target_os = "linux")]
impl PasswordEvents for RunEvents {
    fn changed(&self, prompt: Option<PasswordPrompt>) {
        let (Some(app), Some(run)) = (self.app.upgrade(), self.run.get()) else { return };
        let waiting = prompt.as_ref().filter(|p| p.phase == "asking").map(|p| (p.id.as_str(), p.command.as_str()));
        hold(&app, self.about.topic.as_deref(), run, waiting);
        publish(&app, &self.about.session, &self.about.message, run);
    }

    fn expired(&self) {
        if let (Some(fleet), Some(run)) = (self.fleet.upgrade(), self.run.get()) {
            cancel(&fleet, run);
        }
    }
}

/// A Run being started with administrator rights in mind.
pub(super) struct Prepared {
    key: String,
    about: About,
    #[cfg(target_os = "linux")]
    channel: Option<(Arc<PasswordChannel>, Arc<OnceLock<String>>)>,
    #[cfg(unix)]
    mac: Option<(mac_service::Call, Option<Phone>)>,
    /// What runs instead of the command, on a Mac.
    pub command: Option<String>,
    /// And what that reads.
    pub stdin: Option<Arc<std::io::PipeReader>>,
    pub env: Vec<(String, String)>,
}

fn mac_service_socket() -> Option<PathBuf> {
    #[cfg(unix)]
    return mac_service::socket();
    #[cfg(not(unix))]
    None
}

/// Can this server offer administrator rights to a run at all?
pub(super) fn available() -> bool {
    mac_service_socket().is_some() || AskpassTrust::find().is_some()
}

/// `Ok(None)` when this run gets nothing: no key, no person, no installed helper.
///
/// `Err`, and nothing may start, when the Mac window would open without the
/// person's signature while a key of theirs is registered: that window runs the
/// command as root, so it takes what the password field takes (`answer`).
/// `target` and `body` are those of the Run, which the signature covers.
#[allow(unused_variables, clippy::too_many_arguments)]
pub(super) fn prepare(app: &Arc<App>, fleet: &Arc<Fleet>, ctx: &Ctx, headers: &HeaderMap, target: &str, body: &[u8], about: About, cwd: &str, command: &str, key: &str) -> Result<Option<Prepared>, (u16, Value)> {
    // Only a click of the person's: a request carrying an agent's credential gets nothing.
    let person = Person::new(app, ctx);
    if key.len() < KEY_MIN || !person.by_interface(headers) {
        return Ok(None);
    }
    let mut prepared = Prepared {
        key: key.to_string(),
        about,
        #[cfg(target_os = "linux")]
        channel: None,
        #[cfg(unix)]
        mac: None,
        command: None,
        stdin: None,
        env: Vec::new(),
    };
    #[cfg(unix)]
    if let Some(socket) = mac_service_socket() {
        if !wants_admin(command) {
            return Ok(None);
        }
        // Away from the computer, with a passkey to sign with: no window, the
        // phone signs the command after the Run.
        let asks_passkey = headers.get(CONFIRM_HEADER).is_some_and(|v| v == "passkey") && !from_this_computer(ctx);
        let passkeys = if asks_passkey { passkeys_for(app, ctx, headers) } else { Vec::new() };
        let phone = (!passkeys.is_empty()).then(|| Phone { cwd: cwd.to_string(), command: command.to_string(), passkeys });
        // The Run of a phone is signed too: the tunnel's door also listens on
        // this computer, where any program can pass for a paired device and
        // would keep the service waiting. Only a real signature will do: neither
        // a missing key nor the protection switched off stands in.
        let allowed = match phone {
            Some(_) => tokio::task::block_in_place(|| person.signed("POST", target, headers, body)),
            None => person.for_own_setting("POST", target, headers, body),
        };
        if !allowed {
            return Err((403, Person::only_body("Running a command as administrator")));
        }
        let mut bytes = [0u8; 12];
        if getrandom::fill(&mut bytes).is_err() {
            return Ok(None);
        }
        let name: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        let way = if phone.is_some() { mac_service::Way::Phone } else { mac_service::Way::Window };
        let Some((runs, input, call)) = mac_service::call(&socket, dirs::topics_home().join(format!("admin-{name}.exit")), way, cwd, command) else { return Ok(None) };
        prepared.command = Some(runs);
        prepared.stdin = Some(Arc::new(input));
        prepared.mac = Some((call, phone));
        return Ok(Some(prepared));
    }
    #[cfg(target_os = "linux")]
    {
        let run = Arc::new(OnceLock::new());
        let events = RunEvents { app: Arc::downgrade(app), fleet: Arc::downgrade(fleet), about: prepared.about.clone(), run: run.clone() };
        let Some(channel) = AskpassTrust::find().and_then(|trust| PasswordChannel::open(trust, Box::new(events))) else { return Ok(None) };
        prepared.env = channel.env(std::env::var_os("DISPLAY").is_some());
        prepared.channel = Some((channel, run));
        Ok(Some(prepared))
    }
    #[cfg(not(target_os = "linux"))]
    Ok(None)
}

impl Prepared {
    /// The run is started and recorded: from here its question can appear.
    pub fn started(self, app: &Arc<App>, fleet: &Arc<Fleet>, run_id: &str, leader: u32) {
        #[cfg(not(unix))]
        let _ = (app, fleet, run_id, leader);
        #[cfg(unix)]
        {
            #[cfg(target_os = "linux")]
            let way = match (self.channel, self.mac) {
                (Some((channel, run)), _) => {
                    let _ = run.set(run_id.to_string());
                    channel.lead(leader);
                    Way::Password(channel)
                }
                (None, Some((call, phone))) => Way::Mac(ask_mac(app, self.about.clone(), run_id.to_string(), call), phone),
                (None, None) => return,
            };
            #[cfg(all(unix, not(target_os = "linux")))]
            let way = match self.mac {
                Some((call, phone)) => Way::Mac(ask_mac(app, self.about.clone(), run_id.to_string(), call), phone),
                None => return,
            };
            guard(&fleet.host.asks.runs).insert(run_id.to_string(), Ask { session: self.about.session, key: self.key, way });
            // A command already over closed its row before there was anything to close.
            if fleet.commands.row(run_id).is_none_or(|row| row.status != Status::Running) {
                close(&fleet.host.asks, run_id);
            }
        }
    }

    pub fn abandon(self) {
        #[cfg(target_os = "linux")]
        if let Some((channel, _)) = self.channel {
            channel.close();
        }
    }
}

/// Asks the Mac service, and says to the chat while the question waits.
#[cfg(unix)]
fn ask_mac(app: &Arc<App>, about: About, run: String, call: mac_service::Call) -> mac_service::Open {
    hold(app, about.topic.as_deref(), &run, Some((&run, "sudo")));
    let app = Arc::downgrade(app);
    // The nonce for the phone: its window reads the runs again and finds it.
    let (offered, message, offered_run) = (app.clone(), about.clone(), run.clone());
    let offered = move || {
        if let Some(app) = offered.upgrade() {
            publish(&app, &message.session, &message.message, &offered_run);
        }
    };
    call.open(offered, move |approved| {
        let Some(app) = app.upgrade() else { return };
        hold(&app, about.topic.as_deref(), &run, None);
        if approved {
            publish(&app, &about.session, &about.message, &run);
        }
    })
}

/// The run is over. When the person refused the rights it asked for, the exit
/// code to record: the Mac service's, none for a password never given. Two
/// paths may settle the same run, and both get the same answer: the first one
/// drops the question, so the refusal is remembered.
pub(super) fn finished(asks: &Asks, run: &str, exit_code: Option<i64>) -> Option<Option<i64>> {
    let mut refused = guard(&asks.refused);
    if let Some(recorded) = refused.get(run) {
        return Some(*recorded);
    }
    #[cfg(unix)]
    let refused_on_mac = exit_code == Some(mac_service::REFUSED_EXIT) && matches!(guard(&asks.runs).get(run), Some(Ask { way: Way::Mac(call, _), .. }) if !call.approved());
    #[cfg(not(unix))]
    let refused_on_mac = false;
    close(asks, run);
    let no_password = guard(&asks.cancelled).remove(run);
    let recorded = match (no_password, refused_on_mac) {
        (true, _) => None,
        (false, true) => exit_code,
        (false, false) => return None,
    };
    refused.insert(run.to_string(), recorded);
    Some(recorded)
}

fn close(asks: &Asks, run: &str) {
    let Some(ask) = guard(&asks.runs).remove(run) else { return };
    match ask.way {
        #[cfg(target_os = "linux")]
        Way::Password(channel) => channel.close(),
        #[cfg(unix)]
        Way::Mac(call, _) => call.close(),
        #[cfg(not(unix))]
        Way::Never(never) => match never {},
    }
}

/// The person refused (or never gave) the password: the run ends, saying so.
fn cancel(fleet: &Arc<Fleet>, run: &str) {
    guard(&fleet.host.asks.cancelled).insert(run.to_string());
    // The channel stays until the run is over: closing it first would let `sudo`
    // fail and the next command of the line start before the stop arrives.
    if !fleet.commands.kill_script(run) {
        close(&fleet.host.asks, run);
    }
}

/// What a listed run shows of its question: everything to the window that
/// pressed Run, to any other only that it waits.
pub(super) fn decorate(fleet: &Fleet, headers: &HeaderMap, run_id: &str, run: &mut Value) {
    let asks = guard(&fleet.host.asks.runs);
    let Some(ask) = asks.get(run_id) else { return };
    let keys = headers.get(KEY_HEADER).and_then(|v| v.to_str().ok()).unwrap_or_default();
    let mine = keys.split(',').any(|k| same_key(k.trim(), &ask.key));
    match &ask.way {
        #[cfg(target_os = "linux")]
        Way::Password(channel) => match channel.prompt() {
            Some(prompt) if mine => run["password"] = json!(prompt),
            Some(_) => run["waitingPassword"] = json!(true),
            None => {}
        },
        #[cfg(unix)]
        Way::Mac(call, None) if !call.approved() => run["waitingMac"] = json!(true),
        #[cfg(unix)]
        Way::Mac(call, Some(phone)) if !call.approved() => match call.offer().filter(|_| mine) {
            Some((nonce, left)) => {
                let ids: Vec<&str> = phone.passkeys.iter().map(|k| k.credential_id.as_str()).collect();
                run["confirm"] = json!({ "nonce": nonce, "command": phone.command, "cwd": phone.cwd, "credentialIds": ids, "expiresInMs": left.as_millis() as u64 });
            }
            None => run["waitingPhone"] = json!(true),
        },
        #[cfg(unix)]
        Way::Mac(..) => {}
        #[cfg(not(unix))]
        Way::Never(never) => match *never {},
    }
}

fn refusal(status: u16, code: &str, error: &str) -> (u16, Value) {
    (status, json!({ "error": error, "code": code }))
}

/// Is the request from the server's own computer? A forwarded one is not: a
/// proxy on this machine would otherwise lend its loopback address to anybody.
fn from_server_computer(ctx: &Ctx, headers: &HeaderMap) -> bool {
    !ctx.caller.via_tunnel && ctx.caller.is_loopback() && !headers.contains_key("x-forwarded-for") && !headers.contains_key("forwarded")
}

/// Is the other end of this connection a program of this computer? By the
/// connection alone: a header says what its sender likes, and a process can dial
/// this computer's own network address. A tunnel's listener never counts.
fn from_this_computer(ctx: &Ctx) -> bool {
    let address = ctx.caller.address.to_canonical();
    // Only an address of this computer can be bound.
    !ctx.caller.via_tunnel && (ctx.caller.is_loopback() || std::net::UdpSocket::bind((address, 0)).is_ok())
}

/// From elsewhere the password travels only encrypted; a page served over http
/// says so in its `Origin`.
fn is_encrypted(headers: &HeaderMap) -> bool {
    let text = |name: &str| headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or_default();
    !text("origin").starts_with("http://") && (text("origin").starts_with("https://") || text("x-forwarded-proto") == "https")
}

/// `POST …/command-runs/:runId/password`: the owner only, from the window that
/// pressed Run; from another device than the server's computer, encrypted. With
/// a key of the person's registered it takes their signature, with none the
/// click is enough (`isPersonForOwnSetting`). The password is in this body and
/// nowhere else, and no message here quotes the body.
#[allow(clippy::too_many_arguments)]
pub(super) fn answer(app: &Arc<App>, fleet: &Arc<Fleet>, ctx: &Ctx, headers: &HeaderMap, target: &str, body: &[u8], session: &str, run: &str) -> (u16, Value) {
    let person = Person::new(app, ctx);
    if !person.by_interface(headers) {
        return (403, Person::only_body("The administrator password"));
    }
    if !from_server_computer(ctx, headers) && !is_encrypted(headers) {
        return refusal(403, "insecure_connection", "The password travels only over an encrypted connection");
    }
    if !person.for_own_setting("POST", target, headers, body) {
        return (403, Person::only_body("The administrator password"));
    }
    let asked: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    let prompt = asked["promptId"].as_str().unwrap_or_default();
    let password = asked["password"].as_str().unwrap_or_default();
    let stop = asked["cancel"] == true;
    if prompt.is_empty() || (!stop && (password.is_empty() || password.len() > PASSWORD_MAX || password.contains(['\n', '\r', '\0']))) {
        return refusal(400, "bad_request", "promptId and a one-line password (or cancel) are required");
    }
    let gone = || refusal(409, "prompt_gone", "This command is no longer asking for a password");
    let key = headers.get(KEY_HEADER).and_then(|v| v.to_str().ok()).unwrap_or_default();
    #[cfg(target_os = "linux")]
    {
        let channel = match guard(&fleet.host.asks.runs).get(run) {
            Some(Ask { session: owner, key: expected, way: Way::Password(channel) }) if owner == session && same_key(key, expected) => channel.clone(),
            _ => return gone(),
        };
        if stop {
            if !channel.is_open(prompt) {
                return gone();
            }
            cancel(fleet, run);
        } else if !channel.answer(prompt, password.as_bytes()) {
            return gone();
        }
        (200, json!({ "ok": true }))
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (fleet, session, run, key);
        gone()
    }
}

/// `POST …/command-runs/:runId/confirm`: the signature of the phone over the
/// command it showed, or its no. The window that pressed Run only, and never an
/// agent. Every refusal is a 403 and starts nothing.
#[allow(clippy::too_many_arguments)]
pub(super) fn confirm(app: &Arc<App>, fleet: &Arc<Fleet>, ctx: &Ctx, headers: &HeaderMap, body: &[u8], session: &str, run: &str) -> (u16, Value) {
    if !Person::new(app, ctx).by_interface(headers) {
        return (403, Person::only_body("Confirming a command as administrator"));
    }
    let not_waiting = || refusal(403, "not_waiting", "This command is not waiting for a confirmation");
    #[cfg(unix)]
    {
        let asked: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
        let field = |name: &str| asked[name].as_str().unwrap_or_default();
        let key = headers.get(KEY_HEADER).and_then(|v| v.to_str().ok()).unwrap_or_default();
        let asks = guard(&fleet.host.asks.runs);
        let Some(Ask { way: Way::Mac(call, Some(phone)), .. }) = asks.get(run).filter(|a| a.session == session && same_key(key, &a.key)) else { return not_waiting() };
        if asked["cancel"] == true {
            call.refuse();
            return (200, json!({ "ok": true }));
        }
        let assertion = Assertion { credential_id: field("credentialId"), authenticator_data: field("authenticatorData"), client_data: field("clientDataJSON"), signature: field("signature") };
        let texts = [assertion.credential_id, assertion.authenticator_data, assertion.client_data, assertion.signature];
        let nonce = field("nonce");
        match call.confirm(nonce, &texts, || assertion_is_signed(&phone.passkeys, &assertion, &admin_challenge(nonce, phone))) {
            Ok(true) => (200, json!({ "ok": true })),
            Ok(false) => refusal(403, "signature_refused", "The signature does not confirm this command"),
            Err(mac_service::Stale::Used) => refusal(403, "signature_used", "This confirmation was already given"),
            Err(mac_service::Stale::Expired) => refusal(403, "signature_expired", "The confirmation arrived too late"),
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (fleet, body, session, run);
        not_waiting()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_program_of_this_computer_is_no_phone_whatever_address_it_dials() {
        let from = |address: std::net::IpAddr, via_tunnel: bool| {
            let mut ctx = crate::wire::nodes::test_app("from-this-computer").ctx.clone();
            ctx.caller = topics_server_core::Caller::new(None, address, via_tunnel);
            from_this_computer(&ctx)
        };
        assert!(from([127, 0, 0, 1].into(), false));
        assert!(!from([203, 0, 113, 9].into(), false), "another computer");
        assert!(!from([127, 0, 0, 1].into(), true), "the tunnel's door");
        // Its own address on the network: nothing is sent to learn it.
        let probe = std::net::UdpSocket::bind("0.0.0.0:0").unwrap();
        if probe.connect("192.0.2.1:9").is_ok() {
            let own = probe.local_addr().unwrap().ip();
            assert!(own.is_loopback() || from(own, false), "{own}");
        }
    }

    /// Two paths settle a run that ended: the watcher of the process and the
    /// list the chat reads right after the person's no.
    #[cfg(unix)]
    #[test]
    fn a_refused_run_is_recorded_as_refused_by_whoever_settles_it() {
        let asks = Asks::default();
        guard(&asks.cancelled).insert("password".to_string());
        let (_, _input, call) = mac_service::call(std::path::Path::new("/nonexistent"), std::env::temp_dir().join(format!("adm-settle-{}", std::process::id())), mac_service::Way::Window, "/", "sudo id").unwrap();
        let way = Way::Mac(call.open(|| {}, |_| {}), None);
        guard(&asks.runs).insert("mac".to_string(), Ask { session: "s".into(), key: "k".into(), way });
        for settled in ["first", "second"] {
            assert_eq!(finished(&asks, "password", Some(1)), Some(None), "{settled}");
            assert_eq!(finished(&asks, "mac", Some(mac_service::REFUSED_EXIT)), Some(Some(mac_service::REFUSED_EXIT)), "{settled}");
            assert_eq!(finished(&asks, "plain", Some(0)), None, "{settled}");
        }
    }

    #[test]
    fn a_command_wants_admin_only_when_it_names_sudo() {
        for yes in ["sudo ls", "cd /x && sudo -k id", "echo a;sudo reboot", "/usr/bin/sudo id"] {
            assert!(wants_admin(yes), "{yes}");
        }
        for no in ["ls", "visudo", "echo sudoku", "pseudo-sudo_x"] {
            assert!(!wants_admin(no), "{no}");
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
mod frame_tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread")]
    async fn a_run_whose_password_question_moved_is_told_to_the_windows() {
        let (app, heard) = crate::wire::nodes::heard_app("sudo-frame").await;
        let events = RunEvents {
            app: Arc::downgrade(&app),
            fleet: Weak::new(),
            about: About { session: "topic:t".into(), message: "m".into(), topic: None },
            run: Arc::new(OnceLock::from("r".to_string())),
        };
        events.changed(None);
        assert_eq!(heard.first("command-run:updated").await["runId"], "r");
    }
}
