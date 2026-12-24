//! JavaScript's coercions and string lengths, so inputs and cuts read as in the TypeScript.

use serde_json::Value;
use topics_server_core::js as core;

/// `String(v)`; `None` is `undefined`.
pub fn string(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => core::number(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Object(_)) => "[object Object]".into(),
        // `Array.prototype.join`: null elements are empty.
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| if item.is_null() { String::new() } else { string(Some(item)) })
            .collect::<Vec<_>>()
            .join(","),
    }
}

/// `String(v ?? "")`.
pub fn string_or_empty(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        some => string(some),
    }
}

/// `Number(v)`.
pub fn number(v: Option<&Value>) -> f64 {
    match v {
        None | Some(Value::Object(_)) => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => string_to_number(s),
        Some(array) => string_to_number(&string(Some(array))),
    }
}

fn string_to_number(s: &str) -> f64 {
    let t = trim(s);
    if t.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if t.len() > 2 && t.get(..2).is_some_and(|p| p.eq_ignore_ascii_case(prefix)) {
            let digits = t.get(2..).unwrap_or_default();
            return digits.chars().try_fold(0.0, |acc, c| c.to_digit(radix).map(|d| acc * f64::from(radix) + f64::from(d))).unwrap_or(f64::NAN);
        }
    }
    let unsigned = t.strip_prefix(['+', '-']).unwrap_or(t);
    if unsigned == "Infinity" {
        return if t.starts_with('-') { f64::NEG_INFINITY } else { f64::INFINITY };
    }
    // Rust also reads "inf" and "nan", JavaScript does not.
    if unsigned.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-')) {
        t.parse().unwrap_or(f64::NAN)
    } else {
        f64::NAN
    }
}

pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// JavaScript's `\s`: it takes U+FEFF and not U+0085.
pub fn is_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}'
    )
}

/// The members of `\s`, to sit inside a `regex` character class.
pub const SPACE_CLASS: &str = r"\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";

pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `.length`: UTF-16 code units.
pub fn len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// The order `<` gives two strings (UTF-16 units).
pub fn order(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `headUnits` of `code-points.ts`, on UTF-16 units.
pub fn head_units(s: &[u16], n: usize) -> &[u16] {
    if n == 0 {
        return &[];
    }
    if s.len() <= n {
        return s;
    }
    let cut = match s.get(n - 1) {
        Some(0xd800..=0xdbff) => n - 1,
        _ => n,
    };
    s.get(..cut).unwrap_or(s)
}

/// `tailUnits` of `code-points.ts`.
pub fn tail_units(s: &[u16], n: usize) -> &[u16] {
    if n == 0 {
        return &[];
    }
    if s.len() <= n {
        return s;
    }
    let start = s.len() - n;
    let start = match s.get(start) {
        Some(0xdc00..=0xdfff) => start + 1,
        _ => start,
    };
    s.get(start..).unwrap_or(s)
}

/// `truncate` of `tools.ts`. `max` is a float because `max_chars` may be one.
pub fn truncate(s: &str, max: f64) -> String {
    let units: Vec<u16> = s.encode_utf16().collect();
    let total = units.len() as f64;
    if total <= max {
        return s.to_string();
    }
    let head = String::from_utf16_lossy(head_units(&units, max.max(0.0) as usize));
    format!("{head}\n\n[...troncato: altri {} caratteri]", core::number(total - max)) // allow-italian: text the model reads
}

/// `JSON.stringify(value, null, 2)`.
pub fn pretty(value: &Value) -> String {
    let mut out = String::new();
    write_pretty(value, 0, &mut out);
    out
}

fn write_pretty(value: &Value, depth: usize, out: &mut String) {
    let pad = |out: &mut String, depth: usize| (0..depth).for_each(|_| out.push_str("  "));
    match value {
        Value::Array(items) if !items.is_empty() => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                out.push_str(if i > 0 { ",\n" } else { "\n" });
                pad(out, depth + 1);
                write_pretty(item, depth + 1, out);
            }
            out.push('\n');
            pad(out, depth);
            out.push(']');
        }
        Value::Object(map) if !map.is_empty() => {
            // Integer-like keys come first, in numeric order.
            let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
            let mut entries: Vec<_> = map.iter().collect();
            entries.sort_by_key(|(k, _)| index(k).map_or((1, 0), |n| (0, n)));
            out.push('{');
            for (i, (key, item)) in entries.into_iter().enumerate() {
                out.push_str(if i > 0 { ",\n" } else { "\n" });
                pad(out, depth + 1);
                out.push_str(&Value::from(key.as_str()).to_string());
                out.push_str(": ");
                write_pretty(item, depth + 1, out);
            }
            out.push('\n');
            pad(out, depth);
            out.push('}');
        }
        other => out.push_str(&core::stringify(other)),
    }
}
