//! `POST /api/client-trace` (`server/routes/client-trace.ts`): the client's
//! `[pane-attach]` lines, written into the server log. Bounded on every side.

use std::sync::Mutex;

use serde_json::Value;

use crate::js;

pub const MAX_BODY_BYTES: usize = 64 * 1024;
const MAX_EVENTS: usize = 50;
const MAX_EVENT_UNITS: usize = 80;
const MAX_FIELDS_UNITS: usize = 600;
const MAX_LINES_PER_MINUTE: usize = 600;

/// What a log line can carry, cut to `max` UTF-16 units before it is escaped.
fn printable(value: impl IntoIterator<Item = u16>, max: usize) -> String {
    let mut units = value.into_iter();
    let mut out = String::new();
    for c in units.by_ref().take(max) {
        match c {
            0x20..=0x7e => out.push(c as u8 as char),
            0..=0x1f | 0x7f..=0x9f | 0x2028 | 0x2029 => out.push('?'),
            _ => out.push_str(&format!("\\u{c:04x}")),
        }
    }
    if units.next().is_some() {
        out.push_str("...");
    }
    out
}

/// The log lines of one batch, or `None` when the body is not a batch.
pub fn lines(body: &Value, client_id: Option<&[u8]>) -> Option<Vec<String>> {
    let events = body.get("events")?.as_array()?;
    if events.is_empty() || events.len() > MAX_EVENTS {
        return None;
    }
    // A header reaches JavaScript as one code unit per byte.
    let who = match client_id.filter(|id| !id.is_empty()) {
        Some(id) => printable(id.iter().map(|b| u16::from(*b)), 16),
        None => "?".into(),
    };
    events
        .iter()
        .map(|e| {
            let event = e.get("event")?.as_str()?;
            let at = e.get("at")?.as_f64()?;
            let fields = e.get("fields").map(|f| printable(js::stringify(f).encode_utf16(), MAX_FIELDS_UNITS)).unwrap_or_default();
            let when = js::iso(at).unwrap_or_else(|| "?".into());
            let line = format!("[client-trace] {when} {who} pane-attach {} {fields}", printable(event.encode_utf16(), MAX_EVENT_UNITS));
            Some(line.trim_end().to_string())
        })
        .collect()
}

#[derive(Default)]
struct Window {
    start: i64,
    lines: usize,
    dropped: usize,
}

static WINDOW: Mutex<Window> = Mutex::new(Window { start: 0, lines: 0, dropped: 0 });

/// Writes what this minute still admits, and counts the rest.
pub fn write(lines: &[String], now: i64) {
    let mut w = WINDOW.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if now - w.start >= 60_000 {
        if w.dropped > 0 {
            println!(
                "[client-trace] {} line(s) dropped in the minute from {} (cap {MAX_LINES_PER_MINUTE}/min)",
                w.dropped,
                js::iso(w.start as f64).unwrap_or_default()
            );
        }
        *w = Window { start: now, lines: 0, dropped: 0 };
    }
    let taken = lines.len().min(MAX_LINES_PER_MINUTE.saturating_sub(w.lines));
    w.lines += taken;
    w.dropped += lines.len() - taken;
    for line in &lines[..taken] {
        println!("{line}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_line_cannot_be_split_and_is_bounded() {
        let body = json!({ "events": [{ "at": 1767323045000u64, "event": "a\nb\u{2028}è", "fields": { "p": "x".repeat(700) } }] });
        let got = lines(&body, Some(b"0123456789abcdefgh")).unwrap();
        assert!(got[0].starts_with("[client-trace] 2026-01-02T03:04:05.000Z 0123456789abcdef... pane-attach a?b?\\u00e8 {\"p\":\"xx"));
        assert!(got[0].ends_with("x..."));
    }

    #[test]
    fn a_malformed_batch_is_dropped_whole() {
        assert_eq!(lines(&json!({ "events": [{ "at": 1, "event": "a" }, { "event": "b" }] }), None), None);
        assert_eq!(lines(&json!({ "events": [] }), None), None);
        assert_eq!(lines(&Value::Null, None), None);
    }
}
