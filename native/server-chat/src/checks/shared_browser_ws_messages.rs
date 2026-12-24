//! `shared/browser-ws-messages.ts` (and the field schema it embeds): the frames
//! of `/ws/browser`, validated as Bun validates them. Unknown keys are dropped,
//! keys leave in the order of the schema, every issue reads `Invalid input`.

use serde_json::{Map, Value};

use super::util::js_head;

pub const NATIVE_EXECUTOR_PARAM: &str = "executor";
pub const NATIVE_HOST_PARAM: &str = "host";

enum Kind {
    Str,
    ShortStr(usize),
    Bool,
    Num,
    /// A number with a lower and an upper bound.
    Range(f64, f64),
    PosInt,
    NatInt,
    NonNegative,
    OneOf(&'static [&'static str]),
    Any,
    Object(&'static [Field]),
}

struct Field {
    name: &'static str,
    kind: Kind,
    optional: bool,
    nullable: bool,
}

const fn req(name: &'static str, kind: Kind) -> Field {
    Field { name, kind, optional: false, nullable: false }
}
const fn opt(name: &'static str, kind: Kind) -> Field {
    Field { name, kind, optional: true, nullable: false }
}
const fn maybe(name: &'static str, kind: Kind) -> Field {
    Field { name, kind, optional: true, nullable: true }
}

use Kind::*;

const ANCHOR: &[Field] = &[opt("id", Num), opt("fx", Num), opt("fy", Num), req("lx", Num), req("ly", Num), req("rx", Num), req("ry", Num), opt("main", Bool)];
const INPUT_PAYLOAD: &[Field] = &[
    opt("x", Num), opt("y", Num), opt("text", Str), opt("key", Str), opt("deltaX", Num), opt("deltaY", Num),
    opt("button", OneOf(&["left", "right", "middle"])), opt("node", Num), opt("scrollTop", Num), opt("scrollLeft", Num),
    opt("scrollSeq", Num), opt("scrollFrom", ShortStr(64)), opt("fx", Num), opt("fy", Num), opt("target", Num), opt("anchor", Object(ANCHOR)),
];
const FRAME_METADATA: &[Field] = &[req("timestamp", Num), opt("pageScaleFactor", Num), opt("deviceWidth", Num), opt("deviceHeight", Num)];
const REMOTE_FIELD: &[Field] = &[
    req("tag", Str), opt("type", Str), opt("inputMode", Str), opt("enterKeyHint", Str), opt("autoCapitalize", Str),
    opt("autoCorrect", Str), opt("spellCheck", Str), opt("disabled", Bool), opt("readOnly", Bool), opt("inForm", Bool),
];
const ENGINES: Kind = OneOf(&["native", "chromium"]);

macro_rules! fields {
    ($($field:expr),* $(,)?) => {{
        const FIELDS: &[Field] = &[$($field),*];
        FIELDS
    }};
}

