//! Small pieces of JavaScript behaviour the translated modules lean on.

use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// `Number(text)` for a string: trimmed, empty is 0, `0x`/`0o`/`0b`, `Infinity`.
pub fn js_number(text: &str) -> f64 {
    let t = text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    if t.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(digits) = t.strip_prefix(prefix) {
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
                return f64::NAN;
            }
            return digits.chars().fold(0.0, |acc, c| acc * f64::from(radix) + f64::from(c.to_digit(radix).unwrap_or(0)));
        }
    }
    let unsigned = t.strip_prefix(['+', '-']).unwrap_or(t);
    if unsigned == "Infinity" {
        return if t.starts_with('-') { f64::NEG_INFINITY } else { f64::INFINITY };
    }
    // Rust also reads "inf" and "nan", which JavaScript does not.
    if !unsigned.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-')) {
        return f64::NAN;
    }
    t.parse().unwrap_or(f64::NAN)
}

/// `Math.round`: halves go toward +infinity.
pub fn js_round(n: f64) -> f64 {
    (n + 0.5).floor()
}

/// `s.length`: UTF-16 code units.
pub fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// The last `max` UTF-16 units of `s`. A surrogate pair cut in half is dropped
/// whole (JavaScript keeps the lone half, which UTF-8 cannot hold).
pub fn tail_units(s: &str, max: usize) -> String {
    let mut units = 0;
    let mut start = s.len();
    for (i, c) in s.char_indices().rev() {
        units += c.len_utf16();
        if units > max {
            break;
        }
        start = i;
    }
    s[start..].to_owned()
}

/// `stats.mtimeMs`: milliseconds with the sub-millisecond part kept.
pub fn mtime_ms(meta: &std::fs::Metadata) -> f64 {
    let Ok(time) = meta.modified() else { return 0.0 };
    match time.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_secs() as f64 * 1000.0 + f64::from(d.subsec_nanos()) / 1_000_000.0,
        Err(e) => -(e.duration().as_secs_f64() * 1000.0),
    }
}

/// Names of a folder, as `readdirSync`: an unreadable folder is an error.
pub fn names(dir: &Path) -> std::io::Result<Vec<String>> {
    std::fs::read_dir(dir)?.map(|e| e.map(|e| e.file_name().to_string_lossy().into_owned())).collect()
}

/// `path.extname`, lower-cased.
pub fn ext_lower(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    match name.rfind('.') {
        Some(dot) if dot > 0 && name != ".." => name[dot..].to_lowercase(),
        _ => String::new(),
    }
}

/// `path.join(dir, name)` as text.
pub fn join_text(dir: &Path, name: &str) -> PathBuf {
    topics_server_files::paths::join(dir, name)
}

/// `n.toFixed(2)`: an exact tie goes up, where `{:.2}` goes to even. The only
/// exact ties at two decimals are the odd multiples of 1/8.
pub fn to_fixed2(n: f64) -> String {
    let eighths = n * 8.0;
    let tie = eighths.fract() == 0.0 && (eighths % 2.0).abs() == 1.0;
    format!("{:.2}", if tie { n + 0.001_f64.copysign(n) } else { n })
}
