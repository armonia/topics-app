//! The same probes over non-interactive SSH (`machine-security-ssh.ts`).

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};

use super::security::{msg, probe_machine_security, why_no_answer, ProbeEnv, ProbeIo};
use super::{js_trim, re};
use crate::api::machine::{CheckStatus, MachineSecurityReport, RunResult, SecurityCheck};
use crate::ports::machine::{BoundedRunner, Fut};

const SSH_PROBE_TIMEOUT: Duration = Duration::from_millis(12_000);
const SSH_CONTROL_PERSIST_S: u32 = 60;
const CLOSE_TIMEOUT: Duration = Duration::from_secs(3);
pub const SSH_SERVERS_FILE: &str = "ssh-servers.json";

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SshServer {
    pub host: String,
    /// Empty: the client's default.
    pub user: String,
    /// 0: the client's default.
    pub port: u16,
}

/// Anything that could be taken for an ssh option or carry a second argument is dropped.
pub fn parse_ssh_servers(raw: &Value) -> Vec<SshServer> {
    let safe = |t: &str| re!(r"^[A-Za-z0-9._:-]+$").is_match(t) && !t.starts_with('-');
    raw.as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let item = item.as_object()?;
            let host = item.get("host")?.as_str().filter(|h| safe(h))?;
            let user = item.get("user").and_then(Value::as_str).unwrap_or("");
            if !user.is_empty() && !safe(user) {
                return None;
            }
            let port = item.get("port").and_then(Value::as_f64).unwrap_or(0.0);
            (port.fract() == 0.0 && (0.0..=65_535.0).contains(&port)).then(|| SshServer { host: host.into(), user: user.into(), port: port as u16 })
        })
        .collect()
}

pub fn read_ssh_servers(app_data_dir: &Path) -> Vec<SshServer> {
    std::fs::read_to_string(app_data_dir.join(SSH_SERVERS_FILE)).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).map(|v| parse_ssh_servers(&v)).unwrap_or_default()
}

fn target(server: &SshServer) -> String {
    if server.user.is_empty() {
        server.host.clone()
    } else {
        format!("{}@{}", server.user, server.host)
    }
}

pub fn ssh_server_id(server: &SshServer) -> String {
    let port = if server.port == 0 { String::new() } else { format!(":{}", server.port) };
    format!("ssh:{}{port}", target(server))
}

pub fn shell_quote(word: &str) -> String {
    format!("'{}'", word.replace('\'', r"'\''"))
}

const MAX_SOCKET_PATH_BYTES: usize = 103;
const CONTROL_HASH_CHARS: usize = 40;
const CONTROL_BIND_SUFFIX_BYTES: usize = 17;

pub fn fits_control_socket(dir: &Path) -> bool {
    dir.join("x".repeat(CONTROL_HASH_CHARS)).as_os_str().len() + CONTROL_BIND_SUFFIX_BYTES <= MAX_SOCKET_PATH_BYTES
}

#[cfg(unix)]
fn fallback_dir() -> Option<PathBuf> {
    Some(PathBuf::from(format!("/tmp/topics-ssh-{}", unsafe { libc::getuid() })))
}

#[cfg(not(unix))]
fn fallback_dir() -> Option<PathBuf> {
    None
}

pub fn ssh_control_dir(app_data_dir: &Path) -> Option<PathBuf> {
    let inside = app_data_dir.join("ssh-control");
    if fits_control_socket(&inside) {
        return Some(inside);
    }
    fallback_dir().filter(|d| fits_control_socket(d))
}

/// Ours, private and not a link somebody else planted.
#[cfg(unix)]
pub fn ensure_safe_control_dir(dir: &Path) -> bool {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt};
    if std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir).is_err() {
        return false;
    }
    std::fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir() && m.uid() == unsafe { libc::getuid() } && m.mode() & 0o777 == 0o700)
}

/// Windows has no mode bits: Bun reads 0o666 there and never trusts the folder.
#[cfg(not(unix))]
pub fn ensure_safe_control_dir(_dir: &Path) -> bool {
    false
}

pub fn resolve_ssh_control_dir(app_data_dir: &Path) -> Option<PathBuf> {
    ssh_control_dir(app_data_dir).filter(|d| ensure_safe_control_dir(d))
}

fn control_path(dir: &Path) -> String {
    format!("ControlPath={}", dir.join("%C").to_string_lossy())
}

fn strings(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|s| s.to_string()).collect()
}

pub fn ssh_argv(server: &SshServer, remote: &[String], timeout: Duration, control_dir: Option<&Path>) -> Vec<String> {
    let connect = (timeout.as_millis().div_ceil(1000)).max(1);
    let mut argv = strings(&["ssh", "-o", "BatchMode=yes", "-o"]);
    argv.push(format!("ConnectTimeout={connect}"));
    if let Some(dir) = control_dir {
        argv.extend(strings(&["-o", "ControlMaster=auto", "-o"]));
        argv.push(control_path(dir));
        argv.extend(["-o".to_string(), format!("ControlPersist={SSH_CONTROL_PERSIST_S}s")]);
    }
    if server.port != 0 {
        argv.extend(["-p".to_string(), server.port.to_string()]);
    }
    argv.push("--".into());
    argv.push(target(server));
    argv.push(remote.iter().map(|w| shell_quote(w)).collect::<Vec<_>>().join(" "));
    argv
}

