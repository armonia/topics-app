//! The few JavaScript behaviors that decide which bytes end up in a row:
//! `Date.toISOString`, `String(x)`, `JSON.parse` and `JSON.stringify`.

use rusqlite::types::Value;

/// `new Date(ms).toISOString()`; `None` where JavaScript throws `RangeError`.
pub fn iso_from_millis(ms: i64) -> Option<String> {
    if ms.unsigned_abs() > 8_640_000_000_000_000 {
        return None;
    }
    let days = ms.div_euclid(86_400_000);
    let rest = ms.rem_euclid(86_400_000);
    // Days since the epoch to a proleptic Gregorian date (Howard Hinnant).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    let year = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else {
        format!(
            "{}{:06}",
            if year < 0 { '-' } else { '+' },
            year.unsigned_abs()
        )
    };
    Some(format!(
        "{year}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rest / 3_600_000,
        rest / 60_000 % 60,
        rest / 1000 % 60,
        rest % 1000
    ))
}

/// `Number.prototype.toString` for a double.
pub(crate) fn number_to_string(n: f64) -> String {
    if n.is_nan() {
        return "NaN".into();
    }
    if n == 0.0 {
        return "0".into();
    }
    if n < 0.0 {
        return format!("-{}", number_to_string(-n));
    }
    if n.is_infinite() {
        return "Infinity".into();
    }
    // Rust prints the shortest digits that round-trip, as JavaScript does.
    let sci = format!("{n:e}");
    let (mantissa, exp) = sci.split_once('e').unwrap_or((&sci, "0"));
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let point = exp.parse::<i32>().unwrap_or(0) + 1;
    if k <= point && point <= 21 {
        format!("{digits}{}", "0".repeat((point - k) as usize))
    } else if 0 < point && point <= 21 {
        format!(
            "{}.{}",
            &digits[..point as usize],
            &digits[point as usize..]
        )
    } else if -6 < point && point <= 0 {
        format!("0.{}{digits}", "0".repeat((-point) as usize))
    } else {
        let e = point - 1;
        let sign = if e < 0 { '-' } else { '+' };
        let dot = if k > 1 { "." } else { "" };
        format!(
            "{}{dot}{}e{sign}{}",
            &digits[..1],
            &digits[1..],
            e.unsigned_abs()
        )
    }
}

/// `String(x)` on a value as `bun:sqlite` hands it over.
pub(crate) fn to_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Integer(i) => number_to_string(*i as f64),
        Value::Real(r) => number_to_string(*r),
        Value::Text(s) => s.clone(),
        // A `Uint8Array` prints its bytes joined by commas.
        Value::Blob(b) => b.iter().map(u8::to_string).collect::<Vec<_>>().join(","),
    }
}

/// `Number(x)`.
pub(crate) fn to_number(v: &Value) -> f64 {
    match v {
        Value::Null => 0.0,
        Value::Integer(i) => *i as f64,
        Value::Real(r) => *r,
        Value::Text(s) => string_to_number(s),
        Value::Blob(_) => string_to_number(&to_string(v)),
    }
}

fn string_to_number(s: &str) -> f64 {
    let t = s.trim_matches(is_space);
    if t.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if t.len() > 2 && t.as_bytes()[..2].eq_ignore_ascii_case(prefix.as_bytes()) {
            return u64::from_str_radix(&t[2..], radix).map_or(f64::NAN, |n| n as f64);
        }
    }
    match t {
        "Infinity" | "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        _ if t.chars().all(|c| c.is_ascii_digit() || "+-.eE".contains(c)) => {
            t.parse().unwrap_or(f64::NAN)
        }
        _ => f64::NAN,
    }
}

