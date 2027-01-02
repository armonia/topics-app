//! The one argument worth showing on a tool row while the model still writes the
//! call: the command, the file, the address. Port of `partial-tool-input.ts` as
//! the server's loop uses it (`open: true`), with the pace of both signs a call
//! being written gives: its argument so far, and that it is alive. A call that
//! writes a file also shows the end of its text (CHAT-TOOL-19).

use regex::Regex;
use serde_json::{json, Map, Value};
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

/// `PARTIAL_BODY_CHARS`: how much of a file being written travels at each look.
const BODY_CHARS: usize = 2_000;

/// The end of a file's text, whole lines of it, and how many lines are above (`partialBody`).
fn tail_of(text: &str) -> (&str, usize) {
    let mut units = 0;
    let mut cut = text.len();
    for (at, c) in text.char_indices().rev() {
        units += c.len_utf16();
        if units > BODY_CHARS {
            break;
        }
        cut = at;
    }
    if cut == 0 {
        return (text, 0);
    }
    if let Some(line) = text[cut..].find('\n').filter(|line| cut + line + 1 < text.len()) {
        cut += line + 1;
    }
    (&text[cut..], text[..cut].matches('\n').count())
}

/// The value of the string that opens `rest`, up to its last whole character.
fn open_string(rest: &str) -> Option<String> {
    let end = rest.match_indices('"').map(|(at, _)| at).find(|at| !escaped(rest, *at)).unwrap_or(rest.len());
    let raw = &rest[..end];
    // An escape cut in two (`\`, `\u12`) waits for the rest of it.
    let text = (0..=5usize.min(raw.len()))
        .filter(|cut| raw.is_char_boundary(raw.len() - cut))
        .find_map(|cut| crate::json_text::parse(&format!("\"{}\"", &raw[..raw.len() - cut])).ok()?.as_str().map(str::to_string))?;
    // Half an emoji waits for its other half.
    Some(text.strip_suffix('\u{fffd}').map(str::to_string).unwrap_or(text))
}

