//! `server/services/project-pause-{alerts,announce,fallback}.ts`: what the
//! person is told when a project's pause opens.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};
use topics_server_core::js;

use super::jsx::{self, Env};
use super::ports::{PauseChannels, PauseDelivery};

pub const ALERT_TIMEOUT: Duration = Duration::from_secs(15);

/// `TOPICS_OWNER_ALERT_COMMAND`: a JSON array of non-empty strings.
pub fn parse_owner_alert_command(env: &Env) -> Option<Vec<String>> {
    let argv: Vec<String> = serde_json::from_str(jsx::var(env, "TOPICS_OWNER_ALERT_COMMAND")?).ok()?;
    (!argv.is_empty() && argv.iter().all(|a| !a.is_empty())).then_some(argv)
}

fn resolve_executable(name: &str, home: &Path) -> PathBuf {
    if name.contains('/') {
        return name.into();
    }
    [PathBuf::from("/usr/local/bin"), PathBuf::from("/opt/homebrew/bin"), home.join(".local").join("bin")]
        .iter()
        .map(|dir| dir.join(name))
        .find(|c| c.exists())
        .unwrap_or_else(|| name.into())
}

/// Runs the command once with `text` on stdin; `true` when it exited 0 (or was
/// ended by a signal, as in the original). `quiet` is `quietSkip(..)`.
pub fn send_owner_alert(argv: Option<&[String]>, text: &str, home: &Path, quiet: bool, timeout: Duration) -> bool {
    let Some((name, rest)) = argv.and_then(<[String]>::split_first) else { return false };
    if quiet {
        return false;
    }
    let executable = resolve_executable(name, home);
    let shown = executable.clone();
    let warn = |detail: &str| eprintln!("[project-pause-alerts] owner alert failed ({}): {detail}", shown.display());
    let mut child = match Command::new(&executable).args(rest).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn() {
        Ok(child) => child,
        Err(error) => {
            warn(&error.to_string());
            return false;
        }
    };
    let text = text.to_string();
    let writer = child.stdin.take().map(|mut stdin| std::thread::spawn(move || stdin.write_all(text.as_bytes())));
    let errors = child.stderr.take().map(|mut stderr| {
        std::thread::spawn(move || {
            let mut out = Vec::new();
            let _ = stderr.read_to_end(&mut out);
            String::from_utf8_lossy(&out).into_owned()
        })
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                break child.wait().ok();
            }
        }
    };
    if let Some(writer) = writer {
        let _ = writer.join();
    }
    match status.and_then(|s| s.code()) {
        Some(code) if code != 0 => {
            let stderr = errors.and_then(|t| t.join().ok()).unwrap_or_default();
            let detail = jsx::trim(&stderr);
            let fallback = format!("exit {code}");
            warn(if detail.is_empty() { &fallback } else { detail });
            false
        }
        _ => true,
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopChatEntry {
    pub title: String,
    pub surface: String,
    pub points24h: Option<f64>,
    pub model: Option<String>,
}

/// `toFixed(digits)`: ties go away from zero on the exact binary value.
fn fixed(n: f64, digits: usize) -> String {
    let scale = 10f64.powi(digits as i32);
    let scaled = n * scale;
    // A tie is exact only when the scaled value is exactly representable.
    if scaled.fract().abs() == 0.5 && scaled / scale == n && n.mul_add(scale, -scaled) == 0.0 {
        return format!("{:.*}", digits, (scaled.abs() + 0.5).floor().copysign(scaled) / scale);
    }
    format!("{n:.digits$}")
}

pub fn top_chats_summary(entries: &[TopChatEntry]) -> String {
    entries
        .iter()
        .take(2)
        .map(|e| {
            let points = e.points24h.map_or("?".into(), |p| format!("{}%", fixed(p, 1)));
            let kind = if e.surface == "card" { "card" } else { "chat" };
            let model = e.model.as_deref().filter(|m| !m.is_empty()).unwrap_or("default");
            format!("{kind} «{}» ({model}) {points}", e.title)
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// `unit` is `points` or `currency` (cents).
pub fn measure_text(n: Option<f64>, unit: &str) -> String {
    match n {
        None => "?".into(),
        Some(n) if unit == "currency" => fixed(n / 100.0, 2),
        Some(n) => format!("{}%", fixed(n, 1)),
    }
}

pub fn pause_alert_text(name: &str, points: Option<f64>, limit: Option<f64>, unit: &str, link: &str, top: &[TopChatEntry]) -> String {
    let heavy = top_chats_summary(top);
    let weigh = if heavy.is_empty() { String::new() } else { format!(" Pesano di più: {heavy}.") }; // allow-italian: message Bun sends
    format!(
        "{name}: in pausa, {} sul limite di {} nelle 24 ore.{weigh} Continua, Allunga o Pausa fino a domani: {link}", // allow-italian: message Bun sends
        measure_text(points, unit),
        measure_text(limit, unit)
    )
}

/// `encodeURIComponent`.
fn encode_component(s: &str) -> String {
    s.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

/// Bell row, the owner's channel and the push. Every part is best effort.
pub fn announce_pause_opened(d: &dyn PauseChannels, base_url: &str, project: &str, points: Option<f64>) {
    let name = d.name_of(project);
    let limit = d.limit_of(project, points);
    let link = format!("{base_url}/?project={}", encode_component(project));
    let mut ranked = d.top_chats(project).unwrap_or_default();
    ranked.truncate(2);
    let unit = d.unit_of(project);
    let heavy = top_chats_summary(&ranked);
    let part = |result: Result<(), String>| {
        if let Err(error) = result {
            eprintln!("[project-pause] announce part failed: {error}");
        }
    };
    let heaviest = if heavy.is_empty() { String::new() } else { format!(" Heaviest: {heavy}.") };
    part(d.record_notice(
        &format!("project-pause:{project}"),
        &d.now_ms().to_string(),
        &format!("{name}: paused at its daily limit"),
        &format!("{} in 24 hours, limit {}.{heaviest} Continue, extend or pause until tomorrow from the project.", measure_text(points, &unit), measure_text(limit, &unit)),
    ));
    let text = pause_alert_text(&name, points, limit, &unit, &link, &ranked);
    let reached = |answer: Result<Option<bool>, String>| match answer {
        Ok(answer) => answer != Some(false),
        Err(error) => {
            eprintln!("[project-pause] announce part failed: {error}");
            false
        }
    };
    let alert = reached(d.send_alert(&text));
    let (actions, requests) = d.action_bundle(project);
    let push: Value = json!({
        "title": format!("{name}: in pausa"), // allow-italian: push title Bun sends
        "body": text,
        "tag": format!("project-pause:{project}"),
        "url": link,
        "actions": actions,
        "requests": requests,
    });
    let delivered = reached(d.send_push(&push).map(|count| count.map(|c| c != 0)));
    if !alert && !delivered {
        part(d.on_unreached(&text));
    }
}

/// Last resort: the scheduled-delivery adapter, to the owner destination.
pub fn deliver_pause_to_owner(d: &dyn PauseDelivery, project: &str, title: &str, text: &str) -> bool {
    let (adapter, owner) = d.settings();
    let (Some(_), Some(owner)) = (adapter.filter(|a| !a.is_empty()), owner) else { return false };
    let key = format!("project-pause-unreached:{project}:{}", d.now_ms());
    let mut values = owner.as_object().cloned().unwrap_or_default();
    values.insert("title".into(), json!(title));
    values.insert("jobId".into(), json!(""));
    values.insert("runId".into(), json!(""));
    let request = json!({ "key": key, "kind": "alert", "text": format!("{title}\n{text}"), "values": values });
    match d.send(&request) {
        Ok(state) => state == "delivered" || state == "unknown",
        Err(error) => {
            eprintln!("[project-pause] owner delivery fallback failed: {}", js::stringify(&json!(error)));
            false
        }
    }
}