/// The set of `\s` and `String.prototype.trim`.
pub(crate) fn is_space(c: char) -> bool {
    matches!(c, '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
        | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// A parsed JSON value. Strings are UTF-16 code units, so that a lone
/// surrogate survives a round trip as it does in JavaScript.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Json {
    Null,
    Bool(bool),
    Number(f64),
    String(Vec<u16>),
    Array(Vec<Json>),
    Object(Vec<(Vec<u16>, Json)>),
}

pub(crate) fn utf16(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

impl Json {
    pub(crate) fn get_mut(&mut self, key: &str) -> Option<&mut Json> {
        match self {
            Json::Object(entries) => {
                let key = utf16(key);
                entries.iter_mut().find(|(k, _)| *k == key).map(|(_, v)| v)
            }
            _ => None,
        }
    }

    pub(crate) fn from_serde(v: &serde_json::Value) -> Json {
        use serde_json::Value as S;
        match v {
            S::Null => Json::Null,
            S::Bool(b) => Json::Bool(*b),
            S::Number(n) => Json::Number(n.as_f64().unwrap_or(f64::NAN)),
            S::String(s) => Json::String(utf16(s)),
            S::Array(a) => Json::Array(a.iter().map(Json::from_serde).collect()),
            S::Object(o) => Json::Object(
                o.iter()
                    .map(|(k, v)| (utf16(k), Json::from_serde(v)))
                    .collect(),
            ),
        }
    }

    /// `JSON.stringify`.
    pub(crate) fn stringify(&self) -> String {
        let mut out = String::new();
        self.write(&mut out);
        out
    }

    fn write(&self, out: &mut String) {
        match self {
            Json::Null => out.push_str("null"),
            Json::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Json::Number(n) if n.is_finite() => out.push_str(&number_to_string(*n)),
            Json::Number(_) => out.push_str("null"),
            Json::String(s) => write_string(s, out),
            Json::Array(items) => {
                out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    item.write(out);
                }
                out.push(']');
            }
            Json::Object(entries) => {
                // Array-index keys come first, in numeric order.
                let mut indices: Vec<(u32, usize)> = entries
                    .iter()
                    .enumerate()
                    .filter_map(|(i, (k, _))| Some((array_index(k)?, i)))
                    .collect();
                indices.sort_unstable();
                let rest = (0..entries.len()).filter(|&i| array_index(&entries[i].0).is_none());
                out.push('{');
                for (n, i) in indices.iter().map(|(_, i)| *i).chain(rest).enumerate() {
                    if n > 0 {
                        out.push(',');
                    }
                    write_string(&entries[i].0, out);
                    out.push(':');
                    entries[i].1.write(out);
                }
                out.push('}');
            }
        }
    }
}

fn array_index(key: &[u16]) -> Option<u32> {
    let s = String::from_utf16(key).ok()?;
    let n: u32 = s.parse().ok()?;
    (n != u32::MAX && n.to_string() == s).then_some(n)
}

fn write_string(s: &[u16], out: &mut String) {
    out.push('"');
    for unit in char::decode_utf16(s.iter().copied()) {
        match unit {
            Ok('"') => out.push_str("\\\""),
            Ok('\\') => out.push_str("\\\\"),
            Ok('\u{8}') => out.push_str("\\b"),
            Ok('\u{c}') => out.push_str("\\f"),
            Ok('\n') => out.push_str("\\n"),
            Ok('\r') => out.push_str("\\r"),
            Ok('\t') => out.push_str("\\t"),
            Ok(c) if c < ' ' => out.push_str(&format!("\\u{:04x}", c as u32)),
            Ok(c) => out.push(c),
            Err(e) => out.push_str(&format!("\\u{:04x}", e.unpaired_surrogate())),
        }
    }
    out.push('"');
}

/// `JSON.parse`; `None` where it throws. Nesting is bounded: a hostile row must
/// not overflow the stack.
pub(crate) fn parse(text: &str) -> Option<Json> {
    let mut p = Parser {
        s: text.as_bytes(),
        i: 0,
        depth: 0,
    };
    let v = p.value()?;
    p.space();
    (p.i == p.s.len()).then_some(v)
}

/// Above what `JSON.stringify` of Bun survives in a migration step (it throws
/// somewhere past 20,000 levels).
const MAX_DEPTH: u32 = 100_000;

/// A thread with this stack parses, writes and drops [`MAX_DEPTH`] levels.
const DEEP_STACK: usize = 256 << 20;

/// Runs `f`, which recurses over the JSON of `text`, on a stack deep enough for it.
pub(crate) fn on_stack_for<T: Send>(text: &str, f: impl FnOnce() -> Option<T> + Send) -> Option<T> {
    // Brackets inside strings count too: an overestimate only costs a thread.
    if text.bytes().filter(|b| matches!(b, b'[' | b'{')).count() <= 512 {
        return f();
    }
    std::thread::scope(|scope| {
        std::thread::Builder::new()
            .stack_size(DEEP_STACK)
            .spawn_scoped(scope, f)
            .ok()?
            .join()
            .ok()?
    })
}

struct Parser<'a> {
    s: &'a [u8],
    i: usize,
    depth: u32,
}

