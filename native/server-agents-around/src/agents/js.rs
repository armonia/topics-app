//! The few JavaScript behaviours this area has to repeat byte for byte.

use serde_json::Value;

pub use topics_server_js::is_space;

pub use topics_server_js::js_trim as trim;

/// `s.length`, in UTF-16 units.
pub fn len16(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// `s.slice(0, n)` once written out as UTF-8: a split pair becomes U+FFFD.
pub fn head16(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

/// `String(value)` for a value that came out of `JSON.parse`, as `Array.join` applies it.
pub fn join_item(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => number(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::Array(a)) => a.iter().map(|x| join_item(Some(x))).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

pub fn number(n: f64) -> String {
    ryu_js::Buffer::new().format(n).to_string()
}

pub fn fixed1(n: f64) -> String {
    ryu_js::Buffer::new().format_to_fixed(n, 1).to_string()
}

/// `JSON.parse`, or `None` where it throws. A lone surrogate escape, which
/// JavaScript accepts, is read as U+FFFD, what it becomes when written out.
pub fn parse(text: &str) -> Option<Value> {
    if let Ok(v) = serde_json::from_str(text) {
        return Some(v);
    }
    if !text.contains("\\u") {
        return None;
    }
    let mut out = String::with_capacity(text.len());
    let bytes = text.as_bytes();
    let hex = |at: usize| -> Option<u32> {
        let h = text.get(at..at + 6)?;
        let h = h.strip_prefix("\\u")?;
        if !h.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        u32::from_str_radix(h, 16).ok()
    };
    let (mut i, mut last) = (0, 0);
    while i < bytes.len() {
        if bytes[i] != b'\\' {
            i += 1;
            continue;
        }
        match hex(i) {
            Some(u) if (0xd800..0xe000).contains(&u) => {
                let paired = u < 0xdc00 && hex(i + 6).is_some_and(|l| (0xdc00..0xe000).contains(&l));
                if paired {
                    i += 12;
                } else {
                    out.push_str(&text[last..i]);
                    out.push_str("\\ufffd");
                    i += 6;
                    last = i;
                }
            }
            Some(_) => i += 6,
            None => i += 2,
        }
    }
    out.push_str(text.get(last..).unwrap_or(""));
    serde_json::from_str(&out).ok()
}

/// Keys that are array indexes come first, in numeric order, as in any JS object.
pub fn key_order(keys: Vec<&String>) -> Vec<&String> {
    let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
    let mut numeric: Vec<(u32, &String)> = keys.iter().filter_map(|k| index(k).map(|n| (n, *k))).collect();
    numeric.sort_by_key(|(n, _)| *n);
    numeric.into_iter().map(|(_, k)| k).chain(keys.into_iter().filter(|k| index(k).is_none())).collect()
}

/// `Object.entries` of a parsed value: an array lists its indexes.
pub fn entries(v: &Value) -> Vec<(String, &Value)> {
    match v {
        Value::Object(m) => key_order(m.keys().collect()).into_iter().map(|k| (k.clone(), &m[k])).collect(),
        Value::Array(a) => a.iter().enumerate().map(|(i, x)| (i.to_string(), x)).collect(),
        _ => Vec::new(),
    }
}

/// `JSON.stringify(value)`: numbers and key order as JavaScript writes them.
pub fn stringify(v: &Value) -> String {
    match v {
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.is_finite() => number(f),
            _ => "null".into(),
        },
        Value::Array(a) => format!("[{}]", a.iter().map(stringify).collect::<Vec<_>>().join(",")),
        Value::Object(_) => {
            let body: Vec<String> = entries(v)
                .into_iter()
                .map(|(k, x)| format!("{}:{}", Value::String(k), stringify(x)))
                .collect();
            format!("{{{}}}", body.join(","))
        }
        other => other.to_string(),
    }
}



pub use topics_server_js::iso_time;

/// `Date.parse` of the ISO forms the database holds (`toISOString`, and the
/// `YYYY-MM-DD HH:MM:SS` of SQLite, which JavaScript reads as local time).
pub fn date_parse(text: &str) -> Option<f64> {
    let date = topics_server_js::parse_iso_day(text)?;
    date.instant_or(topics_server_js::local_instant).map(|ms| ms as f64)
}

/// `Date.now()`.
pub fn now_ms() -> f64 {
    topics_server_js::now_ms() as f64
}
