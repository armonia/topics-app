//! `server/lib/primary-watchdog.ts`: the watchdog of the primary (MACHINE-18).
//!
//! Inside the server: `WATCHDOG=1` to systemd from a task of the runtime, so a
//! server that stops turning is restarted (`deploy/primary/`). The rules of the
//! outside check (`checkPrimary`, `alertFor`) are here too; the timer unit still
//! runs `scripts/primary-watchdog.ts`.

use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

/// Window while the server is down or booting: builds and migrations take far
/// more than the running one.
pub const WIDE_WATCHDOG_MICROS: u64 = 900_000_000;

/// One datagram to the notify socket; `false` when it did not leave.
pub type Notify = Arc<dyn Fn(&str) -> bool + Send + Sync>;

/// `sd_notify`: a path, or an abstract name written `@name` as systemd does.
/// Linux only; `None` elsewhere or without a usable address.
#[cfg(target_os = "linux")]
pub fn systemd_notifier(socket_path: &str) -> Option<Notify> {
    use std::os::linux::net::SocketAddrExt;
    use std::os::unix::net::{SocketAddr, UnixDatagram};

    if socket_path.is_empty() {
        return None;
    }
    let address = match socket_path.strip_prefix('@') {
        Some(name) => SocketAddr::from_abstract_name(name),
        None => SocketAddr::from_pathname(socket_path),
    }
    .ok()?;
    Some(Arc::new(move |state: &str| UnixDatagram::unbound().and_then(|s| s.send_to_addr(state.as_bytes(), &address)).is_ok_and(|sent| sent == state.len())))
}

#[cfg(not(target_os = "linux"))]
pub fn systemd_notifier(_socket_path: &str) -> Option<Notify> {
    None
}

/// Silent outside a systemd unit with `WatchdogSec`.
#[derive(Default)]
pub struct ServiceWatchdog {
    notify: Option<(Notify, u64)>,
    pings: Option<tokio::task::JoinHandle<()>>,
}

impl ServiceWatchdog {
    /// Reads the watchdog variables and takes them out of the environment, so
    /// that the children started from here on do not speak for this server.
    pub fn from_env() -> Self {
        let socket = std::env::var("NOTIFY_SOCKET").ok();
        let micros = std::env::var("WATCHDOG_USEC").ok();
        for name in ["NOTIFY_SOCKET", "WATCHDOG_USEC", "WATCHDOG_PID"] {
            std::env::remove_var(name);
        }
        Self::new(socket.as_deref(), micros.as_deref(), systemd_notifier)
    }

    pub fn new(socket: Option<&str>, micros: Option<&str>, notifier: impl FnOnce(&str) -> Option<Notify>) -> Self {
        let micros = micros.and_then(|m| m.trim().parse::<u64>().ok()).filter(|m| *m > 0);
        let (Some(socket), Some(micros)) = (socket.filter(|s| !s.is_empty()), micros) else { return Self::default() };
        let Some(notify) = notifier(socket) else {
            eprintln!("[Watchdog] NOTIFY_SOCKET is set but cannot be written: systemd will restart this server");
            return Self::default();
        };
        Self { notify: Some((notify, micros)), pings: None }
    }

    /// The server is up: narrow the window to the unit's own and start the pings.
    /// Needs a running tokio runtime.
    pub fn arm(&mut self) {
        let Some((notify, micros)) = &self.notify else { return };
        if self.pings.is_some() {
            return;
        }
        notify(&format!("WATCHDOG_USEC={micros}"));
        notify("WATCHDOG=1");
        let every = Duration::from_millis((micros / 3000).max(1));
        let notify = notify.clone();
        self.pings = Some(tokio::spawn(async move {
            loop {
                tokio::time::sleep(every).await;
                notify("WATCHDOG=1");
            }
        }));
    }

