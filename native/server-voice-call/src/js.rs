//! The few JavaScript behaviours the port has to reproduce exactly: what counts
//! as white space, how numbers round and print, how strings are cut.

use serde_json::Value;

pub use topics_server_js::is_space;

pub use topics_server_js::js_trim as trim;

/// `s.split(/\s+/).filter(Boolean)`
pub fn words(s: &str) -> Vec<&str> {
    s.split(is_space).filter(|w| !w.is_empty()).collect()
}

/// `Math.round`: halves go up, also below zero.
pub fn round(x: f64) -> f64 {
    let f = x.floor();
    if x - f >= 0.5 {
        f + 1.0
    } else {
        f
    }
}

/// `toFixed(2)`: an exact tie goes up (Rust's formatter would go to even).
pub fn to_fixed2(x: f64) -> String {
    if !x.is_finite() || x.abs() >= 1e21 {
        return number(x);
    }
    // the formatter prints the exact binary value: enough digits to see a true tie
    let exact = format!("{:.80}", x.abs());
    let (int, frac) = exact.split_once('.').unwrap_or((exact.as_str(), ""));
    let mut digits: Vec<u8> = int.bytes().chain(frac.bytes().take(2)).collect();
    if frac.as_bytes().get(2).is_some_and(|d| *d >= b'5') {
        let mut i = digits.len();
        loop {
            if i == 0 {
                digits.insert(0, b'1');
                break;
            }
            i -= 1;
            if digits[i] == b'9' {
                digits[i] = b'0';
            } else {
                digits[i] += 1;
                break;
            }
        }
    }
    let at = digits.len() - 2;
    let text = String::from_utf8_lossy(&digits);
    let sign = if x < 0.0 { "-" } else { "" };
    format!("{sign}{}.{}", &text[..at], &text[at..])
}

/// A number as `String(x)` prints it, for the values that reach a message.
pub fn number(x: f64) -> String {
    if x.is_nan() {
        "NaN".into()
    } else if x.is_infinite() {
        if x > 0.0 { "Infinity".into() } else { "-Infinity".into() }
    } else if x == 0.0 {
        "0".into()
    } else if x.abs() >= 1e21 || x.abs() < 1e-6 {
        let s = format!("{x:e}");
        if s.contains("e-") { s } else { s.replace('e', "e+") }
    } else {
        format!("{x}")
    }
}

/// A JSON number written the way `JSON.stringify` would: integers without `.0`, non-finite as null.
pub fn num(x: f64) -> Value {
    if x.fract() == 0.0 && x.abs() < 9.0e15 {
        Value::from(x as i64)
    } else {
        serde_json::Number::from_f64(x).map_or(Value::Null, Value::Number)
    }
}

/// `JSON.stringify` (compact).
pub fn stringify(v: &Value) -> String {
    match v {
        Value::Number(n) => n.as_f64().map_or_else(|| "null".into(), number),
        Value::Array(a) => format!("[{}]", a.iter().map(stringify).collect::<Vec<_>>().join(",")),
        Value::Object(o) => format!(
            "{{{}}}",
            o.iter()
                .map(|(k, v)| format!("{}:{}", Value::from(k.as_str()), stringify(v)))
                .collect::<Vec<_>>()
                .join(",")
        ),
        other => other.to_string(),
    }
}

/// `s.slice(0, n)`, counted in UTF-16 units. A surrogate pair cut in half is dropped whole.
pub fn slice_units(s: &str, n: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        units += c.len_utf16();
        if units > n {
            return &s[..i];
        }
    }
    s
}

/// `[...s].slice(0, n).join("")`
pub fn take_chars(s: &str, n: usize) -> &str {
    s.char_indices().nth(n).map_or(s, |(i, _)| &s[..i])
}

pub use topics_server_js::string_to_number as parse_number;

/// A compiled pattern kept for the life of the process; the patterns are constants of this crate.
macro_rules! re {
    ($pattern:expr) => {{
        static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        RE.get_or_init(|| regex::Regex::new($pattern).expect("constant pattern"))
    }};
}
pub(crate) use re;