pub fn ssh_close_control_argv(server: &SshServer, control_dir: &Path) -> Vec<String> {
    let mut argv = strings(&["ssh", "-o"]);
    argv.push(control_path(control_dir));
    argv.extend(strings(&["-O", "exit"]));
    if server.port != 0 {
        argv.extend(["-p".to_string(), server.port.to_string()]);
    }
    argv.push(target(server));
    argv
}

struct SshIo {
    server: SshServer,
    local: Arc<dyn BoundedRunner>,
    control_dir: Option<PathBuf>,
}

impl SshIo {
    async fn remote(&self, argv: &[&str]) -> RunResult {
        self.run(strings(argv), None).await
    }
}

impl ProbeIo for SshIo {
    fn run(&self, argv: Vec<String>, timeout: Option<Duration>) -> Fut<'_, RunResult> {
        let timeout = timeout.unwrap_or(SSH_PROBE_TIMEOUT);
        self.local.run(ssh_argv(&self.server, &argv, timeout, self.control_dir.as_deref()), timeout)
    }

    fn read_file(&self, path: String) -> Fut<'_, Option<String>> {
        Box::pin(async move {
            let r = self.remote(&["cat", &path]).await;
            (r.code == Some(0)).then_some(r.stdout)
        })
    }

    fn list_dir(&self, path: String) -> Fut<'_, Option<Vec<String>>> {
        Box::pin(async move {
            let r = self.remote(&["ls", "-1", &path]).await;
            (r.code == Some(0)).then(|| r.stdout.split('\n').filter(|l| !l.is_empty()).map(str::to_string).collect())
        })
    }

    fn mtime_ms(&self, path: String) -> Fut<'_, Option<f64>> {
        Box::pin(async move {
            let r = self.remote(&["stat", "-c", "%Y", &path]).await;
            let text = js_trim(&r.stdout);
            let seconds = if text.is_empty() { Some(0.0) } else { text.parse::<f64>().ok().filter(|s| s.is_finite()) };
            seconds.filter(|_| r.code == Some(0)).map(|s| s * 1000.0)
        })
    }
}

/// `base` gives the clock and the functions of other slices; every access goes over ssh.
pub fn ssh_probe_env(base: &ProbeEnv, server: &SshServer, local: Arc<dyn BoundedRunner>, control_dir: Option<PathBuf>) -> ProbeEnv {
    ProbeEnv {
        platform: "linux".into(),
        io: Arc::new(SshIo { server: server.clone(), local, control_dir }),
        // Nothing of Topics lives on the server.
        app_data_dir: "/nonexistent".into(),
        machine_health: None,
        ..base.clone()
    }
}

pub fn why_unreachable(r: &RunResult) -> &'static str {
    if re!(r"(?i)permission denied").is_match(&r.stderr) {
        "chiave non accettata"
    } else if re!(r"(?i)host key verification failed").is_match(&r.stderr) {
        "chiave del server non riconosciuta"
    } else {
        match why_no_answer(r) {
            "lettura non riuscita" => "server non raggiungibile",
            other => other,
        }
    }
}

fn unreachable(why: &str, now_ms: i64) -> MachineSecurityReport {
    let code = match why {
        "chiave non accettata" => "keyRejected",
        "chiave del server non riconosciuta" => "hostKey",
        "server non raggiungibile" => "unreachable",
        "comando non disponibile" => "missing",
        "nessuna risposta in tempo" => "timeout",
        "permessi insufficienti" => "denied",
        _ => "failed",
    };
    let checks = ["updates", "disk", "access", "antivirus"]
        .iter()
        .map(|key| SecurityCheck { key: key.to_string(), status: CheckStatus::Unknown, detail: why.to_string(), msgs: Some(vec![msg("unknown", json!({ "why": code }))]) })
        .collect();
    MachineSecurityReport { checked_at: now_ms.div_euclid(1000), status: CheckStatus::Unknown, checks, access_facts: None }
}

/// One round on one server. A server that does not answer keeps its last report.
pub async fn probe_ssh_server(
    base: &ProbeEnv,
    server: &SshServer,
    local: Arc<dyn BoundedRunner>,
    control_dir: Option<PathBuf>,
    last: Option<MachineSecurityReport>,
) -> MachineSecurityReport {
    let env = ssh_probe_env(base, server, local.clone(), control_dir.clone());
    let reach = env.io.run(strings(&["true"]), None).await;
    let report = if reach.code == Some(0) {
        probe_machine_security(&env).await
    } else {
        last.unwrap_or_else(|| unreachable(why_unreachable(&reach), (env.now)()))
    };
    if let Some(dir) = control_dir {
        local.run(ssh_close_control_argv(server, &dir), CLOSE_TIMEOUT).await;
    }
    report
}
