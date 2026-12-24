//! Small pure helpers: brief sections, the browser bridge log line, the HTTP
//! log line, muted projects, the archive-on-close setting, the synthetic route
//! fault, the websocket limits and the boot sweep's clause.

use std::sync::{LazyLock, RwLock};
use std::time::Duration;

use regex::Regex;
use serde_json::Value;
use topics_server_core::rusqlite::Connection;

use super::js;

// ---- lib/archived-scope.ts ----

pub const ARCHIVED_GRACE_DAYS: u32 = 7;

/// The clause the boot sweep appends: only recently archived topics stay in scope.
pub fn not_archived_sql() -> String {
    format!(
        "(session_key IS NULL OR session_key NOT IN\n    (SELECT session_key FROM topics WHERE archived = 1 AND session_key IS NOT NULL\n       AND id NOT IN (SELECT ref_id FROM retirements\n                      WHERE kind = 'topic' AND retired_at >= datetime('now', '-{ARCHIVED_GRACE_DAYS} days'))))"
    )
}

// ---- lib/brief-sections.ts ----

pub const DEFAULT_SECTION_TIMEOUT_SEC: f64 = 30.0;

#[derive(Debug, Clone, PartialEq)]
pub struct BriefSection {
    pub name: String,
    pub command: String,
    pub timeout_sec: f64,
}

pub fn parse_sections(raw: &Value) -> Vec<BriefSection> {
    let Some(list) = raw.get("sections").and_then(Value::as_array) else { return Vec::new() };
    list.iter()
        .filter_map(|item| {
            let command = item.get("command")?.as_str().filter(|c| !js::trim(c).is_empty())?;
            let timeout = item.get("timeoutSec").and_then(Value::as_f64).filter(|t| *t > 0.0);
            let name = item.get("name").and_then(Value::as_str).filter(|n| !n.is_empty());
            Some(BriefSection {
                name: name.unwrap_or(command).to_string(),
                command: command.to_string(),
                timeout_sec: timeout.unwrap_or(DEFAULT_SECTION_TIMEOUT_SEC),
            })
        })
        .collect()
}

/// Runs every section in order; `run` gives (exit code, stdout), or `Err` when it could not run.
pub fn collect_sections(sections: &[BriefSection], mut run: impl FnMut(&str, f64) -> Result<(i64, String), ()>) -> Vec<String> {
    sections
        .iter()
        .filter_map(|s| {
            let (code, stdout) = run(&s.command, s.timeout_sec).ok()?;
            let text = js::trim(&stdout);
            (code == 0 && !text.is_empty()).then(|| text.to_string())
        })
        .collect()
}

// ---- lib/browser-bridge-warn.ts ----

/// What was thrown: an `Error` (its fields as text, `None` when unreadable) or
/// anything else as `String()` (`None` when that throws).
#[derive(Debug, Clone, PartialEq)]
pub enum Reason {
    Error { message: Option<String>, name: Option<String> },
    Other(Option<String>),
}

const REASON_MAX: usize = 500;
const UNPRINTABLE: &str = "(unprintable)";

/// The text of a thrown value for the body of a 5xx.
pub fn bridge_error_text(reason: &Reason) -> String {
    match reason {
        Reason::Error { message, .. } => message.clone().unwrap_or_default(),
        Reason::Other(text) => text.clone().unwrap_or_else(|| UNPRINTABLE.into()),
    }
}

static ESCAPE_SEQUENCE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?:\x1b\[|\x{9b})[0-?]*[ -/]*[@-~]|(?:\x1b[\]PX^_]|[\x{90}\x{98}\x{9d}-\x{9f}])[^\x07\x1b\x{80}-\x{9f}\n\r\x0B\x0C\x{2028}\x{2029}]*(?:\x07|\x1b\\|\x{9c})?|\x1b[ -/]*[0-~]").ok()
});
static INVISIBLE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"[\p{Cc}\p{Cf}]").ok());

fn first_non_empty_line(text: &str) -> String {
    let (Some(escape), Some(invisible)) = (ESCAPE_SEQUENCE.as_ref(), INVISIBLE.as_ref()) else { return String::new() };
    let clean = escape.replace_all(text, "");
    for raw in clean.split(['\n', '\r', '\u{b}', '\u{c}', '\u{85}', '\u{2028}', '\u{2029}']) {
        let line = invisible.replace_all(raw, |c: &regex::Captures| if &c[0] == "\t" { "\t" } else { "" });
        let line = js::trim(&line);
        if !line.is_empty() {
            return line.to_string();
        }
    }
    String::new()
}

/// Cut to `max` UTF-16 units without leaving half a surrogate pair.
fn cut_keeping_pairs(text: &str, max: usize) -> String {
    let mut units = 0;
    for (at, c) in text.char_indices() {
        units += c.len_utf16();
        if units > max {
            return text[..at].to_string();
        }
    }
    text.to_string()
}

