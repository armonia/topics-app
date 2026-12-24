//! `shared/views-util.ts`, plus the few JavaScript value semantics the modules
//! of this group share (UTF-16 lengths, `trim`, truthiness, `String(x)`).

use serde_json::{Map, Value};

pub const MAX_TEXT: usize = 400;
pub const MAX_TITLE: usize = 140;
const MAX_LIST: usize = 8;

/// The body of a regex class matching what JavaScript's `\s` matches.
pub(crate) const JS_SPACE: &str = r"\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";

pub(crate) fn is_js_space(c: char) -> bool {
    matches!(c, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// `String.prototype.trim`.
pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// `s.length`.
pub(crate) fn utf16_len(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// `s.slice(0, n)`. A surrogate pair cut in half becomes U+FFFD, what the
/// lone half turns into once written as UTF-8.
pub(crate) fn utf16_head(s: &str, n: usize) -> String {
    let mut used = 0;
    for (at, c) in s.char_indices() {
        if used + c.len_utf16() > n {
            let mut head = s[..at].to_string();
            if used < n {
                head.push('\u{fffd}');
            }
            return head;
        }
        used += c.len_utf16();
    }
    s.to_string()
}

/// Is the value truthy.
pub(crate) fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `String(v)` of a JSON value.
pub(crate) fn js_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(|i| if i.is_null() { String::new() } else { js_string(i) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// `v[key]`, reading `undefined` on what has no such property.
pub(crate) fn get<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    v.as_object().and_then(|m| m.get(key))
}

/// `a ?? b` over possibly missing values.
pub(crate) fn coalesce<'a>(a: Option<&'a Value>, b: Option<&'a Value>) -> Option<&'a Value> {
    a.filter(|v| !v.is_null()).or(b)
}

/// `decodeURIComponent`; `Err` is the message of the `URIError` Bun throws.
pub(crate) fn decode_uri_component(s: &str) -> Result<String, String> {
    let bad = || "URI error".to_string();
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'%' {
            out.push(bytes[i]);
            i += 1;
            continue;
        }
        let hex = |at: usize| bytes.get(at).and_then(|b| (*b as char).to_digit(16));
        let (Some(high), Some(low)) = (hex(i + 1), hex(i + 2)) else { return Err(bad()) };
        out.push((high * 16 + low) as u8);
        i += 3;
    }
    String::from_utf8(out).map_err(|_| bad())
}

pub fn str(v: Option<&Value>, max: usize) -> Option<String> {
    let t = js_trim(v?.as_str()?);
    if t.is_empty() {
        return None;
    }
    Some(if utf16_len(t) > max { format!("{}…", utf16_head(t, max - 1)) } else { t.to_string() })
}

pub fn str_list(v: Option<&Value>) -> Option<Vec<String>> {
    let out: Vec<String> = v?.as_array()?.iter().filter_map(|x| str(Some(x), MAX_TEXT)).take(MAX_LIST).collect();
    (!out.is_empty()).then_some(out)
}

/// "184 EUR", "184,50" -> 184.5. A price written as text is the common case.
pub fn parse_amount(v: Option<&Value>) -> Option<f64> {
    match v? {
        Value::Number(n) => n.as_f64().filter(|n| n.is_finite()),
        Value::String(s) => {
            let compact: Vec<char> = s.chars().filter(|c| !is_js_space(*c)).collect();
            let digit = |i: usize| compact.get(i).is_some_and(char::is_ascii_digit);
            let mut start = (0..compact.len()).find(|&i| digit(i))?;
            let mut end = start;
            while digit(end) {
                end += 1;
            }
            if matches!(compact.get(end), Some('.' | ',')) && digit(end + 1) {
                end += 1;
                while digit(end) {
                    end += 1;
                }
            }
            if start > 0 && compact[start - 1] == '-' {
                start -= 1;
            }
            let number: String = compact[start..end].iter().map(|&c| if c == ',' { '.' } else { c }).collect();
            number.parse::<f64>().ok().filter(|n| n.is_finite())
        }
        _ => None,
    }
}

pub fn currency_of(v: Option<&Value>) -> String {
    match str(v, 8).as_deref() {
        None => "EUR".into(),
        Some("€") => "EUR".into(),
        Some("$") => "USD".into(),
        Some("£") => "GBP".into(),
        Some(s) => s.to_uppercase(),
    }
}

/// `ViewPrice`, as a JSON object `{amount, currency, note?}`.
pub type ViewPrice = Value;

/// A price in any of the three shapes an agent sends: number, text, object.
pub fn price_of(p: Option<&Value>, fallback_note: Option<&Value>) -> Option<ViewPrice> {
    let record = p.filter(|v| v.is_object() || v.is_array());
    let amount = parse_amount(match record {
        Some(r) => get(r, "amount"),
        None => p,
    })?;
    let dollar = Value::from("$");
    let spelled = p.and_then(Value::as_str).filter(|s| s.contains('$')).map(|_| &dollar);
    let currency = currency_of(coalesce(record.and_then(|r| get(r, "currency")), spelled));
    let mut price = Map::new();
    price.insert("amount".into(), amount.into());
    price.insert("currency".into(), currency.into());
    if let Some(note) = str(coalesce(record.and_then(|r| get(r, "note")), fallback_note), 80) {
        price.insert("note".into(), note.into());
    }
    Some(Value::Object(price))
}

fn is_web(s: &str) -> bool {
    let starts = |prefix: &str| s.len() >= prefix.len() && s.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes());
    starts("http://") || starts("https://")
}

/// Only what a page may load. `Err`: a `file://` address with a broken percent
/// escape throws in Bun, and so it does here.
pub fn image_src(v: Option<&Value>) -> Result<Option<String>, String> {
    let Some(s) = str(v, 2048) else { return Ok(None) };
    if is_web(&s) {
        return Ok(Some(s));
    }
    if let Some(rest) = s.strip_prefix("file://") {
        return decode_uri_component(rest.strip_prefix("localhost").unwrap_or(rest)).map(Some);
    }
    Ok(s.starts_with('/').then_some(s))
}

pub fn link_url(v: Option<&Value>) -> Option<String> {
    str(v, 2048).filter(|s| is_web(s))
}

/// `{url, label}` or a bare URL; `None` when it is not http(s).
pub fn link_of(v: Option<&Value>) -> Option<Value> {
    let record = v.filter(|v| v.is_object() || v.is_array());
    let url = link_url(match record {
        Some(r) => get(r, "url"),
        None => v,
    })?;
    let mut link = Map::new();
    link.insert("url".into(), url.into());
    if let Some(label) = str(record.and_then(|r| get(r, "label")), 40) {
        link.insert("label".into(), label.into());
    }
    Some(Value::Object(link))
}

/// The object itself, or an empty one for anything that is not a plain object.
pub fn as_record(v: Option<&Value>) -> Value {
    v.filter(|v| v.is_object()).cloned().unwrap_or_else(|| Value::Object(Map::new()))
}
