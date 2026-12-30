//! `shared/views-util.ts`, plus the few JavaScript value semantics the modules
//! of this group share (UTF-16 lengths, `trim`, truthiness, `String(x)`).

use serde_json::{Map, Value};

pub const MAX_TEXT: usize = 400;
pub const MAX_TITLE: usize = 140;
const MAX_LIST: usize = 8;

/// The body of a regex class matching what JavaScript's `\s` matches.
pub(crate) use topics_server_js::SPACE as JS_SPACE;

pub(crate) use topics_server_js::is_space as is_js_space;

pub(crate) use topics_server_js::js_trim;

pub(crate) use topics_server_js::utf16_len;

pub(crate) use topics_server_js::utf16_head_lossy as utf16_head;

pub(crate) use topics_server_js::truthy_opt as truthy;

pub(crate) use topics_server_js::string as js_string;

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
