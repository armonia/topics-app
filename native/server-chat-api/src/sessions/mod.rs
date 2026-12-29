//! The session routes: history, fork, edit, move, coordinator, session control,
//! abort and commands. Each handler answers `None` for a path or method that is
//! not its own.

use axum::body::{Body, Bytes};
use axum::response::Response;
use axum::routing::post;
use axum::Router;
use serde_json::{json, Map, Value};
use topics_server_core::{js, paths, Ctx, Reply};

pub mod abort;
pub mod chat_move;
pub mod commands;
pub mod edit;
pub mod fork;
pub mod history;
pub mod history_prompts;
pub mod orchestrator;
pub mod peers;
pub mod session_control;

/// The `ctx.json` or `errorResponse` of a handler.
#[derive(Debug, Clone, PartialEq)]
pub struct Answer {
    pub status: u16,
    pub body: Value,
}

impl Answer {
    pub fn ok(body: Value) -> Self {
        Self { status: 200, body }
    }

    pub fn status(status: u16, body: Value) -> Self {
        Self { status, body }
    }

    pub fn error(status: u16, message: &str) -> Self {
        Self::status(status, json!({ "error": message }))
    }

    pub fn coded(status: u16, message: &str, code: &str) -> Self {
        Self::status(status, json!({ "error": message, "code": code }))
    }

    pub fn into_response(self) -> Response {
        // Not `json_status`: it copies the body, and a chat's history is megabytes.
        Reply::json_value(self.status, &self.body)
    }
}

/// `crypto.randomUUID()`: version 4.
pub(crate) fn new_uuid() -> String {
    let mut bytes = [0u8; 16];
    if getrandom::fill(&mut bytes).is_err() {
        // No entropy source: the clock, so that two ids still differ.
        bytes = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0).to_le_bytes();
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    [0..8, 8..12, 12..16, 16..20, 20..32].into_iter().filter_map(|r| hex.get(r)).collect::<Vec<_>>().join("-")
}

// ------------------------------------------------------- JavaScript values ---

