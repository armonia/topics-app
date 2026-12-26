//! `lib/outbound-summary.ts`: what the person reads before saying yes on the Google door.

use serde::Serialize;
use serde_json::Value;

use super::js;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DecodedMail {
    pub from: String,
    pub to: String,
    pub cc: String,
    pub subject: String,
    pub body: String,
}

const SENDING_CALLS: [&str; 4] = ["users messages send", "users drafts send", "messages send", "drafts send"];
const SENDING_HELPERS: [&str; 4] = ["+send", "+reply", "+reply-all", "+forward"];

fn flatten(value: &str) -> String {
    value.to_lowercase().split(|c: char| c.is_whitespace() || c == '\u{feff}').filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" ")
}

/// Does this Google call send a message?
pub fn gmail_sends_mail(service: &str, resource: &str, subresource: Option<&str>, method: &str) -> bool {
    if flatten(service) != "gmail" {
        return false;
    }
    let fields: Vec<String> = [resource, subresource.unwrap_or(""), method].iter().map(|f| flatten(f)).filter(|f| !f.is_empty()).collect();
    fields.iter().any(|f| SENDING_HELPERS.contains(&f.as_str())) || SENDING_CALLS.contains(&fields.join(" ").as_str())
}

/// A cut that says it is a cut.
pub fn announced_cut(text: &str, max_chars: usize) -> String {
    let len = js::len(text);
    if len > max_chars {
        format!("{}\n[...] ({len} caratteri in tutto)", js::head(text, max_chars))
    } else {
        text.to_string()
    }
}

fn raw_field(body: &Value) -> Option<&str> {
    let text = |v: &Value| v.as_str().is_some_and(|s| !js::trim(s).is_empty());
    if text(&body["raw"]) {
        return body["raw"].as_str();
    }
    let nested = &body["message"]["raw"];
    text(nested).then(|| nested.as_str()).flatten()
}

/// The end of the head and the start of the body: the first `\r?\n\r?\n`.
fn blank_line(text: &str) -> Option<(usize, usize)> {
    let bytes = text.as_bytes();
    (0..bytes.len()).find_map(|i| {
        let mut at = i;
        for _ in 0..2 {
            if bytes.get(at) == Some(&b'\r') {
                at += 1;
            }
            if bytes.get(at) != Some(&b'\n') {
                return None;
            }
            at += 1;
        }
        Some((i, at))
    })
}

/// The `raw` RFC822 message of a body, or `None` when it is not one.
pub fn decode_raw_mail(body: &Value) -> Option<DecodedMail> {
    let text = String::from_utf8_lossy(&js::base64_lenient(raw_field(body)?)).into_owned();
    if js::trim(&text).is_empty() {
        return None;
    }
    let (head, rest) = match blank_line(&text) {
        Some((end, start)) => (&text[..end], &text[start..]),
        None => (text.as_str(), ""),
    };
    let mut headers: Vec<(String, String)> = Vec::new();
    let mut current = String::new();
    let mut put = |key: &str, value: String| match headers.iter_mut().find(|(k, _)| k == key) {
        Some(slot) => slot.1 = value,
        None => headers.push((key.into(), value)),
    };
    let mut values: std::collections::HashMap<String, String> = Default::default();
    for line in head.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)) {
        if line.starts_with(|c: char| c.is_whitespace() || c == '\u{feff}') && !current.is_empty() {
            let joined = format!("{} {}", values.get(&current).map(String::as_str).unwrap_or(""), js::trim(line));
            values.insert(current.clone(), joined.clone());
            put(&current, joined);
            continue;
        }
        let Some(colon) = line.find(':').filter(|c| *c > 0) else { continue };
        current = js::trim(&line[..colon]).to_lowercase();
        let value = js::trim(&line[colon + 1..]).to_string();
        values.insert(current.clone(), value.clone());
        put(&current, value);
    }
    if !["from", "to", "subject"].iter().any(|k| values.contains_key(*k)) {
        return None;
    }
    let mut take = |key: &str| values.remove(key).unwrap_or_default();
    Some(DecodedMail { from: take("from"), to: take("to"), cc: take("cc"), subject: take("subject"), body: rest.to_string() })
}

/// The question for a Google write. `params` and `body` are already serialised.
pub fn google_write_summary(call: &str, params: Option<&str>, body: Option<&str>, body_value: &Value, max_chars: usize) -> String {
    let field = |label: &str, value: Option<&str>| match value.filter(|v| !v.is_empty()) {
        Some(value) => format!("{label}: {}", announced_cut(value, max_chars)),
        None => format!("{label}: nessuno"),
    };
    let mut lines = vec![format!("Chiamata Google che SCRIVE: {call}"), field("params", params)];
    match decode_raw_mail(body_value) {
        Some(mail) => {
            let or = |v: &str, other: &str| if v.is_empty() { other.to_string() } else { v.to_string() };
            lines.push("Questa chiamata porta un MESSAGGIO (campo `raw`, decodificato qui):".into());
            lines.push(format!("Da: {}", or(&mail.from, "(non indicato)")));
            let cc = if mail.cc.is_empty() { String::new() } else { format!(" (cc {})", mail.cc) };
            lines.push(format!("A: {}{cc}", or(&mail.to, "(non indicato)")));
            lines.push(format!("Oggetto: {}", or(&mail.subject, "(nessuno)")));
            lines.push(String::new());
            lines.push(announced_cut(js::trim(&mail.body), max_chars));
        }
        None => lines.push(field("body", body)),
    }
    lines.join("\n")
}
