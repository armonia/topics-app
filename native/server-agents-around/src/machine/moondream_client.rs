//! `server/integrations/moondream-client.ts`: the vision fallback of the browser
//! tools, with a budget of calls per context. The HTTP call is a port.
//!
//! `Err` of the two calls is where the Bun function throws.

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::{json, Value};

use super::code_points::head_units;
use super::{js_space, js_trim, Env};
use crate::ports::VisionTransport;

const DEFAULT_MAX_CALLS_PER_TASK: f64 = 20.0;
/// Ceiling on vision text returned to the agent.
pub const VISION_TEXT_MAX_CHARS: usize = 2000;

fn max_calls_per_task(env: &Env) -> u64 {
    let parsed = env("MOONDREAM_MAX_CALLS_PER_TASK").map(|raw| js_number(&raw)).unwrap_or(f64::NAN);
    if parsed.is_finite() && parsed > 0.0 { parsed.floor() as u64 } else { DEFAULT_MAX_CALLS_PER_TASK as u64 }
}

/// `Number(text)` for what an environment variable can hold.
fn js_number(text: &str) -> f64 {
    let t = js_trim(text);
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some(digits) = t.strip_prefix(prefix).or_else(|| t.strip_prefix(&prefix.to_ascii_uppercase())) {
            return u64::from_str_radix(digits, radix).map(|n| n as f64).unwrap_or(f64::NAN);
        }
    }
    if t.chars().all(|c| c.is_ascii_digit() || "+-.eE".contains(c)) { t.parse().unwrap_or(f64::NAN) } else { f64::NAN }
}

fn auth_status(status: u16) -> bool {
    status == 401 || status == 403
}

/// What the agent needs to read when the provider answers with an error.
pub fn vision_api_error_message(status: u16, tool: &str) -> String {
    if auth_status(status) {
        return format!(
            "Vision unavailable: the vision provider rejected MOONDREAM_API_KEY (HTTP {status}). \
             This is a configuration error, not a transient one - retrying {tool} will fail the same way. \
             Set a valid key in .env (or Settings) and restart the server. \
             Meanwhile read the page with browser_get_text / browser_observe, or capture it with browser_screenshot."
        );
    }
    if status == 429 {
        return format!("Vision rate-limited by the provider (HTTP 429) on {tool}. Wait before retrying, or read the page with browser_get_text / browser_observe.");
    }
    format!("Moondream API error: HTTP {status}")
}

fn words(text: &str) -> Vec<&str> {
    text.split(js_space).filter(|w| !w.is_empty()).collect()
}

/// Collapses a unit of 1..10 words repeated 4 times or more into 3 copies.
fn collapse_word_grams(text: String) -> String {
    const MAX_UNIT: usize = 10;
    let all = words(&text);
    if all.len() < 8 {
        return text;
    }
    let mut out: Vec<&str> = Vec::new();
    let mut i = 0;
    'word: while i < all.len() {
        // Smallest unit first: the minimal repeating token.
        for u in 1..=MAX_UNIT.min((all.len() - i) / 2) {
            let unit = &all[i..i + u];
            let mut reps = 1;
            while i + (reps + 1) * u <= all.len() && &all[i + reps * u..i + (reps + 1) * u] == unit {
                reps += 1;
            }
            if reps >= 4 {
                for _ in 0..3 {
                    out.extend_from_slice(unit);
                }
                i += reps * u;
                continue 'word;
            }
        }
        out.push(all[i]);
        i += 1;
    }
    out.join(" ")
}

/// At most 2 copies of a repeated line, then the word n-grams.
fn collapse_repeats(text: &str) -> String {
    let mut out: Vec<&str> = Vec::new();
    let mut prev: Option<&str> = None;
    let mut run = 0;
    let lines: Vec<&str> = text.split('\n').collect();
    for (i, line) in lines.iter().enumerate() {
        // `\r?\n`: the carriage return belongs to the separator.
        let line = if i + 1 < lines.len() { line.strip_suffix('\r').unwrap_or(line) } else { line };
        if prev == Some(line) {
            run += 1;
            if run < 2 {
                out.push(line);
            }
        } else {
            prev = Some(line);
            run = 0;
            out.push(line);
        }
    }
    collapse_word_grams(out.join("\n"))
}

/// De-loops and caps vision text before it reaches the agent.
pub fn clamp_vision_text(raw: &str, max_chars: usize) -> String {
    let trimmed = js_trim(raw);
    if trimmed.is_empty() {
        return String::new();
    }
    let text = collapse_repeats(head_units(trimmed, 40_000));
    if text.encode_utf16().count() > max_chars {
        return format!("{}…[truncated]", head_units(&text, max_chars).trim_end_matches(js_space));
    }
    text
}

