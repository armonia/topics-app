//! Takes up again the terminal sessions a plan limit stopped
//! (`server/services/external-limit-resume.ts` and `server/boot/external-limit-resume.ts`).

use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;

use super::ports::{LimitResumeBoot, LimitResumeHost};
use super::util::{js_trim, now_ms};

pub const QUIET_MS: f64 = 20.0 * 60_000.0;
pub const MAX_AGE_MS: f64 = 48.0 * 3_600_000.0;
pub const MAX_PER_ROUND: usize = 3;
const TAIL_BYTES: u64 = 64 * 1024;
const EVERY: Duration = Duration::from_secs(10 * 60);
const TURN_DEADLINE: Duration = Duration::from_secs(60 * 60);
pub const RESUME_PROMPT: &str =
    "The usage limit has reset: resume exactly where you stopped, without redoing what is already done. End the turn as usual.";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoppedSession {
    pub session_id: String,
    pub cwd: String,
    pub stop_ms: f64,
    pub reset_ms: f64,
}

/// `Date.parse` of a transcript timestamp.
fn parse_instant(text: &str) -> Option<f64> {
    if let Ok(at) = chrono::DateTime::parse_from_rfc3339(text) {
        return Some(at.timestamp_millis() as f64);
    }
    // Without an offset JavaScript reads a date and time as local, a date alone as UTC.
    if let Ok(at) = chrono::NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S%.f") {
        return at.and_local_timezone(chrono::Local).earliest().map(|at| at.timestamp_millis() as f64);
    }
    let day = chrono::NaiveDate::parse_from_str(text, "%Y-%m-%d").ok()?;
    Some(day.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis() as f64)
}

/// `String(value ?? "")`.
fn coerce(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::Array(items)) => items.iter().map(|v| coerce(Some(v))).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

fn mentions_spend_limit(text: &str) -> bool {
    text.to_ascii_lowercase().contains("spend limit")
}

/// `Err`: a line that is the JSON `null`, on which Bun throws and skips the file.
pub fn parse_limit_stop(tail: &str, session_id: &str, host: &dyn LimitResumeHost) -> Result<Option<StoppedSession>, ()> {
    for line in tail.split('\n').filter(|l| !js_trim(l).is_empty()).rev() {
        let Ok(entry) = serde_json::from_str::<Value>(line) else { continue };
        if entry.is_null() {
            return Err(());
        }
        let kind = entry.get("type").and_then(Value::as_str);
        if kind != Some("assistant") && kind != Some("user") {
            continue;
        }
        if kind != Some("assistant")
            || entry.get("isApiErrorMessage") != Some(&Value::Bool(true))
            || entry.get("entrypoint").and_then(Value::as_str) != Some("cli")
        {
            return Ok(None);
        }
        let content = entry.get("message").and_then(|m| m.get("content"));
        let text = match content {
            Some(Value::Array(items)) => {
                items.iter().map(|c| c.get("text").and_then(Value::as_str).unwrap_or("")).collect::<Vec<_>>().join(" ")
            }
            other => coerce(other),
        };
        if mentions_spend_limit(&text) {
            return Ok(None);
        }
        let stop = parse_instant(&coerce(entry.get("timestamp")));
        let cwd = entry.get("cwd").and_then(Value::as_str).unwrap_or("");
        let (Some(stop_ms), false) = (stop, cwd.is_empty()) else { return Ok(None) };
        return Ok(host.usage_limit_until(&text, stop_ms).map(|reset_ms| StoppedSession {
            session_id: session_id.to_string(),
            cwd: cwd.to_string(),
            stop_ms,
            reset_ms,
        }));
    }
    Ok(None)
}

fn read_tail(path: &Path) -> std::io::Result<String> {
    let mut file = fs::File::open(path)?;
    let size = file.metadata()?.len();
    let start = size.saturating_sub(TAIL_BYTES);
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.take(size - start).read_to_end(&mut bytes)?;
    let text = String::from_utf8_lossy(&bytes).into_owned();
    // The first line of a cut tail is half a line.
    Ok(match text.find('\n') {
        Some(at) if start > 0 => text[at + 1..].to_string(),
        _ => text,
    })
}

/// Names in byte order, as `readdirSync` gives them.
fn sorted_names(dir: &Path) -> std::io::Result<Vec<String>> {
    let mut names: Vec<String> = fs::read_dir(dir)?.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    Ok(names)
}