impl Parser<'_> {
    fn space(&mut self) {
        while matches!(self.s.get(self.i), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.i += 1;
        }
    }

    fn eat(&mut self, c: u8) -> bool {
        self.space();
        let hit = self.s.get(self.i) == Some(&c);
        if hit {
            self.i += 1;
        }
        hit
    }

    fn word(&mut self, word: &str, v: Json) -> Option<Json> {
        self.s[self.i..].starts_with(word.as_bytes()).then(|| {
            self.i += word.len();
            v
        })
    }

    fn value(&mut self) -> Option<Json> {
        self.space();
        match *self.s.get(self.i)? {
            b'n' => self.word("null", Json::Null),
            b't' => self.word("true", Json::Bool(true)),
            b'f' => self.word("false", Json::Bool(false)),
            b'"' => self.string().map(Json::String),
            b'[' | b'{' => {
                self.depth += 1;
                if self.depth > MAX_DEPTH {
                    return None;
                }
                let v = if self.s[self.i] == b'[' {
                    self.array()
                } else {
                    self.object()
                };
                self.depth -= 1;
                v
            }
            _ => self.number(),
        }
    }

    fn array(&mut self) -> Option<Json> {
        self.i += 1;
        let mut items = Vec::new();
        if self.eat(b']') {
            return Some(Json::Array(items));
        }
        loop {
            items.push(self.value()?);
            if self.eat(b']') {
                return Some(Json::Array(items));
            }
            if !self.eat(b',') {
                return None;
            }
        }
    }

    fn object(&mut self) -> Option<Json> {
        self.i += 1;
        let mut entries: Vec<(Vec<u16>, Json)> = Vec::new();
        let mut at = std::collections::HashMap::new();
        if self.eat(b'}') {
            return Some(Json::Object(entries));
        }
        loop {
            self.space();
            if self.s.get(self.i) != Some(&b'"') {
                return None;
            }
            let key = self.string()?;
            if !self.eat(b':') {
                return None;
            }
            let v = self.value()?;
            // A repeated key keeps its first position and its last value.
            match at.get(&key) {
                Some(&i) => {
                    let slot: &mut (Vec<u16>, Json) = &mut entries[i];
                    slot.1 = v;
                }
                None => {
                    at.insert(key.clone(), entries.len());
                    entries.push((key, v));
                }
            }
            if self.eat(b'}') {
                return Some(Json::Object(entries));
            }
            if !self.eat(b',') {
                return None;
            }
        }
    }

    fn string(&mut self) -> Option<Vec<u16>> {
        self.i += 1;
        let mut out = Vec::new();
        loop {
            let start = self.i;
            while !matches!(self.s.get(self.i)?, b'"' | b'\\' | 0..=0x1f) {
                self.i += 1;
            }
            out.extend(
                std::str::from_utf8(&self.s[start..self.i])
                    .ok()?
                    .encode_utf16(),
            );
            match self.s[self.i] {
                b'"' => {
                    self.i += 1;
                    return Some(out);
                }
                b'\\' => {
                    let escape = *self.s.get(self.i + 1)?;
                    self.i += 2;
                    out.push(match escape {
                        b'"' | b'\\' | b'/' => u16::from(escape),
                        b'b' => 8,
                        b'f' => 12,
                        b'n' => 10,
                        b'r' => 13,
                        b't' => 9,
                        b'u' => {
                            let hex = self.s.get(self.i..self.i + 4)?;
                            if !hex.iter().all(u8::is_ascii_hexdigit) {
                                return None;
                            }
                            self.i += 4;
                            u16::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()?
                        }
                        _ => return None,
                    });
                }
                _ => return None,
            }
        }
    }

    fn digits(&mut self) -> usize {
        let start = self.i;
        while self.s.get(self.i).is_some_and(u8::is_ascii_digit) {
            self.i += 1;
        }
        self.i - start
    }

    fn number(&mut self) -> Option<Json> {
        let start = self.i;
        if self.s.get(self.i) == Some(&b'-') {
            self.i += 1;
        }
        let leading_zero = self.s.get(self.i) == Some(&b'0');
        let n = self.digits();
        if n == 0 || (leading_zero && n > 1) {
            return None;
        }
        if self.s.get(self.i) == Some(&b'.') {
            self.i += 1;
            if self.digits() == 0 {
                return None;
            }
        }
        if matches!(self.s.get(self.i), Some(b'e' | b'E')) {
            self.i += 1;
            if matches!(self.s.get(self.i), Some(b'+' | b'-')) {
                self.i += 1;
            }
            if self.digits() == 0 {
                return None;
            }
        }
        let text = std::str::from_utf8(&self.s[start..self.i]).ok()?;
        text.parse().ok().map(Json::Number)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_print_as_javascript_prints_them() {
        for (n, s) in [
            (1.0, "1"),
            (-0.0, "0"),
            (1.5, "1.5"),
            (1e21, "1e+21"),
            (1e-7, "1e-7"),
            (0.000001, "0.000001"),
            (123e18, "123000000000000000000"),
        ] {
            assert_eq!(number_to_string(n), s);
        }
    }

    #[test]
    fn parse_refuses_what_javascript_refuses() {
        for bad in ["01", "1.", "[1,]", "{a:1}", "\"\u{1}\"", "", "[1] x", "+1"] {
            assert!(parse(bad).is_none(), "{bad:?}");
        }
        let deep = "[".repeat(200_000);
        assert!(on_stack_for(&deep, || parse(&deep)).is_none());
    }

    #[test]
    fn dates_are_iso() {
        assert_eq!(
            iso_from_millis(0).as_deref(),
            Some("1970-01-01T00:00:00.000Z")
        );
        assert_eq!(
            iso_from_millis(-1).as_deref(),
            Some("1969-12-31T23:59:59.999Z")
        );
        assert!(iso_from_millis(i64::MAX).is_none());
    }
}