#[derive(Default)]
pub struct Viewport {
    pub width: f64,
    pub height: f64,
}

#[derive(Default)]
pub struct Moondream {
    counter: Mutex<HashMap<String, u64>>,
}

impl Moondream {
    fn counter(&self) -> std::sync::MutexGuard<'_, HashMap<String, u64>> {
        self.counter.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn reset_counter(&self, context_id: &str) {
        self.counter().remove(context_id);
    }

    /// Charges one call BEFORE the request, so a retry loop cannot spend the
    /// budget twice. `Err` is the calls already used.
    fn charge(&self, context_id: &str, max: u64) -> Result<u64, u64> {
        let mut counter = self.counter();
        let used = counter.get(context_id).copied().unwrap_or(0);
        if used >= max {
            return Err(used);
        }
        counter.insert(context_id.to_owned(), used + 1);
        Ok(used + 1)
    }

    /// A rejected key bought no vision.
    fn refund(&self, context_id: &str) {
        if let Some(used) = self.counter().get_mut(context_id) {
            *used = used.saturating_sub(1);
        }
    }

    /// The reply of the provider, or the error answer for the agent.
    fn call(&self, transport: &dyn VisionTransport, context_id: &str, endpoint: &str, key: &str, body: Value, timeout_ms: u64, tool: &str) -> Result<String, Value> {
        let url = format!("https://api.moondream.ai/v1/{endpoint}");
        let headers = [("Content-Type", "application/json"), ("X-Moondream-Auth", key)];
        let reply = transport
            .post(&url, &headers, &body.to_string(), timeout_ms)
            .map_err(|msg| json!({ "error": format!("Moondream network error: {msg}"), "details": {} }))?;
        if !(200..300).contains(&reply.status) {
            if auth_status(reply.status) {
                self.refund(context_id);
            }
            return Err(json!({ "error": vision_api_error_message(reply.status, tool), "details": reply.body }));
        }
        Ok(reply.body)
    }

    /// `browser_point`: viewport pixels of what `description` names.
    pub fn point_object(&self, transport: &dyn VisionTransport, env: &Env, context_id: &str, image_base64: &str, description: &str, viewport: &Viewport, mime: Option<&str>) -> Result<Value, String> {
        let sized = |n: f64| n.is_finite() && n > 0.0;
        if !sized(viewport.width) || !sized(viewport.height) {
            return Ok(json!({ "error": "Invalid viewport: width/height must be finite positive numbers.", "details": { "width": viewport.width, "height": viewport.height } }));
        }
        let Some(key) = env("MOONDREAM_API_KEY").filter(|k| !k.is_empty()) else {
            return Ok(json!({ "error": "Vision fallback unavailable: MOONDREAM_API_KEY not set. Set it in .env to enable browser_point tool." }));
        };
        let max = max_calls_per_task(env);
        let used = match self.charge(context_id, max) {
            Ok(used) => used,
            Err(used) => return Ok(json!({ "error": format!("Vision fallback budget exceeded: used {used}/{max} calls for context \"{context_id}\". Counter resets when the BrowserContext is destroyed.") })),
        };
        let image_url = format!("data:{};base64,{image_base64}", mime.unwrap_or("image/jpeg"));
        let body = json!({ "image_url": image_url, "object": description });
        let text = match self.call(transport, context_id, "point", &key, body, 15_000, "browser_point") {
            Ok(text) => text,
            Err(answer) => return Ok(answer),
        };
        let parsed: Value = match serde_json::from_str(&text) {
            Ok(parsed) => parsed,
            Err(e) => return Ok(json!({ "error": format!("Moondream response parse error: {e}"), "details": {} })),
        };
        if parsed.is_null() {
            return Err("TypeError: null is not an object (evaluating 'parsed.points')".into());
        }
        let Some(points) = parsed.get("points").and_then(Value::as_array) else {
            return Ok(json!({ "error": "Moondream response shape invalid: missing points array", "details": parsed }));
        };
        let scaled: Vec<Value> = points
            .iter()
            .filter_map(|p| Some((p.get("x")?.as_f64()?, p.get("y")?.as_f64()?)))
            .map(|(x, y)| json!({ "x": js_round(x * viewport.width), "y": js_round(y * viewport.height) }))
            .collect();
        Ok(json!({ "points": scaled, "callsRemaining": max - used }))
    }

