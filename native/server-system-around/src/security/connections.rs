//! `services/connections-registry.ts`: the accesses the system depends on and
//! their renewal round. The rows live in one JSON file: commands and states,
//! never a secret.

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};
use topics_server_core::js::iso_time;

use super::{js, ports::AtomicWrite};

pub const EARLY_RENEW_MS: i64 = 24 * 60 * 60 * 1000;
pub const MAX_RENEW_AGE_MS: i64 = 24 * 60 * 60 * 1000;
pub const ROUND_MS: i64 = 15 * 60 * 1000;
const KINDS: [&str; 3] = ["browser-session", "cli-token", "oauth"];

pub struct RunResult {
    pub code: i32,
    pub stdout: String,
}

/// Runs an argv; `Err` is a command that could not be run.
pub type Runner = Arc<dyn Fn(&[String]) -> Result<RunResult, String> + Send + Sync>;

/// `randomUUID`.
pub fn random_uuid() -> Result<String, String> {
    let mut b = [0u8; 16];
    getrandom::getrandom(&mut b).map_err(|e| e.to_string())?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = js::hex(&b);
    Ok(format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..]))
}

pub fn load_connections(file: &Path) -> Vec<Value> {
    let parsed = fs::read(file).ok().and_then(|b| serde_json::from_str::<Value>(&String::from_utf8_lossy(&b)).ok());
    match parsed {
        Some(Value::Array(rows)) => rows,
        _ => vec![],
    }
}

pub fn save_connections(files: &dyn AtomicWrite, rows: &[Value], file: &Path) -> Result<(), String> {
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(rows).map_err(|e| e.to_string())?;
    files.write_atomic(file, text.as_bytes(), 0o600).map_err(|e| e.to_string())
}

fn argv(value: &Value) -> Option<Vec<String>> {
    let list = value.as_array().filter(|a| !a.is_empty())?;
    list.iter().map(|x| x.as_str().filter(|s| !s.is_empty()).map(str::to_string)).collect()
}

/// A body from the API as a row; `None` when it is not usable.
pub fn new_connection(body: &Value, id: String) -> Option<Value> {
    let (check, renew) = (argv(&body["checkCommand"])?, argv(&body["renewCommand"])?);
    let name = js::trim(body["name"].as_str()?);
    if name.is_empty() {
        return None;
    }
    let kind = body["kind"].as_str().filter(|k| KINDS.contains(k)).unwrap_or("cli-token");
    let mut row = json!({
        "id": id, "name": name, "kind": kind, "checkCommand": check, "renewCommand": renew,
        "usedBy": body["usedBy"].as_str().unwrap_or(""), "status": "unknown", "expiresAt": null,
        "lastCheckAt": null, "lastRenewAt": null, "failedRounds": 0,
    });
    let extra = |key: &str| body[key].as_str().map(js::trim).filter(|v| !v.is_empty());
    if kind == "browser-session" {
        if let Some(site) = extra("site") {
            row["site"] = json!(site.to_lowercase());
        }
    }
    if let Some(account) = extra("account") {
        row["account"] = json!(account);
    }
    Some(row)
}

fn run_row(run: &Runner, row: &Value, key: &str) -> RunResult {
    let failed = RunResult { code: 1, stdout: String::new() };
    match argv(&row[key]) {
        Some(cmd) => run(&cmd).unwrap_or(failed),
        None => failed,
    }
}

/// `(ok, expiresAt)`; the last line of stdout may report the expiry.
fn check(run: &Runner, row: &Value) -> (bool, Option<String>) {
    let r = run_row(run, row, "checkCommand");
    if r.code != 0 {
        return (false, None);
    }
    let last = js::trim(&r.stdout).rsplit('\n').next().unwrap_or("");
    let at = serde_json::from_str::<Value>(last)
        .ok()
        .and_then(|v| v["expiresAt"].as_str().filter(|at| js::date_parse(at).is_some()).map(str::to_string));
    (true, at)
}

fn settled(mut next: Map<String, Value>, expires: Option<String>) -> Value {
    next.insert("status".into(), json!(if expires.is_some() { "expiring" } else { "valid" }));
    next.insert("expiresAt".into(), json!(expires));
    next.insert("failedRounds".into(), json!(0));
    Value::Object(next)
}

