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

/// The locale a sentence is written in (`UsageLocale`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Locale {
    It,
    En,
}

/// `toLocaleString` with `digits` decimals: the shortest decimal form of the
/// double, rounded with ties away from zero, grouped as the locale does.
fn localized(n: f64, digits: usize, locale: Locale) -> String {
    let exact = n.abs().to_string();
    let (int, fraction) = exact.split_once('.').unwrap_or((&exact, ""));
    let mut all: Vec<u8> = int.bytes().chain(fraction.bytes().chain(std::iter::repeat(b'0')).take(digits)).collect();
    if fraction.as_bytes().get(digits).is_some_and(|d| *d >= b'5') {
        let at = all.len() - all.iter().rev().take_while(|d| **d == b'9').count();
        all[at..].fill(b'0');
        match at.checked_sub(1) {
            Some(last) => all[last] += 1,
            None => all.insert(0, b'1'),
        }
    }
    let point = all.len() - digits;
    // Italian groups from five digits up, English from four.
    let (group, decimal, from) = match locale {
        Locale::It => ('.', ',', 4),
        Locale::En => (',', '.', 3),
    };
    let mut out = String::from(if n < 0.0 { "-" } else { "" });
    for (i, d) in all[..point].iter().enumerate() {
        if i > 0 && point > from && (point - i) % 3 == 0 {
            out.push(group);
        }
        out.push(char::from(*d));
    }
    if digits > 0 {
        out.push(decimal);
        out.extend(all[point..].iter().map(|d| char::from(*d)));
    }
    out
}

/// A limit saved in cents, said as a share of the week (`usageWords`); `None`
/// when there is no rate to say it with.
fn share_of_week(cents: f64, points_per_usd: Option<f64>, locale: Locale) -> Option<String> {
    let rate = points_per_usd.filter(|r| r.is_finite() && *r > 0.0)?;
    let pct = (cents > 0.0).then(|| cents / 100.0 * rate).filter(|p| p.is_finite())?;
    let share = if pct < 0.01 {
        format!("<{}%", localized(0.01, 2, locale))
    } else {
        // Rounded first: 0.996 is 1.0, not 1.00.
        let digits = if (pct * 100.0 + 0.5).floor() >= 100.0 { 1 } else { 2 };
        format!("\u{2248}{}%", localized(pct, digits, locale))
    };
    let week = match locale {
        Locale::It => "sett.",
        Locale::En => "wk",
    };
    Some(format!("{share} {week}"))
}

/// A measure written with its unit. `unit` is `points` or `currency` (cents).
pub fn measure_text(n: Option<f64>, unit: &str, points_per_usd: Option<f64>, locale: Locale) -> Option<String> {
    match n {
        None => Some("?".into()),
        Some(n) if unit == "currency" => share_of_week(n, points_per_usd, locale),
        Some(n) => Some(format!("{}%", fixed(n, 1))),
    }
}

/// What the owner's channel gets, once per pause.
pub struct AlertText<'a> {
    pub name: &'a str,
    pub points: Option<f64>,
    pub limit: Option<f64>,
    pub unit: &'a str,
    pub points_per_usd: Option<f64>,
    pub link: &'a str,
    pub top: &'a [TopChatEntry],
}

pub fn pause_alert_text(input: &AlertText) -> String {
    let AlertText { name, points, limit, unit, points_per_usd, link, top } = *input;
    let heavy = top_chats_summary(top);
    let weigh = if heavy.is_empty() { String::new() } else { format!(" Pesano di più: {heavy}.") }; // allow-italian: message Bun sends
    let say = |n| measure_text(n, unit, points_per_usd, Locale::It);
    let over = match (say(points), say(limit)) {
        (Some(used), Some(limit)) => format!("{used} sul limite di {limit} nelle 24 ore"), // allow-italian: message Bun sends
        _ => "oltre il limite delle 24 ore".to_string(), // allow-italian: message Bun sends
    };
    format!("{name}: in pausa, {over}.{weigh} Continua, Allunga o Pausa fino a domani: {link}") // allow-italian: message Bun sends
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
    let points_per_usd = d.points_per_usd();
    let say = |n| measure_text(n, &unit, points_per_usd, Locale::En);
    let over = match (say(points), say(limit)) {
        (Some(used), Some(limit)) => format!("{used} in 24 hours, limit {limit}"),
        _ => "Over its 24 hour limit".to_string(),
    };
    part(d.record_notice(
        &format!("project-pause:{project}"),
        &d.now_ms().to_string(),
        &format!("{name}: paused at its daily limit"),
        &format!("{over}.{heaviest} Continue, extend or pause until tomorrow from the project."),
    ));
    let text = pause_alert_text(&AlertText { name: &name, points, limit, unit: &unit, points_per_usd, link: &link, top: &ranked });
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