    /// `browser_read_screen`: a question about the screenshot, or a caption.
    pub fn describe_image(&self, transport: &dyn VisionTransport, env: &Env, context_id: &str, image_base64: &str, question: Option<&str>, length: Option<&str>, mime: Option<&str>) -> Result<Value, String> {
        let Some(key) = env("MOONDREAM_API_KEY").filter(|k| !k.is_empty()) else {
            return Ok(json!({ "error": "Vision unavailable: MOONDREAM_API_KEY not set. Set it in .env to enable browser_read_screen. Meanwhile read the page with browser_get_text / browser_observe, or capture it with browser_screenshot." }));
        };
        let max = max_calls_per_task(env);
        let used = match self.charge(context_id, max) {
            Ok(used) => used,
            Err(used) => return Ok(json!({ "error": format!("Vision budget exceeded: used {used}/{max} calls for context \"{context_id}\". Counter resets when the BrowserContext is destroyed.") })),
        };
        let image_url = format!("data:{};base64,{image_base64}", mime.unwrap_or("image/jpeg"));
        let question = question.filter(|q| !js_trim(q).is_empty());
        let (endpoint, field, body) = match question {
            Some(q) => ("query", "answer", json!({ "image_url": image_url, "question": q })),
            None => ("caption", "caption", json!({ "image_url": image_url, "length": length.unwrap_or("normal") })),
        };
        let reply = match self.call(transport, context_id, endpoint, &key, body, 30_000, "browser_read_screen") {
            Ok(reply) => reply,
            Err(answer) => return Ok(answer),
        };
        let parsed: Value = match serde_json::from_str::<Value>(&reply) {
            Ok(parsed) if !parsed.is_null() => parsed,
            Ok(_) => return Ok(json!({ "error": format!("Moondream response parse error: null is not an object (evaluating 'parsed.{field}')"), "details": {} })),
            Err(e) => return Ok(json!({ "error": format!("Moondream response parse error: {e}"), "details": {} })),
        };
        let raw = match parsed.get(field) {
            None | Some(Value::Null) | Some(Value::Bool(false)) => "",
            Some(Value::String(s)) => s,
            Some(Value::Number(n)) if n.as_f64() == Some(0.0) => "",
            Some(_) => return Err("TypeError: (raw || \"\").trim is not a function".into()),
        };
        Ok(json!({ "text": clamp_vision_text(raw, VISION_TEXT_MAX_CHARS), "callsRemaining": max - used }))
    }
}

/// `Math.round`, printed as JavaScript prints an integer.
fn js_round(n: f64) -> Value {
    let r = (n + 0.5).floor();
    if r.abs() < 9e15 { Value::from(r as i64) } else { Value::from(r) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ports::VisionReply;

    struct Status(u16);
    impl VisionTransport for Status {
        fn post(&self, _: &str, _: &[(&str, &str)], _: &str, _: u64) -> Result<VisionReply, String> {
            Ok(VisionReply { status: self.0, body: "{\"caption\":\"ok\"}".into() })
        }
    }

    #[test]
    fn a_refused_key_is_not_charged_and_another_failure_is() {
        let env = |k: &str| match k {
            "MOONDREAM_API_KEY" => Some("k".to_owned()),
            "MOONDREAM_MAX_CALLS_PER_TASK" => Some("1".to_owned()),
            _ => None,
        };
        let client = Moondream::default();
        let ask = |status| client.describe_image(&Status(status), &env, "c", "x", None, None, None).unwrap();
        for _ in 0..3 {
            assert!(ask(401)["error"].as_str().unwrap().contains("rejected MOONDREAM_API_KEY (HTTP 401)"));
        }
        assert_eq!(ask(500)["error"], "Moondream API error: HTTP 500");
        assert!(ask(200)["error"].as_str().unwrap().contains("budget exceeded: used 1/1"));
        client.reset_counter("c");
        assert_eq!(ask(200)["text"], "ok");
    }

    #[test]
    fn looping_and_oversized_text_is_bounded() {
        assert_eq!(clamp_vision_text("  short answer ", 2000), "short answer");
        assert_eq!(clamp_vision_text("   ", 2000), "");
        assert_eq!(clamp_vision_text(&"the ".repeat(200), 2000), "the the the");
        assert_eq!(clamp_vision_text(&"same line\n".repeat(200), 2000), "same line\nsame line");
        let long: String = (0..2000).map(|i| format!("w{i} ")).collect();
        assert!(clamp_vision_text(&long, 2000).ends_with("…[truncated]"));
    }
}