pub fn bridge_reason_line(reason: &Reason) -> String {
    let line = match reason {
        Reason::Error { message, name } => Some(first_non_empty_line(message.as_deref().unwrap_or("")))
            .filter(|l| !l.is_empty())
            .or_else(|| Some(first_non_empty_line(name.as_deref().unwrap_or(""))).filter(|l| !l.is_empty()))
            .unwrap_or_else(|| "Error".into()),
        Reason::Other(None) => UNPRINTABLE.into(),
        Reason::Other(Some(text)) => Some(first_non_empty_line(text)).filter(|l| !l.is_empty()).unwrap_or_else(|| "(empty)".into()),
    };
    cut_keeping_pairs(&line, REASON_MAX)
}

pub fn bridge_warning_line(now_ms: i64, tool: &str, context_id: &str, status: u16, reason: &Reason) -> String {
    format!(
        "[browser-bridge] {} {tool} {context_id} -> {status}: {}",
        topics_server_core::js::iso_time(now_ms),
        bridge_reason_line(reason)
    )
}

pub fn warn_bridge_server_error(tool: &str, context_id: &str, status: u16, reason: &Reason) {
    eprintln!("{}", bridge_warning_line(topics_server_core::js::now_ms(), tool, context_id, status, reason));
}

// ---- lib/http-log.ts ----

pub const SLOW_MS: f64 = 200.0;

pub fn is_quiet_route(pathname: &str) -> bool {
    let viewers = pathname
        .strip_prefix("/api/browsers/")
        .and_then(|rest| rest.strip_suffix("/viewers"))
        .is_some_and(|id| !id.is_empty() && !id.contains('/'));
    viewers
        || pathname == "/api/system/presence"
        || pathname.strip_prefix("/api/claude-hooks").is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

pub fn should_log_http(pathname: &str, status: u16, duration_ms: f64) -> bool {
    !is_quiet_route(pathname) || status >= 400 || duration_ms > SLOW_MS
}

pub fn format_http_line(now_ms: i64, method: &str, pathname: &str, status: u16, duration_ms: f64) -> String {
    let mark = if status >= 500 { "❌" } else if status >= 400 { "⚠️" } else { "✓" };
    format!(
        "{} [HTTP] {mark} {method} {pathname} {status} {}ms",
        topics_server_core::js::iso_time(now_ms),
        topics_server_core::js::number(duration_ms)
    )
}

pub fn http_log_line(now_ms: i64, method: &str, pathname: &str, status: u16, duration_ms: f64) -> Option<String> {
    should_log_http(pathname, status, duration_ms).then(|| format_http_line(now_ms, method, pathname, status, duration_ms))
}

// ---- lib/muted-projects.ts, lib/tab-close-policy.ts ----

fn settings_value(db: &Connection) -> Option<Value> {
    let raw: String = db.query_row("SELECT value FROM ui_state WHERE key = 'settings'", [], |r| r.get(0)).ok()?;
    serde_json::from_str(&raw).ok()
}

/// `AppSettings.mutedProjects`; anything malformed is an empty list.
pub fn read_muted_projects(db: &Connection) -> Vec<String> {
    settings_value(db)
        .and_then(|v| v.get("mutedProjects")?.as_array().cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(|p| p.as_str().filter(|p| !p.is_empty()).map(str::to_string))
        .collect()
}

/// The `closeArchives` option: off unless it is exactly `true`.
pub fn tab_close_archives(db: &Connection) -> bool {
    settings_value(db).is_some_and(|v| v.get("closeArchives") == Some(&Value::Bool(true)))
}

// ---- lib/websocket-options.ts ----

pub const WS_MAX_PAYLOAD_LENGTH: usize = 1024 * 1024;
pub const WS_PER_MESSAGE_DEFLATE: bool = true;

// ---- lib/route-fault.ts ----

#[derive(Debug, Clone, PartialEq)]
pub struct RouteFault {
    pub delay_ms: f64,
    pub path_prefix: String,
}

/// Armed only in the test server (`TOPICS_E2E=1`) with a positive delay.
pub fn read_route_fault(env: impl Fn(&str) -> Option<String>) -> Option<RouteFault> {
    if env("TOPICS_E2E").as_deref() != Some("1") {
        return None;
    }
    let delay_ms = js::number_of(&env("TOPICS_ROTTE_FAULT_MS")?);
    if !delay_ms.is_finite() || delay_ms <= 0.0 {
        return None;
    }
    let path_prefix = env("TOPICS_ROTTE_FAULT_PATH").filter(|p| !p.is_empty()).unwrap_or_else(|| "/api/topics".into());
    Some(RouteFault { delay_ms, path_prefix })
}

static ARMED: LazyLock<RwLock<Option<RouteFault>>> =
    LazyLock::new(|| RwLock::new(read_route_fault(|name| std::env::var(name).ok())));

pub fn current_route_fault() -> Option<RouteFault> {
    ARMED.read().unwrap_or_else(|e| e.into_inner()).clone()
}

/// Arms or disarms hot; only the test route calls it.
pub fn set_route_fault(fault: Option<RouteFault>) {
    *ARMED.write().unwrap_or_else(|e| e.into_inner()) = fault;
}

pub async fn apply_route_fault(pathname: &str, fault: Option<&RouteFault>) {
    if let Some(fault) = fault.filter(|f| pathname.starts_with(&f.path_prefix)) {
        tokio::time::sleep(Duration::from_millis(fault.delay_ms.min(u32::MAX as f64) as u64)).await;
    }
}