/// One row through the rules of the round.
pub fn process_connection(row: &Value, run: &Runner, now_ms: i64, force_renew: bool) -> Value {
    let stamp = iso_time(now_ms);
    let mut next = row.as_object().cloned().unwrap_or_default();
    next.insert("lastCheckAt".into(), json!(stamp));
    let (ok, expires) = check(run, row);

    let renewed_ago = match row["lastRenewAt"].as_str().filter(|s| !s.is_empty()) {
        // An unreadable stamp is `NaN` in Bun, which is never due.
        Some(at) => js::date_parse(at).map(|at| now_ms - at),
        None => Some(i64::MAX),
    };
    let expires_soon = ok && expires.as_deref().and_then(js::date_parse).is_some_and(|at| at - now_ms < EARLY_RENEW_MS);
    let due = ok && (force_renew || expires_soon || renewed_ago.is_some_and(|ago| ago >= MAX_RENEW_AGE_MS));
    if ok && !due {
        return settled(next, expires);
    }

    if run_row(run, row, "renewCommand").code == 0 {
        next.insert("lastRenewAt".into(), json!(stamp));
    }
    let (ok, expires) = check(run, row);
    if ok {
        return settled(next, expires);
    }
    let failed = row["failedRounds"].as_i64().unwrap_or(0) + 1;
    next.insert("status".into(), json!(if failed >= 2 { "needs-person" } else { "expired" }));
    next.insert("expiresAt".into(), Value::Null);
    next.insert("failedRounds".into(), json!(failed));
    Value::Object(next)
}

/// Walks every row; the callbacks are the edges that open and close an alert.
pub fn run_connections_round(
    files: &dyn AtomicWrite,
    file: &Path,
    run: &Runner,
    mut now_ms: impl FnMut() -> i64,
    mut on_needs_person: impl FnMut(&Value),
    mut on_recovered: impl FnMut(&Value),
) -> Result<Vec<Value>, String> {
    let mut done: HashMap<String, Value> = HashMap::new();
    for row in load_connections(file) {
        let next = process_connection(&row, run, now_ms(), false);
        let (before, after) = (row["status"].as_str(), next["status"].as_str());
        if after == Some("needs-person") && before != Some("needs-person") {
            on_needs_person(&next);
        }
        if matches!(before, Some("needs-person" | "expired")) && matches!(after, Some("valid" | "expiring")) {
            on_recovered(&next);
        }
        done.insert(next["id"].to_string(), next);
    }
    // A round is slow: rows added or removed by hand meanwhile are kept.
    let merged: Vec<Value> = load_connections(file).into_iter().map(|r| done.get(&r["id"].to_string()).cloned().unwrap_or(r)).collect();
    save_connections(files, &merged, file)?;
    Ok(merged)
}

fn kill_group(child: &mut std::process::Child) {
    #[cfg(unix)]
    // SAFETY: signals the group this module created.
    unsafe {
        libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL);
    }
    let _ = child.kill();
}

/// Its own process group, so the deadline takes down what the command started.
pub fn system_runner(timeout: Duration) -> Runner {
    Arc::new(move |cmd| {
        let (program, args) = cmd.split_first().ok_or("empty command")?;
        let mut command = Command::new(program);
        command.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        let mut child = command.spawn().map_err(|e| e.to_string())?;
        let pipe = child.stdout.take();
        let (send, out) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut all = Vec::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_end(&mut all);
            }
            let _ = send.send(all);
        });
        let deadline = Instant::now() + timeout;
        let stdout = match out.recv_timeout(timeout) {
            Ok(bytes) => bytes,
            Err(_) => {
                kill_group(&mut child);
                out.recv_timeout(Duration::from_secs(1)).unwrap_or_default()
            }
        };
        while matches!(child.try_wait(), Ok(None)) {
            if Instant::now() >= deadline {
                kill_group(&mut child);
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        // A child taken down by a signal answers like Bun: not 0.
        let code = child.wait().map_err(|e| e.to_string())?.code().unwrap_or(137);
        Ok(RunResult { code, stdout: String::from_utf8_lossy(&stdout).into_owned() })
    })
}
