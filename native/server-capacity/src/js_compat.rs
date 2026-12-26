//! JavaScript regex classes spelled out: `\s`, `\d` and `\w` differ in Rust.

use regex::Regex;

pub const SPACE: &str = r"\t\n\x0B\x0C\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";
pub const WORD: &str = "0-9A-Za-z_";

/// `String.prototype.slice(0, n)`, counted in UTF-16 units. A surrogate pair cut
/// in half becomes U+FFFD, which is what Bun writes on the wire for it.
pub fn utf16_prefix(text: &str, units: usize) -> String {
    let cut: Vec<u16> = text.encode_utf16().take(units).collect();
    String::from_utf16_lossy(&cut)
}

/// A pattern written in the source: it either compiles or the tests fail.
#[allow(clippy::expect_used)]
pub fn fixed(pattern: &str) -> Regex {
    Regex::new(pattern).expect("fixed pattern")
}

/// `Math.round`: halves go up.
pub fn round(value: f64) -> f64 {
    let floor = value.floor();
    if value - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

/// `value.toFixed(1)`. Rust rounds an exact half to even, JavaScript away from
/// zero; the only exact halves at one decimal are the odd quarters.
pub fn fixed1(value: f64) -> String {
    let quarters = value * 4.0;
    if quarters.fract() == 0.0 && quarters % 2.0 != 0.0 {
        return format!("{:.1}", value + 0.05_f64.copysign(value));
    }
    format!("{value:.1}")
}