/// The fields of a message after its `type`, or `None` for an unknown type.
fn schema(kind: &str) -> Option<&'static [Field]> {
    Some(match kind {
        "frame" => fields![req("data", Str), req("metadata", Object(FRAME_METADATA))],
        "input" => fields![req("action", OneOf(&["click", "type", "scroll", "mousemove", "keypress"])), req("payload", Object(INPUT_PAYLOAD))],
        "nav" => fields![
            req("url", Str), req("phase", OneOf(&["request", "response", "error", "history", "loading"])),
            opt("error", Str), opt("elapsedMs", Num), opt("canGoBack", Bool), opt("canGoForward", Bool),
        ],
        "agent_active" => fields![req("active", Bool), opt("action", Str)],
        "console" => fields![req("level", OneOf(&["log", "warn", "error"])), req("text", Str), opt("pageUrl", Str)],
        "take_control" | "viewport_request" | "host_away" | "host_ping" | "host_pong" | "focus_query" => &[],
        "resize" => fields![
            req("width", PosInt), req("height", PosInt), opt("deviceScaleFactor", Range(1.0, 3.0)),
            opt("driving", Bool), opt("layout", OneOf(&["own", "page"])),
        ],
        "download" => fields![req("filename", Str), req("href", Str), opt("size", Num), req("state", OneOf(&["started", "completed", "failed"]))],
        "set_engine" => fields![req("engine", ENGINES)],
        "engine" => fields![req("engine", ENGINES), opt("extensions", NatInt)],
        "set_stream" | "set_watching" | "set_native_host_sharing" => fields![req("active", Bool)],
        "viewers" => fields![req("count", NatInt)],
        "native_host_status" => fields![req("sharing", Bool), req("devices", NatInt), req("kbps", NonNegative), req("delayMs", NonNegative), opt("error", Str)],
        "host_share_state" => fields![req("sharing", Bool)],
        "set_render" => fields![req("mode", OneOf(&["video", "dom"]))],
        "render_mode" => fields![req("mode", OneOf(&["video", "dom"])), opt("host", OneOf(&["native"]))],
        "dom_event" => fields![req("event", Any)],
        "dom_event_chunk" => fields![req("id", Str), req("index", Num), req("total", Num), req("data", Str)],
        "focus_field" => fields![opt("field", Object(REMOTE_FIELD))],
        "webrtc_offer" | "webrtc_answer" => fields![req("sdp", Str), opt("stream", Str)],
        "webrtc_ice" => fields![req("candidate", Str), maybe("sdpMid", Str), maybe("sdpMLineIndex", Num), opt("stream", Str)],
        _ => return None,
    })
}

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn check(value: &Value, kind: &Kind, path: &str, issues: &mut Vec<String>) -> Value {
    let number = value.as_f64().filter(|n| n.is_finite());
    let integer = number.filter(|n| n.fract() == 0.0 && n.abs() <= MAX_SAFE_INTEGER);
    let ok = match kind {
        Str => value.is_string(),
        ShortStr(max) => value.as_str().is_some_and(|s| js_head(s, *max).len() == s.len()),
        Bool => value.is_boolean(),
        Num => number.is_some(),
        Range(lo, hi) => number.is_some_and(|n| n >= *lo && n <= *hi),
        PosInt => integer.is_some_and(|n| n > 0.0),
        NatInt => integer.is_some_and(|n| n >= 0.0),
        NonNegative => number.is_some_and(|n| n >= 0.0),
        OneOf(words) => value.as_str().is_some_and(|s| words.contains(&s)),
        Any => true,
        Object(fields) => match value.as_object() {
            Some(map) => return Value::Object(object(map, fields, path, issues)),
            None => false,
        },
    };
    if !ok {
        issues.push(format!("{path}: Invalid input"));
    }
    value.clone()
}

fn object(map: &Map<String, Value>, fields: &[Field], path: &str, issues: &mut Vec<String>) -> Map<String, Value> {
    let mut out = Map::new();
    for field in fields {
        let at = if path.is_empty() { field.name.to_string() } else { format!("{path}.{}", field.name) };
        match map.get(field.name) {
            None if field.optional => {}
            None => issues.push(format!("{at}: Invalid input")),
            Some(Value::Null) if field.nullable => {
                out.insert(field.name.into(), Value::Null);
            }
            Some(value) => {
                let checked = check(value, &field.kind, &at, issues);
                out.insert(field.name.into(), checked);
            }
        }
    }
    out
}

/// The payload of an `input` message alone (`inputPayloadSchema`).
pub fn parse_input_payload(value: &Value) -> Result<Value, String> {
    let mut issues = Vec::new();
    let out = check(value, &Object(INPUT_PAYLOAD), "", &mut issues);
    if issues.is_empty() {
        Ok(out)
    } else {
        Err(issues.join("; "))
    }
}

pub fn parse_browser_ws_message(value: &Value) -> Result<Value, String> {
    let Some(map) = value.as_object() else { return Err("<root>: Invalid input".into()) };
    let kind = map.get("type").and_then(Value::as_str).unwrap_or_default();
    let Some(fields) = schema(kind) else { return Err("type: Invalid input".into()) };
    let mut issues = Vec::new();
    let mut out = Map::new();
    out.insert("type".into(), kind.into());
    out.extend(object(map, fields, "", &mut issues));
    if issues.is_empty() {
        Ok(Value::Object(out))
    } else {
        Err(issues.join("; "))
    }
}