pub fn find_stopped_sessions(projects_dir: &Path, now: f64, host: &dyn LimitResumeHost) -> Vec<StoppedSession> {
    let mut out = Vec::new();
    let Ok(dirs) = sorted_names(projects_dir) else { return out };
    for dir in dirs {
        let dir = projects_dir.join(dir);
        let Ok(files) = sorted_names(&dir) else { continue };
        for file in files {
            let Some(session_id) = file.strip_suffix(".jsonl") else { continue };
            let path = dir.join(&file);
            let Ok(modified) = fs::metadata(&path).and_then(|m| m.modified()) else { continue };
            let Ok(since) = modified.duration_since(std::time::UNIX_EPOCH) else { continue };
            let idle = now - since.as_secs_f64() * 1000.0;
            if !(QUIET_MS..=MAX_AGE_MS).contains(&idle) {
                continue;
            }
            // A transcript being written is looked at again next round.
            let Ok(tail) = read_tail(&path) else { continue };
            if let Ok(Some(stop)) = parse_limit_stop(&tail, session_id, host) {
                out.push(stop);
            }
        }
    }
    out.sort_by(|a, b| a.stop_ms.total_cmp(&b.stop_ms));
    out
}

fn load_done(path: &Path) -> Value {
    fs::read(path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_else(|| Value::Object(Default::default()))
}

/// One round. A session is written down before it is resumed, so it starts once
/// also across a restart. `Err` where Bun rejects: a state file holding `null`.
pub fn run_external_limit_resume(
    projects_dir: &Path,
    known: &[String],
    state_path: &Path,
    now: f64,
    host: &dyn LimitResumeHost,
) -> Result<Vec<String>, String> {
    let mut done = load_done(state_path);
    let mut resumed = Vec::new();
    for session in find_stopped_sessions(projects_dir, now, host) {
        if resumed.len() >= MAX_PER_ROUND {
            break;
        }
        if known.contains(&session.session_id) || session.reset_ms > now {
            continue;
        }
        if done.is_null() {
            return Err("the state file holds null".into());
        }
        if done.get(&session.session_id).and_then(Value::as_f64) == Some(session.stop_ms) {
            continue;
        }
        if !done.is_object() {
            done = Value::Object(Default::default());
        }
        if let Value::Object(map) = &mut done {
            map.insert(session.session_id.clone(), session.stop_ms.into());
            map.retain(|_, stop| !stop.as_f64().is_some_and(|stop| now - stop > MAX_AGE_MS));
        }
        let written = state_path
            .parent()
            .map_or(Ok(()), fs::create_dir_all)
            .and_then(|()| fs::write(state_path, topics_server_core::js::stringify(&done)));
        if let Err(error) = written {
            host.log(&format!("state not written, skipping {}: {error}", session.session_id));
            continue;
        }
        if host.resume(&session) {
            host.log(&format!("resumed {} in {}", session.session_id, session.cwd));
            resumed.push(session.session_id);
        }
    }
    Ok(resumed)
}

/// `claude -p --resume <id> <prompt>`, ended after an hour.
pub fn resume_with_cli(cli: &str, env: &[(String, String)], session: &StoppedSession) -> bool {
    let spawned = std::process::Command::new(cli)
        .args(["-p", "--resume", &session.session_id, RESUME_PROMPT])
        .current_dir(&session.cwd)
        .env_clear()
        .envs(env.iter().cloned())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
    let Ok(mut child) = spawned else { return false };
    let started = Instant::now();
    let mut ended = false;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => {}
            Err(_) => return false,
        }
        if !ended && started.elapsed() >= TURN_DEADLINE {
            ended = true;
            #[cfg(unix)]
            // SAFETY: a signal to our own child, not yet reaped.
            unsafe {
                libc::kill(child.id() as libc::pid_t, libc::SIGTERM);
            }
            #[cfg(not(unix))]
            let _ = child.kill();
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

/// Starts the rounds on their own thread when the switch asks for them.
pub fn start_external_limit_resume(app_data_dir: PathBuf, claude_projects_dir: PathBuf, host: Arc<dyn LimitResumeBoot>) -> bool {
    let env = |name: &str| std::env::var(name).unwrap_or_default();
    if env("TOPICS_E2E") == "1" || env("TOPICS_RESUME_EXTERNAL_LIMITS") != "1" || host.quiet_skip("external session limit resume") {
        return false;
    }
    let first = Duration::from_millis(host.boot_timer_delay(2 * 60_000));
    std::thread::Builder::new().name("limit-resume".into()).spawn(move || {
        std::thread::sleep(first);
        loop {
            let state = app_data_dir.join("external-limit-resume.json");
            if let Err(error) = run_external_limit_resume(&claude_projects_dir, &host.known_session_ids(), &state, now_ms(), host.as_ref()) {
                host.log(&format!("round failed: {error}"));
            }
            std::thread::sleep(EVERY);
        }
    }).expect("a thread starts");
    true
}