/// `extractPartialToolArgs`: the primary field and, for a tool that writes a
/// file, the end of the text being written with `lines_above`, which says the
/// text is a piece and not the file.
fn partial_args(name: &str, raw: &str) -> Option<Map<String, Value>> {
    static BODY: OnceLock<[Regex; 2]> = OnceLock::new();
    let [write, edit] = BODY.get_or_init(|| ["content", "old|new"].map(|keys| Regex::new(&format!(r#""({keys})"\s*:\s*""#)).unwrap()));
    let mut args = Map::new();
    if let Some((key, value)) = primary(raw) {
        args.insert(key.into(), value.into());
    }
    let body = match name {
        "write_file" => Some(write),
        "edit_file" => Some(edit),
        _ => None,
    };
    // The last one is the one being written. A key inside a text cannot match: its quotes are escaped.
    if let Some(found) = body.and_then(|body| body.captures_iter(raw).last()) {
        if let Some(text) = open_string(&raw[found.get(0)?.end()..]).filter(|t| !t.is_empty()) {
            let (tail, above) = tail_of(&text);
            args.insert(found[1].to_string(), tail.into());
            args.insert("lines_above".into(), above.into());
        }
    }
    (!args.is_empty()).then_some(args)
}

/// Is the backslash at `at` itself escaped by the ones before it?
fn escaped(s: &str, at: usize) -> bool {
    s[..at].bytes().rev().take_while(|b| *b == b'\\').count() % 2 == 1
}

#[derive(Default)]
struct Written {
    alive_at: Option<Instant>,
    looked_at: Option<Instant>,
    shown: Option<Map<String, Value>>,
}

/// The calls of one round while the model writes them.
#[derive(Default)]
pub struct BeingWritten(HashMap<String, Written>);

impl BeingWritten {
    /// What the journal says when a fragment of call `id` to `name` lands at `now`; `raw` is its input so far.
    pub fn fragment(&mut self, id: &str, name: &str, raw: &str, now: Instant) -> Vec<Value> {
        let due = |last: Option<Instant>, every: Duration| last.is_none_or(|t| now - t >= every);
        let call = self.0.entry(id.to_string()).or_default();
        let mut out = Vec::new();
        if due(call.alive_at, ACTIVITY_EVERY) {
            call.alive_at = Some(now);
            out.push(json!({"e":"tool_activity","id":id}));
        }
        let shown: usize = call.shown.iter().flat_map(Map::values).filter_map(Value::as_str).map(str::len).sum();
        if due(call.looked_at, ARGS_EVERY.max(Duration::from_millis((shown / ARGS_CHARS_PER_MS) as u64))) {
            call.looked_at = Some(now);
            if let Some(args) = partial_args(name, raw).filter(|args| call.shown.as_ref() != Some(args)) {
                out.push(json!({"e":"tool_args","id":id,"args":args,"partial":true}));
                call.shown = Some(args);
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
    fn a_file_shows_the_end_of_its_text() {
        let got = |name: &str, raw: &str| Value::from(partial_args(name, raw));
        assert_eq!(got("write_file", r#"{"path":"a.ts","content":"one\ntw\"#), json!({"path":"a.ts","content":"one\ntw","lines_above":0}));
        assert_eq!(got("write_file", r#"{"path":"a.ts","content":""#), json!({"path":"a.ts"}));
        // The name comes with the text when the model writes the text first.
        assert_eq!(got("write_file", r#"{"content":"x \ud83c"#), json!({"content":"x ","lines_above":0}));
        // Of an edit, the side being written; a key quoted inside a text is text.
        assert_eq!(got("edit_file", r#"{"path":"a","old":"x","new":"say \"old\": \"y"#), json!({"path":"a","new":"say \"old\": \"y","lines_above":0}));
        // Any other tool shows its primary field alone.
        assert_eq!(got("comment", r#"{"path":"a","content":"x"#), json!({"path":"a"}));
        let long: String = (0..400).map(|n| format!("line {n}\\n")).collect();
        let shown = got("write_file", &format!(r#"{{"path":"a","content":"{long}"#));
        let tail = shown["content"].as_str().unwrap();
        assert!(tail.len() <= BODY_CHARS && tail.starts_with("line ") && tail.ends_with("line 399\n"));
        assert_eq!(shown["lines_above"].as_u64().unwrap() as usize + tail.lines().count(), 400);
    }

    #[test]
    fn a_fragment_right_after_another_says_nothing_new() {
        let mut calls = BeingWritten::default();
        // The clock is the test's own: a slow machine does not move it.
        let start = Instant::now();
        let after = |wait: Duration| start + wait;
        let tick = Duration::from_millis(1);
        assert_eq!(calls.fragment("t", "bash", r#"{"command":"a"#, start).len(), 2);
        assert!(calls.fragment("t", "bash", r#"{"command":"ab"#, start).is_empty());
        assert!(calls.fragment("t", "bash", r#"{"command":"ab"#, after(ARGS_EVERY - tick)).is_empty());
        assert_eq!(calls.fragment("other", "bash", r#"{"#, start), vec![json!({"e":"tool_activity","id":"other"})]);
        // Each sign comes back at its own pace.
        let args = json!({"e":"tool_args","id":"t","args":{"command":"ab"},"partial":true});
        assert_eq!(calls.fragment("t", "bash", r#"{"command":"ab"#, after(ARGS_EVERY)), vec![args]);
        assert!(calls.fragment("t", "bash", r#"{"command":"ab"#, after(ACTIVITY_EVERY - tick)).is_empty());
        assert_eq!(calls.fragment("t", "bash", r#"{"command":"ab"#, after(ACTIVITY_EVERY)), vec![json!({"e":"tool_activity","id":"t"})]);
    }
}
