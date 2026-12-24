//! One JSON object per line, as both ends write and read it.

use serde_json::Value;

/// `JSON.parse` of one line. A lone surrogate escape, which `JSON.stringify`
/// writes for a broken string, is read as U+FFFD (what the bytes become when
/// written) instead of losing the whole frame.
pub fn parse(line: &str) -> Result<Value, String> {
    match serde_json::from_str(line) {
        Ok(v) => Ok(v),
        Err(e) => {
            if let Some(fixed) = fix_lone_surrogates(line) {
                if let Ok(v) = serde_json::from_str(&fixed) {
                    return Ok(v);
                }
            }
            Err(parse_error(line, &e))
        }
    }
}

/// The message Bun gives for the two common kinds of garbage.
fn parse_error(line: &str, e: &serde_json::Error) -> String {
    if e.is_eof() {
        return "JSON Parse error: Unexpected EOF".into();
    }
    let word: String = line.trim_start().chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '$').collect();
    if word.starts_with(|c: char| c.is_ascii_alphabetic()) {
        format!("JSON Parse error: Unexpected identifier \"{word}\"")
    } else {
        "JSON Parse error: Unable to parse JSON string".into()
    }
}

fn fix_lone_surrogates(line: &str) -> Option<String> {
    fn unit(bytes: &[u8], at: usize) -> Option<u16> {
        if bytes.get(at) != Some(&b'\\') || bytes.get(at + 1) != Some(&b'u') {
            return None;
        }
        let hex = std::str::from_utf8(bytes.get(at + 2..at + 6)?).ok()?;
        u16::from_str_radix(hex, 16).ok()
    }
    let bytes = line.as_bytes();
    let mut out = bytes.to_vec();
    let mut changed = false;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'\\' {
            i += 1;
            continue;
        }
        match unit(bytes, i) {
            Some(0xD800..=0xDBFF) if matches!(unit(bytes, i + 6), Some(0xDC00..=0xDFFF)) => i += 12,
            Some(0xD800..=0xDFFF) => {
                if let Some(slot) = out.get_mut(i + 2..i + 6) {
                    slot.copy_from_slice(b"fffd");
                    changed = true;
                }
                i += 6;
            }
            Some(_) => i += 6,
            None => i += 2,
        }
    }
    changed.then(|| String::from_utf8_lossy(&out).into_owned())
}

/// A frame and its newline.
pub fn line(frame: &Value) -> Vec<u8> {
    let mut out = topics_server_core::js::stringify(frame).into_bytes();
    out.push(b'\n');
    out
}

/// `String(value)`, for the fields the daemon does not check.
pub fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::Array(items)) => items
            .iter()
            .map(|v| if v.is_null() { String::new() } else { js_string(Some(v)) })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

pub fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_lone_surrogate_is_read_and_a_pair_is_kept() {
        let v = parse(r#"{"a":"x\ud800y","b":"\ud83d\ude00","c":"\\ud800"}"#).unwrap_or_default();
        assert_eq!(v["a"], "x\u{fffd}y");
        assert_eq!(v["b"], "\u{1F600}");
        assert_eq!(v["c"], "\\ud800");
    }

    #[test]
    fn garbage_is_named_as_bun_names_it() {
        assert_eq!(parse("not json"), Err("JSON Parse error: Unexpected identifier \"not\"".into()));
        assert_eq!(parse("{\"a\":"), Err("JSON Parse error: Unexpected EOF".into()));
    }
}