    /// The server is leaving: stop the pings and widen the window for the next boot.
    pub fn disarm(&mut self) {
        if let Some(pings) = self.pings.take() {
            pings.abort();
        }
        if let Some((notify, _)) = &self.notify {
            notify(&format!("WATCHDOG_USEC={WIDE_WATCHDOG_MICROS}"));
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct WatchdogConfig {
    /// Real read of the server: `/__daemon/healthz?query=1`.
    pub url: String,
    /// `daemon-state.json`, for the token of `url`.
    pub state_file: String,
    /// Units that SHALL be active.
    pub units: Vec<String>,
    /// Command that reaches the primary's channel; the message is the last argument.
    pub alert: Vec<String>,
}

pub fn parse_watchdog_config(raw: &Value) -> Result<WatchdogConfig, &'static str> {
    let text = |key: &str| raw[key].as_str().filter(|s| !s.is_empty()).map(str::to_string);
    let list = |key: &str| raw[key].as_array().and_then(|a| a.iter().map(|v| v.as_str().filter(|s| !s.is_empty()).map(str::to_string)).collect::<Option<Vec<_>>>());
    Ok(WatchdogConfig {
        url: text("url").ok_or("watchdog config: `url` is missing")?,
        state_file: text("stateFile").ok_or("watchdog config: `stateFile` is missing")?,
        units: list("units").ok_or("watchdog config: `units` must be a list of unit names")?,
        alert: list("alert").filter(|a| !a.is_empty()).ok_or("watchdog config: `alert` must be a command")?,
    })
}

/// What is wrong right now, one line per problem; empty when all is well.
/// `query` is the status and body of the read, an error for a timeout or a
/// refused connection.
pub fn check_primary(units: &[String], query: Result<(u16, Value), String>, unit_active: impl Fn(&str) -> bool) -> Vec<String> {
    let mut problems = Vec::new();
    match query {
        Ok((status, body)) if status != 200 || body["db"] != "ok" => problems.push(format!("the server answered {status} without a database read")),
        Ok(_) => {}
        Err(error) => problems.push(format!("the server does not answer: {error}")),
    }
    problems.extend(units.iter().filter(|u| !unit_active(u)).map(|u| format!("unit {u} is not active")));
    problems
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct AlertMemory {
    /// The problems of the last alert, joined; empty when none is open.
    pub signature: String,
    pub sent_at: i64,
    /// Failed rounds in a row, up to now.
    pub failed_rounds: u32,
}

/// One failed round is what a restart for an update looks like.
pub const ALERT_AFTER_FAILED_ROUNDS: u32 = 2;
/// How often an unchanged problem is said again.
pub const ALERT_REPEAT_MS: i64 = 60 * 60_000;

/// The message to send this round, if any: a problem that lasted two rounds, a
/// different one while an alert is open, the same one after an hour, or the
/// recovery from an alert.
pub fn alert_for(problems: &[String], memory: Option<&AlertMemory>, now: i64) -> (Option<String>, AlertMemory) {
    let signature = problems.join("; ");
    if signature.is_empty() {
        let message = memory.filter(|m| !m.signature.is_empty()).map(|_| "Primary is healthy again".to_string());
        return (message, AlertMemory { signature, sent_at: now, failed_rounds: 0 });
    }
    let failed_rounds = memory.map_or(0, |m| m.failed_rounds) + 1;
    let open = memory.map_or("", |m| m.signature.as_str());
    let quiet = AlertMemory { signature: open.to_string(), sent_at: memory.map_or(now, |m| m.sent_at), failed_rounds };
    if (open.is_empty() && failed_rounds < ALERT_AFTER_FAILED_ROUNDS) || (open == signature && now - quiet.sent_at < ALERT_REPEAT_MS) {
        return (None, quiet);
    }
    (Some(format!("Primary: {signature}")), AlertMemory { signature, sent_at: now, failed_rounds })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Mutex;

    fn recorded() -> (Arc<Mutex<Vec<String>>>, Notify) {
        let said = Arc::new(Mutex::new(Vec::new()));
        let log = said.clone();
        (said, Arc::new(move |state: &str| {
            log.lock().unwrap().push(state.to_string());
            true
        }))
    }

    #[tokio::test]
    async fn armed_it_pings_and_disarmed_it_widens_the_window() {
        let (said, notify) = recorded();
        let mut watchdog = ServiceWatchdog::new(Some("/run/x"), Some("30000"), |_| Some(notify));
        watchdog.arm();
        watchdog.arm();
        tokio::time::sleep(Duration::from_millis(60)).await;
        watchdog.disarm();
        let said = said.lock().unwrap().clone();
        assert_eq!(said[..2], ["WATCHDOG_USEC=30000", "WATCHDOG=1"]);
        assert!(said.iter().filter(|s| *s == "WATCHDOG=1").count() > 1);
        assert_eq!(said.last().unwrap(), "WATCHDOG_USEC=900000000");
    }

    #[test]
    fn without_a_socket_or_a_window_nothing_is_built() {
        for (socket, micros) in [(None, Some("1")), (Some("/run/x"), None), (Some("/run/x"), Some("0")), (Some("/run/x"), Some("x"))] {
            ServiceWatchdog::new(socket, micros, |_| panic!("no notifier is built")).disarm();
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_ping_reaches_a_unix_socket() {
        let path = std::env::temp_dir().join(format!("topics-watchdog-{}", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let server = std::os::unix::net::UnixDatagram::bind(&path).unwrap();
        assert!(systemd_notifier(path.to_str().unwrap()).unwrap()("WATCHDOG=1"));
        let mut buffer = [0u8; 32];
        let read = server.recv(&mut buffer).unwrap();
        std::fs::remove_file(&path).unwrap();
        assert_eq!(&buffer[..read], b"WATCHDOG=1");
        assert!(systemd_notifier(&"x".repeat(200)).is_none());
    }

    #[test]
    fn the_config_names_what_is_missing() {
        let whole = json!({ "url": "u", "stateFile": "s", "units": [], "alert": ["a"] });
        assert!(parse_watchdog_config(&whole).is_ok());
        for key in ["url", "stateFile", "units", "alert"] {
            let mut cut = whole.clone();
            cut[key] = Value::Null;
            assert!(parse_watchdog_config(&cut).unwrap_err().contains(key));
        }
    }

    #[test]
    fn an_alert_waits_two_rounds_repeats_after_an_hour_and_says_the_recovery() {
        let units = vec!["a".to_string()];
        assert!(check_primary(&units, Ok((200, json!({ "db": "ok" }))), |_| true).is_empty());
        let down = check_primary(&units, Err("refused".into()), |_| false);
        assert_eq!(down, ["the server does not answer: refused", "unit a is not active"]);
        let (first, memory) = alert_for(&down, None, 0);
        assert_eq!(first, None);
        let (second, memory) = alert_for(&down, Some(&memory), 60_000);
        assert!(second.unwrap().starts_with("Primary: the server"));
        let (quiet, memory) = alert_for(&down, Some(&memory), 120_000);
        assert_eq!(quiet, None);
        let (again, memory) = alert_for(&down, Some(&memory), 60_000 + ALERT_REPEAT_MS);
        assert!(again.is_some());
        assert_eq!(alert_for(&[], Some(&memory), 0).0.as_deref(), Some("Primary is healthy again"));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn the_variables_of_the_unit_are_taken_and_its_socket_is_pinged() {
        let path = std::env::temp_dir().join(format!("topics-watchdog-env-{}", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let server = std::os::unix::net::UnixDatagram::bind(&path).unwrap();
        server.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        std::env::set_var("NOTIFY_SOCKET", &path);
        std::env::set_var("WATCHDOG_USEC", "30000000");
        std::env::set_var("WATCHDOG_PID", "1");
        let mut watchdog = ServiceWatchdog::from_env();
        for name in ["NOTIFY_SOCKET", "WATCHDOG_USEC", "WATCHDOG_PID"] {
            assert!(std::env::var_os(name).is_none(), "{name} is still there for the children");
        }
        watchdog.arm();
        let mut buffer = [0u8; 64];
        let read = server.recv(&mut buffer).unwrap();
        assert_eq!(&buffer[..read], b"WATCHDOG_USEC=30000000");
        watchdog.disarm();
        let _ = std::fs::remove_file(path);
    }
}