/// `!!value`.
pub(crate) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// `String(value)`.
pub(crate) fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => js::number(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(|v| if v.is_null() { String::new() } else { js_string(v) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

fn is_js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// `String.prototype.trim`.
pub(crate) fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// `Number(value)`.
pub(crate) fn js_number(value: &Value) -> f64 {
    match value {
        Value::Null => 0.0,
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => number_of_text(s),
        Value::Array(_) => number_of_text(&js_string(value)),
        Value::Object(_) => f64::NAN,
    }
}

fn number_of_text(text: &str) -> f64 {
    let t = js_trim(text);
    if t.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some(digits) = t.get(..2).filter(|h| h.eq_ignore_ascii_case(prefix)).and_then(|_| t.get(2..)) {
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
                return f64::NAN;
            }
            return digits.chars().fold(0.0, |n, c| n * f64::from(radix) + f64::from(c.to_digit(radix).unwrap_or(0)));
        }
    }
    let unsigned = t.strip_prefix(['+', '-']).unwrap_or(t);
    if unsigned == "Infinity" {
        return if t.starts_with('-') { f64::NEG_INFINITY } else { f64::INFINITY };
    }
    // Rust also reads "inf" and "nan", JavaScript does not.
    if unsigned.chars().any(|c| !(c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-'))) {
        return f64::NAN;
    }
    t.parse().unwrap_or(f64::NAN)
}

/// `decodeURIComponent`; `None` where it throws.
pub(crate) fn decode_uri_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = text.get(i + 1..i + 3).filter(|h| h.bytes().all(|b| b.is_ascii_hexdigit()))?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// `ctx.matchRoute`: the decoded parameters in order. A badly encoded one throws
/// in Bun and the server answers 500: that is the `Err`.
pub(crate) fn match_route(path: &str, pattern: &str) -> Result<Option<Vec<String>>, Answer> {
    let (want, got): (Vec<_>, Vec<_>) = (pattern.split('/').collect(), path.split('/').collect());
    if want.len() != got.len() {
        return Ok(None);
    }
    let mut params = Vec::new();
    for (w, g) in want.iter().zip(&got) {
        if w.starts_with(':') {
            params.push(decoded(g)?);
        } else if w != g {
            return Ok(None);
        }
    }
    Ok(Some(params))
}

pub(crate) fn decoded(text: &str) -> Result<String, Answer> {
    decode_uri_component(text).ok_or_else(|| Answer::error(500, "URI error"))
}

/// The first parameter of a route with one.
pub(crate) fn one_param(path: &str, pattern: &str) -> Result<Option<String>, Answer> {
    Ok(match_route(path, pattern)?.and_then(|p| p.into_iter().next()))
}

/// `ctx.readJSON`: `null` for a body that is not JSON.
pub fn read_json(body: &[u8]) -> Value {
    serde_json::from_slice(body).unwrap_or(Value::Null)
}

/// Adds `key` to an object; anything else is left as it is.
pub(crate) fn set(value: &mut Value, key: &str, field: Value) {
    if let Some(object) = value.as_object_mut() {
        object.insert(key.into(), field);
    }
}

pub(crate) fn text_of<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}

pub(crate) fn object(pairs: Vec<(&str, Option<Value>)>) -> Value {
    let mut map = Map::new();
    for (key, value) in pairs {
        if let Some(value) = value {
            map.insert(key.into(), value);
        }
    }
    Value::Object(map)
}

// ------------------------------------------------- routes answered from Ctx ---

/// `POST /api/open-project`: checks the folder and tells the windows to open it.
/// The frame to broadcast comes with the 200.
pub fn open_project(body: &[u8]) -> (Answer, Option<Value>) {
    let parsed: Value = match serde_json::from_slice(body) {
        Ok(v) => v,
        // Bun puts its parser's own words here; only the empty body's are reproduced.
        Err(_) if body.is_empty() => return (Answer::error(500, "Unexpected end of JSON input"), None),
        Err(_) => return (Answer::error(500, "JSON Parse error: Unable to parse JSON string"), None),
    };
    let Some(raw) = parsed.get("path").and_then(Value::as_str).filter(|p| !p.is_empty()) else {
        return (Answer::error(400, "path is required"), None);
    };
    let path = paths::text(&paths::resolve(raw));
    if !std::fs::metadata(&path).is_ok_and(|m| m.is_dir()) {
        return (Answer::error(404, "Directory does not exist"), None);
    }
    (Answer::ok(json!({ "ok": true, "projectPath": path })), Some(json!({ "type": "open-project", "projectPath": path })))
}

async fn open_project_route(ctx: Ctx, body: Bytes) -> axum::http::Response<Body> {
    let (answer, frame) = open_project(&body);
    if let Some(frame) = frame {
        ctx.events.publish(frame);
    }
    // Bun answers this 500 with `errorResponse`, which sets no `Cache-Control`.
    if answer.status == 500 {
        return Reply::error(500, answer.body["error"].as_str().unwrap_or_default());
    }
    answer.into_response()
}

/// The routes answered in full with [`Ctx`] alone. The others write tables or
/// need the turn state and the providers: they stay in Bun until the ports are wired.
pub fn router() -> Router<Ctx> {
    Router::new().route("/api/open-project", post(open_project_route))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_are_those_of_javascript() {
        for (value, expected) in [(json!(""), 0.0), (json!(" 10 "), 10.0), (json!("0x10"), 16.0), (json!(true), 1.0), (json!(["5"]), 5.0), (json!("1e3"), 1000.0)] {
            assert_eq!(js_number(&value), expected, "{value}");
        }
        for value in [json!("abc"), json!("inf"), json!("nan"), json!({}), json!("0x")] {
            assert!(js_number(&value).is_nan(), "{value}");
        }
    }

    #[test]
    fn a_badly_encoded_parameter_is_a_500() {
        assert_eq!(decode_uri_component("a%3Ab%C3%A8").as_deref(), Some("a:bè"));
        for bad in ["%", "%zz", "%C3"] {
            assert_eq!(decode_uri_component(bad), None);
        }
        assert_eq!(match_route("/api/x/%zz", "/api/x/:id").map_err(|a| a.status), Err(500));
        assert_eq!(match_route("/api/y/1", "/api/x/:id"), Ok(None));
    }

    #[test]
    fn open_project_broadcasts_only_an_existing_folder() {
        let here = std::env::temp_dir();
        let body = json!({ "path": here }).to_string();
        let (answer, frame) = open_project(body.as_bytes());
        assert_eq!(answer.status, 200);
        assert!(frame.is_some());
        for (body, status) in [(r#"{"path":"/nothing/here"}"#, 404), (r#"{"path":4}"#, 400), ("{}", 400), ("", 500)] {
            let (answer, frame) = open_project(body.as_bytes());
            assert_eq!((answer.status, frame), (status, None), "{body}");
        }
    }

    #[test]
    fn a_uuid_is_version_four() {
        let id = new_uuid();
        assert_eq!((id.len(), id.chars().nth(14)), (36, Some('4')));
        assert_ne!(id, new_uuid());
    }
}
