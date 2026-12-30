//! `Number`, `parseInt`, `parseFloat`, `Math.round`, `toFixed` and `String(n)`.

use serde_json::{Number, Value};

use crate::text::{js_trim, trim_start};

/// `String(n)`, with `NaN` and the infinities as JavaScript names them.
pub fn number_text(n: f64) -> String {
    ryu_js::Buffer::new().format(n).to_owned()
}

/// A number that bindings and JSON hold as an integer: whole and exact.
pub fn whole(n: f64) -> Option<i64> {
    (n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_992.0).then_some(n as i64)
}

/// The JSON value `JSON.stringify` writes for `n`: no `.0` on a whole number,
/// `null` for NaN and the infinities.
pub fn json_number(n: f64) -> Value {
    whole(n).map_or_else(|| Number::from_f64(n).map_or(Value::Null, Value::Number), Value::from)
}

/// `Number(text)`: trimmed, empty is 0, `0x`/`0o`/`0b`, `Infinity`, NaN otherwise.
pub fn string_to_number(text: &str) -> f64 {
    let t = js_trim(text);
    if t.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if t.get(..2).is_some_and(|p| p.eq_ignore_ascii_case(prefix)) {
            let digits = &t[2..];
            if digits.is_empty() {
                return f64::NAN;
            }
            let add = |n: f64, c: char| c.to_digit(radix).map(|d| n * f64::from(radix) + f64::from(d));
            return digits.chars().try_fold(0.0, add).unwrap_or(f64::NAN);
        }
    }
    let unsigned = t.strip_prefix(['+', '-']).unwrap_or(t);
    if unsigned == "Infinity" {
        return if t.starts_with('-') { f64::NEG_INFINITY } else { f64::INFINITY };
    }
    // Rust also reads "inf" and "nan", which JavaScript does not.
    if !unsigned.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-')) {
        return f64::NAN;
    }
    t.parse().unwrap_or(f64::NAN)
}

/// `parseInt(text, radix)`; `None` for no radix (`0x` picks 16). NaN without digits.
pub fn parse_int(text: &str, radix: Option<u32>) -> f64 {
    let t = trim_start(text);
    let (sign, t) = match t.as_bytes().first() {
        Some(b'-') => (-1.0, &t[1..]),
        Some(b'+') => (1.0, &t[1..]),
        _ => (1.0, t),
    };
    let hex = t.get(..2).is_some_and(|p| p.eq_ignore_ascii_case("0x"));
    let (radix, t) = match radix {
        None | Some(16) if hex => (16, &t[2..]),
        other => (other.unwrap_or(10), t),
    };
    let mut digits = t.chars().map_while(|c| c.to_digit(radix)).peekable();
    if digits.peek().is_none() {
        return f64::NAN;
    }
    if radix == 10 {
        // The nearest double of the whole run, which digit by digit can miss.
        let end = t.find(|c: char| !c.is_ascii_digit()).unwrap_or(t.len());
        return t[..end].parse::<f64>().map_or(f64::NAN, |n| sign * n);
    }
    sign * digits.fold(0.0, |n, d| n * f64::from(radix) + f64::from(d))
}

/// `parseFloat(text)`: the longest decimal prefix, NaN without one.
pub fn parse_float(text: &str) -> f64 {
    let t = trim_start(text);
    let bytes = t.as_bytes();
    let mut at = usize::from(matches!(bytes.first(), Some(b'+' | b'-')));
    if t[at..].starts_with("Infinity") {
        return if t.starts_with('-') { f64::NEG_INFINITY } else { f64::INFINITY };
    }
    let run = |from: usize| bytes[from..].iter().take_while(|c| c.is_ascii_digit()).count();
    let mut digits = run(at);
    at += digits;
    if bytes.get(at) == Some(&b'.') {
        let more = run(at + 1);
        digits += more;
        at += 1 + more;
    }
    if digits == 0 {
        return f64::NAN;
    }
    if matches!(bytes.get(at), Some(b'e' | b'E')) {
        let signed = at + 1 + usize::from(matches!(bytes.get(at + 1), Some(b'+' | b'-')));
        let exponent = run(signed);
        if exponent > 0 {
            at = signed + exponent;
        }
    }
    t[..at].parse().unwrap_or(f64::NAN)
}

/// `Math.round`: a half goes toward +infinity.
pub fn round(n: f64) -> f64 {
    let floor = n.floor();
    if n - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

/// `n.toFixed(digits)`: judged on the exact binary value, a tie goes away from
/// zero (Rust goes to even).
pub fn to_fixed(n: f64, digits: usize) -> String {
    if !n.is_finite() || n.abs() >= 1e21 {
        return number_text(n);
    }
    // 1080 decimals write any double exactly.
    let exact = format!("{:.1080}", n.abs());
    let dot = exact.find('.').unwrap_or(exact.len());
    let mut kept: Vec<u8> = exact[..dot].bytes().chain(exact[dot + 1..].bytes().take(digits)).collect();
    if exact.as_bytes().get(dot + 1 + digits).is_some_and(|d| *d >= b'5') {
        let mut at = kept.len();
        loop {
            if at == 0 {
                kept.insert(0, b'1');
                break;
            }
            at -= 1;
            if kept[at] == b'9' {
                kept[at] = b'0';
            } else {
                kept[at] += 1;
                break;
            }
        }
    }
    let whole = kept.len() - digits;
    let mut out = String::from(if n < 0.0 { "-" } else { "" });
    out.extend(kept[..whole].iter().map(|b| *b as char));
    if digits > 0 {
        out.push('.');
        out.extend(kept[whole..].iter().map(|b| *b as char));
    }
    out
}
