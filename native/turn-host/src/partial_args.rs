//! The one argument worth showing on a tool row while the model still writes the
//! call: the command, the file, the address. Port of `partial-tool-input.ts` as
//! the server's loop uses it (`open: true`), with the pace of both signs a call
//! being written gives: its argument so far, and that it is alive.

use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

/// `PARTIAL_ARGS_EMIT_MS`: how often a call being written is looked at.
const ARGS_EVERY: Duration = Duration::from_millis(50);
/// `PARTIAL_ARGS_CHARS_PER_MS`: every look sends the whole argument again, so a
/// long one is looked at less often and the wire carries 20 KB/s at most.
const ARGS_CHARS_PER_MS: usize = 20;
/// `ACTIVITY_EVERY_MS`: how often it says it is alive; one line per fragment would be thousands.
const ACTIVITY_EVERY: Duration = Duration::from_millis(500);
/// Primary input fields, in priority order.
const KEYS: [&str; 8] = ["file_path", "filePath", "path", "command", "cmd", "url", "pattern", "query"];

/// `extractPrimaryToolArg` with `open`: the first primary field of a cut JSON, its value possibly still being written.
fn primary(raw: &str) -> Option<(&'static str, String)> {
    static FIELDS: OnceLock<Vec<Regex>> = OnceLock::new();
    let fields = FIELDS.get_or_init(|| KEYS.iter().map(|k| Regex::new(&format!(r#""{k}"\s*:\s*"((?:[^"\\]|\\.)*)(")?"#)).unwrap()).collect());
    KEYS.iter().zip(fields).find_map(|(key, field)| {
        let found = field.captures(raw)?;
        let (mut value, closed) = (found.get(1)?.as_str(), found.get(2).is_some());
        if !closed {
            // An escape cut before its four digits waits for the rest, or the row would show a backslash the command does not have.
            if let Some(at) = value.rfind("\\u").filter(|at| value.len() - at < 6 && !escaped(value, *at)) {
                value = &value[..at];
            }
            if value.is_empty() {
                return None;
            }
        }
        let text = crate::json_text::parse(&format!("\"{value}\"")).ok().and_then(|v| v.as_str().map(str::to_string));
        Some((*key, text.unwrap_or_else(|| value.to_string())))
    })
}

/// Is the backslash at `at` itself escaped by the ones before it?
fn escaped(s: &str, at: usize) -> bool {
    s[..at].bytes().rev().take_while(|b| *b == b'\\').count() % 2 == 1
}

#[derive(Default)]
struct Written {
    alive_at: Option<Instant>,
    looked_at: Option<Instant>,
    shown: Option<String>,
}

/// The calls of one round while the model writes them.
#[derive(Default)]
pub struct BeingWritten(HashMap<String, Written>);

impl BeingWritten {
    /// What the journal says when a fragment of call `id` lands at `now`; `raw` is its input so far.
    pub fn fragment(&mut self, id: &str, raw: &str, now: Instant) -> Vec<Value> {
        let due = |last: Option<Instant>, every: Duration| last.is_none_or(|t| now - t >= every);
        let call = self.0.entry(id.to_string()).or_default();
        let mut out = Vec::new();
        if due(call.alive_at, ACTIVITY_EVERY) {
            call.alive_at = Some(now);
            out.push(json!({"e":"tool_activity","id":id}));
        }
        let shown = call.shown.as_ref().map_or(0, String::len);
        if due(call.looked_at, ARGS_EVERY.max(Duration::from_millis((shown / ARGS_CHARS_PER_MS) as u64))) {
            call.looked_at = Some(now);
            if let Some((key, value)) = primary(raw).filter(|(_, v)| call.shown.as_ref() != Some(v)) {
                out.push(json!({"e":"tool_args","id":id,"args":{key:value.as_str()},"partial":true}));
                call.shown = Some(value);
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_open_value_counts_up_to_its_last_whole_character() {
        let got = |raw: &str| primary(raw).map(|(k, v)| format!("{k}={v}"));
        assert_eq!(got(r#"{"command": "echo \"a\" \u00e8"#).as_deref(), Some("command=echo \"a\" è"));
        assert_eq!(got(r#"{"command": "echo \u00"#).as_deref(), Some("command=echo "));
        assert_eq!(got(r#"{"command": "a\"#).as_deref(), Some("command=a"));
        assert_eq!(got(r#"{"command": "a \\u00"#).as_deref(), Some("command=a \\u00"));
        // The file comes before the text it is given, whatever the order they are written in.
        assert_eq!(got(r#"{"query":"x","path":"b.txt","con"#).as_deref(), Some("path=b.txt"));
        assert_eq!(got(r#"{"command": ""#), None);
        assert_eq!(got(r#"{"comm"#), None);
    }

    #[test]
    fn a_fragment_right_after_another_says_nothing_new() {
        let mut calls = BeingWritten::default();
        // The clock is the test's own: a slow machine does not move it.
        let start = Instant::now();
        let after = |wait: Duration| start + wait;
        let tick = Duration::from_millis(1);
        assert_eq!(calls.fragment("t", r#"{"command":"a"#, start).len(), 2);
        assert!(calls.fragment("t", r#"{"command":"ab"#, start).is_empty());
        assert!(calls.fragment("t", r#"{"command":"ab"#, after(ARGS_EVERY - tick)).is_empty());
        assert_eq!(calls.fragment("other", r#"{"#, start), vec![json!({"e":"tool_activity","id":"other"})]);
        // Each sign comes back at its own pace.
        let args = json!({"e":"tool_args","id":"t","args":{"command":"ab"},"partial":true});
        assert_eq!(calls.fragment("t", r#"{"command":"ab"#, after(ARGS_EVERY)), vec![args]);
        assert!(calls.fragment("t", r#"{"command":"ab"#, after(ACTIVITY_EVERY - tick)).is_empty());
        assert_eq!(calls.fragment("t", r#"{"command":"ab"#, after(ACTIVITY_EVERY)), vec![json!({"e":"tool_activity","id":"t"})]);
    }
}
