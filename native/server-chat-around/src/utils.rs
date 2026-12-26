//! `server/utils.ts`: what the application context does itself. The factories it
//! only assembles (message reads and writes, branches, streams, stores) belong
//! to other parts of the server.
//!
//! Writers: `topics` writes `topics`, `topic_links`, `topic_context_files`,
//! `topic_pinned_messages`, `topic_disabled_sources`; `store` writes `unread`
//! and `messages.content`. Each takes the connection of [`topics_server_core::Db::write`],
//! which refuses them until the slice declares those tables.

pub mod fanout;
pub mod paths;
pub mod store;
pub mod topics;

use std::path::{Path, PathBuf};

use serde_json::{Map, Value};
use unicode_normalization::UnicodeNormalization;

/// The folders `createAppContext` derives from the state and data roots.
#[derive(Debug, Clone)]
pub struct Roots {
    /// `STATE_DIR/uploads`.
    pub uploads: PathBuf,
    /// The context files folder of this instance.
    pub context: PathBuf,
    /// `appDataRoots()`: the live app data root and `~/.topics`.
    pub app_data: Vec<PathBuf>,
    /// Transcripts written before SQLite.
    pub sessions: PathBuf,
    pub home: PathBuf,
}

impl Roots {
    /// `sessions_override` is `SESSIONS_DIR`.
    pub fn new(state_dir: &Path, context: PathBuf, app_data_dir: PathBuf, topics_home: PathBuf, home: PathBuf, sessions_override: Option<PathBuf>) -> Self {
        let sessions = sessions_override.unwrap_or_else(|| PathBuf::from(format!("{}/agents/main/sessions", app_data_dir.display())));
        let mut app_data = vec![app_data_dir];
        if !app_data.contains(&topics_home) {
            app_data.push(topics_home);
        }
        Self { uploads: state_dir.join("uploads"), context, app_data, sessions, home }
    }
}

/// `timingSafeEqualStr`: no early exit on the first different byte.
pub fn timing_safe_equal(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    a.len() == b.len() && std::hint::black_box(a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y))) == 0
}

/// `slugify`.
pub fn slugify(name: &str) -> String {
    let mut out = String::new();
    let mut gap = false;
    for c in name.to_lowercase().nfd().filter(|c| !('\u{300}'..='\u{36f}').contains(c)) {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if gap {
                out.push('-');
            }
            gap = false;
            out.push(c);
        } else {
            gap = true;
        }
    }
    if gap {
        out.push('-');
    }
    let out = out.strip_prefix('-').unwrap_or(&out);
    out.strip_suffix('-').unwrap_or(out).to_owned()
}

/// `decodeURIComponent`; `None` where JavaScript throws `URIError`.
fn decode_uri_component(text: &str) -> Option<String> {
    let mut bytes = text.bytes();
    let mut out = Vec::with_capacity(text.len());
    while let Some(byte) = bytes.next() {
        if byte != b'%' {
            out.push(byte);
            continue;
        }
        let high = char::from(bytes.next()?).to_digit(16)?;
        let low = char::from(bytes.next()?).to_digit(16)?;
        out.push((high * 16 + low) as u8);
    }
    String::from_utf8(out).ok()
}

/// `matchRoute`: the parameters of `pattern` in `pathname`. `Err` where Bun throws.
pub fn match_route(pathname: &str, pattern: &str) -> Result<Option<Map<String, Value>>, crate::api::ApiError> {
    let pattern: Vec<&str> = pattern.split('/').collect();
    let path: Vec<&str> = pathname.split('/').collect();
    if pattern.len() != path.len() {
        return Ok(None);
    }
    let mut params = Map::new();
    for (expected, part) in pattern.iter().zip(&path) {
        if let Some(name) = expected.strip_prefix(':') {
            let value = decode_uri_component(part).ok_or_else(|| crate::api::ApiError("URI error".into()))?;
            params.insert(name.to_owned(), Value::String(value));
        } else if expected != part {
            return Ok(None);
        }
    }
    Ok(Some(params))
}

/// The body of `errorResponse`. Without details it is `Reply::error` of the core.
pub fn error_body(message: &str, details: Option<Value>) -> String {
    let mut body = Map::new();
    body.insert("error".into(), Value::from(message));
    if let Some(details) = details {
        body.insert("details".into(), details);
    }
    topics_server_core::js::stringify(&Value::Object(body))
}

/// `readJSON`: `null` for a body that is not JSON.
pub fn read_json(body: &[u8]) -> Value {
    let body = body.strip_prefix(b"\xef\xbb\xbf").unwrap_or(body);
    serde_json::from_slice(body).unwrap_or(Value::Null)
}

/// `ALLOWED_UPLOAD_MIMES`.
pub const ALLOWED_UPLOAD_MIMES: [&str; 26] = [
    "text/plain", "text/markdown", "text/csv", "text/html", "text/css", "text/javascript",
    "application/json", "application/xml", "application/pdf", "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml",
    "audio/mpeg", "audio/wav", "audio/ogg", "audio/mp4", "audio/webm",
    "video/webm", "video/mp4", "video/quicktime",
];

/// `logRequest`: the line to print, and the card action recorded.
pub fn log_request(ports: &dyn crate::ports::RequestLogPorts, method: &str, path: &str, status: u16, start_ms: i64, now_ms: i64) {
    if let Some(line) = ports.http_log_line(now_ms, method, path, status, now_ms - start_ms) {
        println!("{line}");
    }
    if path.starts_with("/api/boards/") || path.starts_with("/api/all-boards/tasks/") {
        ports.record_card_request(method, path, status, now_ms);
    }
}

/// JavaScript truthiness of a JSON value.
pub(crate) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_secret_compare_and_a_slug() {
        assert!(timing_safe_equal("abc", "abc"));
        assert!(!timing_safe_equal("abc", "abd") && !timing_safe_equal("abc", "ab"));
        assert_eq!(slugify("  Città — Nuova!  "), "citta-nuova");
        assert_eq!(slugify("!!!"), "");
    }
}
