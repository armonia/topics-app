//! The administrator rights of a run a person started (CHAT-RUN-06): on Linux
//! the password `sudo` asks for, in the run's own block; on a Mac the
//! confirmation of the installed service, which shows the command and asks
//! Touch ID. The server never learns a Mac password, and keeps no password.
//!
//! Both are offered only for a command the reply itself holds, to the window
//! that pressed Run: it sent a key of its own with the Run, and only the
//! request carrying that key sees the question and may answer it.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use axum::http::HeaderMap;
use serde_json::{json, Value};
use topics_server_attention::api::{topic_subject, AttentionStore};
use topics_server_core::{dirs, Ctx};
use topics_server_fleet::api::commands::*;

use super::host::guard;
use super::Fleet;
use crate::wire::chat_around::person::Person;
use crate::App;

/// The key of the window that pressed Run, sent to read and answer its question.
pub(super) const KEY_HEADER: &str = "x-topics-run-key";
/// How the Mac service's client says nobody confirmed (`services/admin-mac`).
pub(super) const REFUSED_EXIT: i64 = 77;
const KEY_MIN: usize = 32;
const PASSWORD_MAX: usize = 1024;

struct Ask {
    session: String,
    key: String,
    way: Way,
}

enum Way {
    #[cfg(target_os = "linux")]
    Password(Arc<PasswordChannel>),
    /// The file the Mac client creates once the person confirmed.
    Mac(PathBuf),
}

/// The runs that ask, or may ask, for administrator rights. Memory only.
#[derive(Default)]
pub(super) struct Asks {
    runs: Mutex<HashMap<String, Ask>>,
    cancelled: Mutex<HashSet<String>>,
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
    mac: Option<PathBuf>,
    /// What runs instead of the command, on a Mac.
    pub command: Option<String>,
    pub env: Vec<(String, String)>,
}

/// The Mac service's client, installed by root. A debug build also takes the
/// stand-in of the tests.
fn mac_client() -> Option<PathBuf> {
    if cfg!(debug_assertions) {
        if let Some(fake) = std::env::var_os("TOPICS_ADMIN_BENCH") {
            return Some(PathBuf::from(fake));
        }
    }
    let path = Path::new("/usr/local/libexec/topics-admin");
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let sealed = std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.uid() == 0 && m.mode() & 0o022 == 0);
        (cfg!(target_os = "macos") && sealed).then(|| path.to_path_buf())
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        None
    }
}

