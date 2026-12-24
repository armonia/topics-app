//! `server/mail/rules/client-jobs.ts`: a table of client jobs as mail rules.

use regex::Regex;
use serde_json::{json, Map, Value};

use crate::inbox::js::{self, clip, trim};

const SENDERS: [&str; 4] = ["senders", "mittenti", "mittente", "from"]; // allow-italian: legacy data keys
const SUBJECT: [&str; 2] = ["subject", "oggetto"]; // allow-italian: legacy data keys
const THREAD: [&str; 4] = ["thread", "canale", "thread_id", "channel"]; // allow-italian: legacy data keys
const ACTIVE: [&str; 3] = ["active", "sviluppo_attivo", "attivo"]; // allow-italian: legacy data keys
const BRIEF: [&str; 2] = ["brief", "istruzioni"]; // allow-italian: legacy data keys

fn pick<'a>(row: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a Value> {
    keys.iter().find_map(|k| row.get(*k).filter(|v| !v.is_null()))
}

fn to_job(entry: &Value, place: &str) -> Result<Value, String> {
    let Some(row) = entry.as_object() else { return Err(format!("{place}: not an object")) };
    let raw = pick(row, &SENDERS);
    let list: Vec<&Value> = match raw {
        Some(Value::Array(items)) => items.iter().collect(),
        other => other.into_iter().collect(),
    };
    let senders: Vec<&str> = list.iter().filter_map(|v| v.as_str()).map(trim).filter(|s| !s.is_empty()).collect();
    let thread = match pick(row, &THREAD) {
        Some(n @ Value::Number(_)) => js::string_of(Some(n)),
        Some(Value::String(s)) => trim(s).to_string(),
        _ => String::new(),
    };
    if senders.is_empty() {
        return Err(format!("{place}: no sender"));
    }
    if thread.is_empty() {
        return Err(format!("{place}: no thread"));
    }
    let active = match pick(row, &ACTIVE) {
        None => true,
        Some(v) => *v == Value::Bool(true) || v.as_str() == Some("true") || v.as_f64() == Some(1.0),
    };
    let mut job = json!({ "senders": senders, "thread": thread, "active": active });
    for (key, keys) in [("subject", &SUBJECT), ("brief", &BRIEF)] {
        if let Some(value) = pick(row, keys).and_then(Value::as_str).map(trim).filter(|s| !s.is_empty()) {
            job[key] = json!(value);
        }
    }
    Ok(job)
}

/// `Object.entries`: integer-like keys first, ascending.
fn entries(map: &Map<String, Value>) -> Vec<(&String, &Value)> {
    let index = |k: &String| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == *k);
    let mut numbered: Vec<_> = map.iter().filter(|(k, _)| index(k).is_some()).collect();
    numbered.sort_by_key(|(k, _)| index(k));
    numbered.extend(map.iter().filter(|(k, _)| index(k).is_none()));
    numbered
}

/// Throws on an entry it cannot read, naming it: a dropped client would lose its mail.
pub fn legacy_table_to_jobs(raw: &Value) -> Result<Vec<Value>, String> {
    match raw {
        Value::Array(items) => items.iter().enumerate().map(|(i, entry)| to_job(entry, &format!("entry {i}"))).collect(),
        Value::Object(map) => entries(map)
            .into_iter()
            .map(|(key, value)| {
                let place = format!("\"{key}\"");
                if value.is_string() || value.is_number() {
                    to_job(&json!({ "senders": [key], "thread": value }), &place)
                } else {
                    to_job(value, &place)
                }
            })
            .collect(),
        _ => Err("table: expected an array or an object".into()),
    }
}

/// The text of a dict literal up to its matching `}`, comments removed.
fn dict_body(source: &str, open: usize, name: &str) -> Result<String, String> {
    let bytes = source.as_bytes();
    let mut out: Vec<u8> = Vec::new();
    let mut depth = 0i64;
    let mut i = open;
    while i < bytes.len() {
        let ch = bytes[i];
        if ch == b'#' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            out.push(b'\n');
            i += 1;
            continue;
        }
        if ch == b'\'' || ch == b'"' {
            let mut j = i + 1;
            while j < bytes.len() && bytes[j] != ch && bytes[j] != b'\n' {
                j += if bytes[j] == b'\\' { 2 } else { 1 };
            }
            if bytes.get(j) != Some(&ch) {
                return Err(format!("{name}: unterminated string"));
            }
            out.extend_from_slice(&bytes[i..=j]);
            i = j + 1;
            continue;
        }
        if ch == b'{' {
            depth += 1;
        }
        if ch == b'}' {
            if depth == 0 {
                return Ok(String::from_utf8_lossy(&out).into_owned());
            }
            depth -= 1;
        }
        out.push(ch);
        i += 1;
    }
    Err(format!("{name}: unterminated dict"))
}

/// Reads a `{ "address": "thread" }` constant out of a Python source.
pub fn python_dict_constant(source: &str, name: &str) -> Result<Map<String, Value>, String> {
    let start = Regex::new(&format!(r"(?m)^{name}\s*(?::[^=\n]*)?=\s*\{{")).map_err(|e| e.to_string())?;
    let Some(found) = start.find(source) else { return Err(format!("{name}: not found")) };
    let body = dict_body(source, found.end(), name)?;
    let string = r#""(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'"#;
    let entry = Regex::new(&format!(r"^\s*({string})\s*:\s*({string}|[0-9]+)\s*(?:,|$)")).map_err(|e| e.to_string())?;
    let unquote = |t: &str| if t.bytes().all(|b| b.is_ascii_digit()) { t.to_string() } else { t[1..t.len() - 1].to_string() };
    let mut out = Map::new();
    let mut at = 0;
    while at < body.len() && !trim(&body[at..]).is_empty() {
        let captured = entry.captures(&body[at..]).and_then(|c| Some((c.get(0)?.end(), c.get(1)?.as_str(), c.get(2)?.as_str())));
        let Some((end, key, value)) = captured else { return Err(format!("{name}: cannot read near \"{}\"", clip(trim(&body[at..]), 40))) };
        out.insert(unquote(key), json!(unquote(value)));
        at += end;
    }
    Ok(out)
}

pub fn client_jobs_to_rules(jobs: &[Value], label: Option<&str>) -> Vec<Value> {
    let label = label.unwrap_or("Client job");
    let mut out = Vec::new();
    for job in jobs {
        let subject = job.get("subject").and_then(Value::as_str).filter(|s| !s.is_empty());
        let brief = job.get("brief").and_then(Value::as_str).filter(|s| !s.is_empty());
        for from in job["senders"].as_array().into_iter().flatten().filter_map(Value::as_str) {
            let suffix = subject.map(|s| format!(" / {s}")).unwrap_or_default();
            let mut condition = json!({ "from": from });
            if let Some(subject) = subject {
                condition["subjectContains"] = json!(subject);
            }
            let mut action = json!({ "kind": "chat", "topic": job["thread"] });
            if let Some(brief) = brief {
                action["brief"] = json!(brief);
            }
            out.push(json!({ "name": clip(&format!("{label}: {from}{suffix}"), 80), "condition": condition, "actions": [action], "stop": false, "enabled": job["active"] }));
        }
    }
    out
}
