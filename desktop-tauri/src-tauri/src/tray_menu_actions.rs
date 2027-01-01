//! What a click on a tray row does: the menu id read back into an `Action`, and the
//! calls that carry it out (hub requests, closing processes). Split from tray_menu.rs,
//! which keeps building the menu.

use crate::tray_menu::{item, leftover_pids, unit_pids, Node};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    Http { method: &'static str, path: String, body: Option<Value> },
    /// `unit`: the census id to re-read before closing; `None` = the leftovers group.
    /// `force`: SIGKILL instead of SIGTERM, behind its own confirmation.
    ClosePids { name: String, unit: Option<String>, pids: Vec<u32>, force: bool },
    OpenUrl(String),
    TogglePref(String),
    Open(String),
    /// The Processes view of the client: it lists this computer and every remote machine together.
    OpenProcesses,
    /// A command of a machine (Hetzner: «Spegni tutti»): the dialog says `confirm`, a yes sends the request.
    ConfirmedHttp { label: String, machine: String, confirm: String, method: &'static str, path: String },
    /// Hand the primary over to `machine` by hand: the dialog asks «Passa a <name>?», a yes sends the command to this computer's daemon.
    PrimarySwitch { machine: String, name: String, confirm: String },
    /// Take the primary over when it is silent (the claim command of track T9).
    PrimaryClaim,
    /// A request to the account proxy (switchboard, :3335), not the hub: the reserve API keys live there.
    Switchboard { method: &'static str, path: String, body: Option<Value> },
    /// Archive a Claude account: the dialog asks `confirm` about `who` (the email), a yes sends `name` to the hub.
    ArchiveAccount { name: String, who: String, confirm: String },
}

/// Where the account proxy listens, overridable like the hub's address.
pub const SWITCHBOARD_URL_ENV: &str = "TOPICS_SWITCHBOARD_URL";
const DEFAULT_SWITCHBOARD: &str = "http://127.0.0.1:3335";

pub fn switchboard_base() -> String {
    std::env::var(SWITCHBOARD_URL_ENV).unwrap_or_else(|_| DEFAULT_SWITCHBOARD.to_string())
}

/// The menu id that switches a reserve key on (`disabled` false) or off.
pub(crate) fn key_toggle_id(name: &str, disabled: bool) -> String {
    format!("key-toggle:{name}:{}", u8::from(disabled))
}

/// The menu id that gives a reserve key a new priority (it moves one place in the proxy's order).
pub(crate) fn key_priority_id(name: &str, priority: i64) -> String {
    format!("key-priority:{name}:{priority}")
}

/// The menu id that archives an account: its hub name, then the email the dialog shows.
pub(crate) fn account_archive_id(name: &str, who: &str) -> String {
    format!("account-archive:{name}{ACTION_SEP}{who}")
}

/// The menu id that restores an archived account. The id is kept as JSON so a numeric id goes back as a number.
pub(crate) fn account_restore_id(id: &Value) -> String {
    format!("account-restore:{id}")
}

/// The one line of a hot computer (`signal` of `GET /api/machine/heat`), which opens the processes. Calm: nothing.
pub fn heat_nodes(body: Option<&str>) -> Vec<Node> {
    let signal = body.and_then(|b| serde_json::from_str::<Value>(b).ok()).and_then(|v| v["signal"].as_str().map(str::to_string));
    match signal {
        Some(signal) => vec![item("heat-open", signal), Node::Sep],
        None => Vec::new(),
    }
}

/// Separates the fields of a machine command packed in a menu id (the sentence of the dialog may hold any other sign).
const ACTION_SEP: char = '\u{1f}';

/// The menu id of a machine command: `machine-act:<method>␟<path>␟<label>␟<machine>␟<confirm>`.
pub(crate) fn machine_action_id(machine: &str, method: &str, path: &str, label: &str, confirm: &str) -> String {
    format!("machine-act:{method}{ACTION_SEP}{path}{ACTION_SEP}{label}{ACTION_SEP}{machine}{ACTION_SEP}{confirm}")
}

/// A menu id to the thing it does. `None` = not a hub id.
pub fn action_for(id: &str, procs: &Option<String>) -> Option<Action> {
    let http = |method, path: &str, body| Some(Action::Http { method, path: path.into(), body });
    if let Some(p) = id.strip_prefix("brake-unlock-off:") {
        return http("DELETE", &format!("/api/override?provider={p}"), None);
    }
    if let Some(p) = id.strip_prefix("brake-unlock:") {
        return http("POST", "/api/override", Some(json!({"provider": p, "hours": 2, "by": "tray"})));
    }
    match id {
        "heat-open" => return Some(Action::OpenProcesses),
        "brake-hold" => return http("POST", "/api/hold", Some(json!({"hours": 1, "by": "tray"}))),
        "brake-hold-off" => return http("DELETE", "/api/hold", None),
        "proc-close-leftovers" => {
            return Some(Action::ClosePids { name: "i resti senza padrone".into(), unit: None, pids: leftover_pids(procs), force: false });
        }
        _ => {}
    }
    if let Some(rest) = id.strip_prefix("proj-budget:") {
        let (name, b) = rest.rsplit_once(':')?;
        let b: i64 = b.parse().ok()?;
        let val = if b == 0 { Value::Null } else { json!(b) };
        return http("POST", "/api/project-settings", Some(json!({"name": name, "budgetPct": val})));
    }
    if let Some(rest) = id.strip_prefix("proj-priority:") {
        let (name, p) = rest.rsplit_once(':')?;
        return http("POST", "/api/project-settings", Some(json!({"name": name, "priority": p})));
    }
    if let Some(u) = id.strip_prefix("proc-close:") {
        let (name, pids) = unit_pids(procs, u)?;
        return Some(Action::ClosePids { name, unit: Some(u.to_string()), pids, force: false });
    }
    if let Some(u) = id.strip_prefix("proc-force:") {
        let (name, pids) = unit_pids(procs, u)?;
        return Some(Action::ClosePids { name, unit: Some(u.to_string()), pids, force: true });
    }
    if let Some(name) = id.strip_prefix("proj-open:") {
        return Some(Action::Open(format!("project:{name}")));
    }
    if let Some(url) = id.strip_prefix("session-open:") {
        // Only addresses of the places a session lives in; nothing else is handed to the system.
        let ok = ["claude://", "https://", "http://127.0.0.1", "http://localhost"].iter().any(|p| url.starts_with(p));
        return ok.then(|| Action::OpenUrl(url.to_string()));
    }
    if id.starts_with("machine-open:") {
        // The Processes view lists every machine together: there is no per-machine page to pick.
        return Some(Action::OpenProcesses);
    }
    if let Some(rest) = id.strip_prefix("machine-act:") {
        let mut f = rest.split(ACTION_SEP);
        let (method, path, label, machine, confirm) = (f.next()?, f.next()?, f.next()?, f.next()?, f.next()?);
        // Only the service's own commands, only the verbs it uses.
        let method = ["POST", "DELETE", "PUT"].into_iter().find(|m| *m == method)?;
        // The service may give no sentence: the dialog still asks, with the command's own name.
        let confirm = if confirm.trim().is_empty() { format!("{label}?") } else { confirm.to_string() };
        return path.starts_with("/api/").then(|| Action::ConfirmedHttp { label: label.into(), machine: machine.into(), confirm, method, path: path.into() });
    }
    if let Some(rest) = id.strip_prefix(crate::tray_menu_primary::SWITCH_PREFIX) {
        let (machine, name) = crate::tray_menu_primary::parse_switch_id(rest)?;
        let confirm = format!("Passa a {name}? Le card in corso finiscono o vengono rimesse in coda, poi il lavoro riparte lì.");
        return Some(Action::PrimarySwitch { machine, name, confirm });
    }
    if id == crate::tray_menu_primary::CLAIM_ID {
        return Some(Action::PrimaryClaim);
    }
    if let Some(rest) = id.strip_prefix("key-toggle:") {
        let (name, d) = rest.rsplit_once(':')?;
        let disabled = match d { "1" => true, "0" => false, _ => return None };
        return (!name.is_empty()).then(|| Action::Switchboard { method: "PATCH", path: "/api/api-profiles".into(), body: Some(json!({"name": name, "disabled": disabled})) });
    }
    if let Some(rest) = id.strip_prefix("key-priority:") {
        let (name, p) = rest.rsplit_once(':')?;
        let priority: i64 = p.parse().ok()?;
        return (!name.is_empty()).then(|| Action::Switchboard { method: "PATCH", path: "/api/api-profiles".into(), body: Some(json!({"name": name, "priority": priority})) });
    }
    if let Some(rest) = id.strip_prefix("account-archive:") {
        let (name, who) = rest.split_once(ACTION_SEP)?;
        if name.is_empty() {
            return None;
        }
        let who = if who.trim().is_empty() { name } else { who };
        let confirm = format!("Archiviare {who}? Non verrà più usato finché non lo ripristini da «Archiviati».");
        return Some(Action::ArchiveAccount { name: name.into(), who: who.into(), confirm });
    }
    if let Some(raw) = id.strip_prefix("account-restore:") {
        let id: Value = serde_json::from_str(raw).ok().filter(|v: &Value| v.is_string() || v.is_number())?;
        return http("POST", "/api/accounts/restore", Some(json!({"id": id})));
    }
    if id == "dashboard-open" {
        return Some(Action::OpenUrl(crate::tray_quota::hub_base()));
    }
    if let Some(k) = id.strip_prefix("pref:") {
        return Some(Action::TogglePref(k.into()));
    }
    id.strip_prefix("open:").map(|w| Action::Open(w.into()))
}

/// Archives the account `name` on the hub; false on any refusal (409 for the account in use) or no answer.
pub fn archive_account(base: &str, name: &str) -> bool {
    http_send(base, "POST", "/api/accounts/archive", Some(&json!({ "name": name })))
}

/// Sends one request to the service; true on a 2xx answer.
pub fn http_send(base: &str, method: &str, path: &str, body: Option<&Value>) -> bool {
    http_send_with(base, method, path, body, None, Duration::from_secs(10))
}

/// `daemon-state.json`: where this computer's daemon listens and the token its control endpoints want.
/// The base always reads `http://`: the scheme is decided at send time (`daemon_request` tries
/// TLS first, since the real daemon serves it, then falls back to plain for an older or test one).
pub(crate) fn daemon_target(state: &str) -> Option<(String, String)> {
    let v: Value = serde_json::from_str(state).ok()?;
    let port = v.get("port")?.as_u64().filter(|p| *p > 0 && *p <= 65_535)?;
    let token = v.get("token")?.as_str().filter(|t| t.len() == 64)?;
    Some((format!("http://127.0.0.1:{port}"), token.to_string()))
}

/// One call to THIS computer's own daemon: reads `daemon-state.json` by the daemon's own rule
/// (`daemon_record::daemon_state_path`, which honours `TOPICS_HOME`), then sends `method path`
/// with the recorded token as a bearer. TLS first — the daemon on :3333 terminates TLS
/// (`sidecar_boot.rs`) — then plain HTTP, the same order `scripts/primary.ts` uses.
fn daemon_request(method: &str, path: &str, body: Option<&Value>, patience: Duration) -> Option<String> {
    let state_path = crate::daemon_record::daemon_state_path()?;
    let state = std::fs::read_to_string(state_path).ok()?;
    let (base, token) = daemon_target(&state)?;
    let hostport = base.strip_prefix("http://")?;
    request(hostport, true, method, path, body, Some(&token), patience)
        .or_else(|| request(hostport, false, method, path, body, Some(&token), patience))
}

/// A control call to this computer's own daemon (`/__daemon/*`): authenticated with its token, patient because a
/// handover waits for the cards in flight. `headers` are extra header lines, each ending in CRLF. The status and
/// the answer come back whatever they are: a refusal says why.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn daemon_exchange(path: &str, body: &Value, headers: &str) -> Option<(u16, Value)> {
    let state = std::fs::read_to_string(crate::daemon_record::daemon_state_path()?).ok()?;
    let (base, token) = daemon_target(&state)?;
    let hostport = base.strip_prefix("http://")?;
    let patience = Duration::from_secs(600);
    let (status, text) = exchange(hostport, true, "POST", path, Some(body), Some(&token), headers, patience)
        .or_else(|| exchange(hostport, false, "POST", path, Some(body), Some(&token), headers, patience))?;
    Some((status, serde_json::from_str(&text).unwrap_or(Value::Null)))
}

/// A read of this computer's own daemon (`GET /api/*`), with the same client and fallback as
/// `daemon_call`. Used for the «Nodo principale» submenu: the hub on :3360 proxies an older shape
/// of `/api/machines` that carries neither `primary` nor `localMachineId` (hub-service lives in a
/// different, private repo and has not been taught the new fields), so that row is drawn from the
/// daemon's own answer instead.
pub fn daemon_get(path: &str) -> Option<String> {
    daemon_request("GET", path, None, Duration::from_secs(10))
}

pub(crate) fn http_send_with(base: &str, method: &str, path: &str, body: Option<&Value>, bearer: Option<&str>, patience: Duration) -> bool {
    let (tls, rest) = if let Some(r) = base.strip_prefix("https://") {
        (true, r)
    } else if let Some(r) = base.strip_prefix("http://") {
        (false, r)
    } else {
        return false;
    };
    let hostport = rest.split('/').next().unwrap_or("");
    request(hostport, tls, method, path, body, bearer, patience).is_some()
}

/// One request to `host:port`: writes the head and body together, reads the whole answer, and
/// returns the body text when the status line is 2xx. `tls` dials with a connector that accepts
/// any certificate — loopback is the trust boundary here, not a public identity, same as the
/// proxy in `sidecar_boot.rs` and `scripts/primary.ts`'s `rejectUnauthorized: false`.
fn request(hostport: &str, tls: bool, method: &str, path: &str, body: Option<&Value>, bearer: Option<&str>, patience: Duration) -> Option<String> {
    let (status, text) = exchange(hostport, tls, method, path, body, bearer, "", patience)?;
    (200..300).contains(&status).then_some(text)
}

/// One request and its whole answer: status and body.
#[allow(clippy::too_many_arguments)]
fn exchange(hostport: &str, tls: bool, method: &str, path: &str, body: Option<&Value>, bearer: Option<&str>, headers: &str, patience: Duration) -> Option<(u16, String)> {
    let addr = hostport.to_socket_addrs().ok()?.next()?;
    let host = hostport.split(':').next().unwrap_or("127.0.0.1").to_string();
    let tcp = TcpStream::connect_timeout(&addr, Duration::from_secs(2)).ok()?;
    let _ = tcp.set_read_timeout(Some(patience));
    let auth = bearer.map(|t| format!("authorization: Bearer {t}\r\n")).unwrap_or_default();
    let payload = body.map(Value::to_string).unwrap_or_default();
    // One write: head and body leave together.
    let req = format!(
        "{method} {path} HTTP/1.0\r\nHost: {hostport}\r\ncontent-type: application/json\r\n{auth}{headers}content-length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    let mut buf = Vec::new();
    if tls {
        let connector = native_tls::TlsConnector::builder().danger_accept_invalid_certs(true).danger_accept_invalid_hostnames(true).build().ok()?;
        let mut stream = connector.connect(&host, tcp).ok()?;
        stream.write_all(req.as_bytes()).ok()?;
        let _ = stream.read_to_end(&mut buf);
    } else {
        let mut stream = tcp;
        stream.write_all(req.as_bytes()).ok()?;
        let _ = stream.read_to_end(&mut buf);
    }
    let text = String::from_utf8_lossy(&buf).into_owned();
    let cut = text.find("\r\n\r\n")?;
    let status = text.split_whitespace().nth(1)?.parse().ok()?;
    Some((status, text[cut + 4..].to_string()))
}

/// The pids that may still be closed once the person said yes: the ones the menu showed AND
/// that a census read just now still lists for the same unit (a pid that left or was reused
/// by another process is not in it).
pub fn still_closable(fresh: &Option<String>, unit: Option<&str>, shown: &[u32]) -> Vec<u32> {
    let now: Vec<u32> = match unit {
        Some(u) => unit_pids(fresh, u).map(|(_, p)| p).unwrap_or_default(),
        None => leftover_pids(fresh),
    };
    shown.iter().copied().filter(|p| now.contains(p)).collect()
}

/// A census older than this is not a basis for signalling anything.
pub const CENSUS_MAX_AGE_MS: i64 = 90_000;

/// The census carries the time it was taken (`at`, ms); one without it, or too old, is refused.
pub fn census_is_fresh(body: &str, now_ms: i64) -> bool {
    serde_json::from_str::<Value>(body).ok().and_then(|v| v.get("at").and_then(Value::as_i64)).map_or(false, |at| now_ms - at <= CENSUS_MAX_AGE_MS)
}

/// The close, after the dialog: nothing without a yes; with it, a fresh census decides the pids.
pub fn close_confirmed(
    confirmed: bool,
    now_ms: i64,
    fresh_census: impl FnOnce() -> Option<String>,
    unit: Option<&str>,
    shown: &[u32],
    kill: impl FnOnce(&[u32]) -> usize,
) -> usize {
    if !confirmed {
        return 0;
    }
    let census = fresh_census().filter(|c| census_is_fresh(c, now_ms));
    let pids = still_closable(&census, unit, shown);
    if pids.is_empty() { 0 } else { kill(&pids) }
}

/// SIGTERM so the process gets to save, or SIGKILL when the person chose the forced close.
/// Only pids the census listed as closable.
pub fn terminate(pids: &[u32], force: bool) -> usize {
    let signal = if force { "-KILL" } else { "-TERM" };
    pids.iter()
        .filter(|p| **p > 1)
        .filter(|p| std::process::Command::new("kill").args([signal, &p.to_string()]).status().map_or(false, |s| s.success()))
        .count()
}