fn quoted(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

/// Can this server offer administrator rights to a run at all?
pub(super) fn available() -> bool {
    mac_client().is_some() || AskpassTrust::find().is_some()
}

/// `None` when this run gets nothing: no key, no person, no installed helper.
#[allow(unused_variables)]
pub(super) fn prepare(app: &Arc<App>, fleet: &Arc<Fleet>, ctx: &Ctx, headers: &HeaderMap, about: About, command: &str, key: &str) -> Option<Prepared> {
    // Only a click of the person's: a request carrying an agent's credential gets nothing.
    if key.len() < KEY_MIN || !Person::new(app, ctx).by_interface(headers) {
        return None;
    }
    let mut prepared = Prepared {
        key: key.to_string(),
        about,
        #[cfg(target_os = "linux")]
        channel: None,
        mac: None,
        command: None,
        env: Vec::new(),
    };
    if let Some(client) = mac_client() {
        if !wants_admin(command) {
            return None;
        }
        let mut bytes = [0u8; 12];
        getrandom::fill(&mut bytes).ok()?;
        let name: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        let mark = dirs::topics_home().join(format!("admin-{name}.ok"));
        prepared.command = Some(format!("{} run --approved-mark {} -- {}", quoted(&client.to_string_lossy()), quoted(&mark.to_string_lossy()), quoted(command)));
        prepared.mac = Some(mark);
        return Some(prepared);
    }
    #[cfg(target_os = "linux")]
    {
        let run = Arc::new(OnceLock::new());
        let events = RunEvents { app: Arc::downgrade(app), fleet: Arc::downgrade(fleet), about: prepared.about.clone(), run: run.clone() };
        let channel = PasswordChannel::open(AskpassTrust::find()?, Box::new(events))?;
        prepared.env = channel.env(std::env::var_os("DISPLAY").is_some());
        prepared.channel = Some((channel, run));
        Some(prepared)
    }
    #[cfg(not(target_os = "linux"))]
    None
}

impl Prepared {
    /// The run is started and recorded: from here its question can appear.
    pub fn started(self, app: &Arc<App>, fleet: &Arc<Fleet>, run_id: &str, leader: u32) {
        #[cfg(target_os = "linux")]
        let way = match (self.channel, self.mac) {
            (Some((channel, run)), _) => {
                let _ = run.set(run_id.to_string());
                channel.lead(leader);
                Way::Password(channel)
            }
            (None, Some(mark)) => Way::Mac(mark),
            (None, None) => return,
        };
        #[cfg(not(target_os = "linux"))]
        let way = match self.mac {
            Some(mark) => Way::Mac(mark),
            None => return,
        };
        if let Way::Mac(mark) = &way {
            watch_mac(app, fleet, self.about.clone(), run_id.to_string(), mark.clone());
        }
        guard(&fleet.host.asks.runs).insert(run_id.to_string(), Ask { session: self.about.session, key: self.key, way });
        // A command already over closed its row before there was anything to close.
        if fleet.commands.row(run_id).is_none_or(|row| row.status != Status::Running) {
            close(&fleet.host.asks, run_id);
        }
    }

    pub fn abandon(self) {
        #[cfg(target_os = "linux")]
        if let Some((channel, _)) = self.channel {
            channel.close();
        }
    }
}

/// Says to the chat when the person has confirmed on the Mac.
fn watch_mac(app: &Arc<App>, fleet: &Arc<Fleet>, about: About, run: String, mark: PathBuf) {
    let (app, fleet) = (Arc::downgrade(app), Arc::downgrade(fleet));
    std::thread::spawn(move || {
        let Some(app_now) = app.upgrade() else { return };
        hold(&app_now, about.topic.as_deref(), &run, Some((&run, "sudo")));
        drop(app_now);
        loop {
            std::thread::sleep(Duration::from_millis(200));
            let (Some(app), Some(fleet)) = (app.upgrade(), fleet.upgrade()) else { return };
            let running = fleet.commands.row(&run).is_some_and(|row| row.status == Status::Running);
            if mark.exists() || !running {
                hold(&app, about.topic.as_deref(), &run, None);
                if running {
                    publish(&app, &about.session, &about.message, &run);
                }
                return;
            }
        }
    });
}

/// The run is over. When the person refused the rights it asked for, the exit
/// code to record: the Mac client's, none for a password never given.
pub(super) fn finished(asks: &Asks, run: &str, exit_code: Option<i64>) -> Option<Option<i64>> {
    let refused_on_mac = exit_code == Some(REFUSED_EXIT) && matches!(guard(&asks.runs).get(run), Some(Ask { way: Way::Mac(mark), .. }) if !mark.exists());
    close(asks, run);
    let no_password = guard(&asks.cancelled).remove(run);
    match (no_password, refused_on_mac) {
        (true, _) => Some(None),
        (false, true) => Some(Some(REFUSED_EXIT)),
        (false, false) => None,
    }
}

fn close(asks: &Asks, run: &str) {
    let Some(ask) = guard(&asks.runs).remove(run) else { return };
    match ask.way {
        #[cfg(target_os = "linux")]
        Way::Password(channel) => channel.close(),
        Way::Mac(mark) => {
            let _ = std::fs::remove_file(mark);
        }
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
        Way::Mac(mark) if !mark.exists() => run["waitingMac"] = json!(true),
        Way::Mac(_) => {}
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

/// From elsewhere the password travels only encrypted; a page served over http
/// says so in its `Origin`.
fn is_encrypted(headers: &HeaderMap) -> bool {
    let text = |name: &str| headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or_default();
    !text("origin").starts_with("http://") && (text("origin").starts_with("https://") || text("x-forwarded-proto") == "https")
}

/// `POST …/command-runs/:runId/password`: the owner only, from the window that
/// pressed Run; from another device than the server's computer, encrypted and
/// signed by the person. The password is in this body and nowhere else, and no
/// message here quotes the body.
#[allow(clippy::too_many_arguments)]
pub(super) fn answer(app: &Arc<App>, fleet: &Arc<Fleet>, ctx: &Ctx, headers: &HeaderMap, target: &str, body: &[u8], session: &str, run: &str) -> (u16, Value) {
    let person = Person::new(app, ctx);
    if !person.by_interface(headers) {
        return (403, Person::only_body("The administrator password"));
    }
    if !from_server_computer(ctx, headers) {
        if !is_encrypted(headers) {
            return refusal(403, "insecure_connection", "The password travels only over an encrypted connection");
        }
        if !person.verified("POST", target, headers, body) {
            return (403, Person::only_body("The administrator password"));
        }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_wants_admin_only_when_it_names_sudo() {
        for yes in ["sudo ls", "cd /x && sudo -k id", "echo a;sudo reboot", "/usr/bin/sudo id"] {
            assert!(wants_admin(yes), "{yes}");
        }
        for no in ["ls", "visudo", "echo sudoku", "pseudo-sudo_x"] {
            assert!(!wants_admin(no), "{no}");
        }
    }

    #[test]
    fn a_quoted_command_reaches_the_client_as_it_was() {
        let command = "sudo sh -c 'echo \"$HOME\"' # it's";
        let out = std::process::Command::new("sh").arg("-c").arg(format!("printf %s {}", quoted(command))).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout), command);
    }
}
