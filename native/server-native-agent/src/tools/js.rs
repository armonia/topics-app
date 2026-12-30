//! JavaScript's coercions and string lengths, so inputs and cuts read as in the TypeScript.

use serde_json::Value;
use topics_server_core::js as core;

pub use topics_server_js::string_or_undefined as string;

/// `String(v ?? "")`.
pub fn string_or_empty(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        some => string(some),
    }
}

pub use topics_server_js::to_number as number;


pub use topics_server_js::truthy_opt as truthy;

pub use topics_server_js::is_space;

/// The members of `\s`, to sit inside a `regex` character class.
pub use topics_server_js::SPACE as SPACE_CLASS;

pub use topics_server_js::js_trim as trim;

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
