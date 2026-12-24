//! The few JavaScript behaviours this area has to repeat byte for byte.

use serde_json::Value;

/// White space as `String.prototype.trim` and `\s` see it.
pub fn is_space(c: char) -> bool {
    matches!(c, '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
        | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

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

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

/// `new Date(ms).toISOString()` for years 0000 to 9999.
pub fn iso_time(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let rest = ms.rem_euclid(86_400_000);
    let (y, m, d) = civil_from_days(days);
    let (h, min, s, milli) = (rest / 3_600_000, rest / 60_000 % 60, rest / 1000 % 60, rest % 1000);
    format!("{y:04}-{m:02}-{d:02}T{h:02}:{min:02}:{s:02}.{milli:03}Z")
}

/// `Date.parse` of the ISO forms the database holds (`toISOString`, and the
/// `YYYY-MM-DD HH:MM:SS` of SQLite, which JavaScript reads as local time).
pub fn date_parse(text: &str) -> Option<f64> {
    static RE: std::sync::OnceLock<Option<regex::Regex>> = std::sync::OnceLock::new();
    let re = RE
        .get_or_init(|| {
            regex::Regex::new(
                r"^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:[T ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?(Z|[+-][0-9]{2}:?[0-9]{2})?)?$",
            )
            .ok()
        })
        .as_ref()?;
    let c = re.captures(text)?;
    let n = |i: usize| c.get(i).map_or(Some(0), |m| m.as_str().parse::<i64>().ok());
    let (y, mo, d, h, mi, s) = (n(1)?, n(2)?, n(3)?, n(4)?, n(5)?, n(6)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || mi > 59 || s > 59 || h > 24 || (h == 24 && (mi > 0 || s > 0)) {
        return None;
    }
    let milli = c.get(7).map_or(0, |m| {
        format!("{:0<3}", m.as_str()).get(..3).and_then(|x| x.parse::<i64>().ok()).unwrap_or(0)
    });
    let utc = (days_from_civil(y, mo, d) * 86_400 + h * 3600 + mi * 60 + s) * 1000 + milli;
    let offset = match c.get(8).map(|m| m.as_str()) {
        Some("Z") => 0,
        Some(z) => {
            let digits: String = z.chars().skip(1).filter(char::is_ascii_digit).collect();
            let v: i64 = digits.parse().ok()?;
            let ms = (v / 100 * 60 + v % 100) * 60_000;
            if z.starts_with('-') { -ms } else { ms }
        }
        None if c.get(4).is_some() => local_offset_ms(utc),
        None => 0,
    };
    Some((utc - offset) as f64)
}

#[cfg(unix)]
fn local_offset_ms(wall_as_utc: i64) -> i64 {
    let secs = wall_as_utc.div_euclid(1000) as libc::time_t;
    // SAFETY: both calls only write into the zeroed `tm` they are given.
    unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::gmtime_r(&secs, &mut tm).is_null() {
            return 0;
        }
        tm.tm_isdst = -1;
        let local = libc::mktime(&mut tm);
        (secs - local) as i64 * 1000
    }
}

#[cfg(not(unix))]
fn local_offset_ms(_wall_as_utc: i64) -> i64 {
    0
}

/// `Date.now()`.
pub fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0.0, |d| d.as_millis() as f64)
}
