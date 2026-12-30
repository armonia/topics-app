//! JavaScript regex classes spelled out: `\s`, `\d` and `\w` differ in Rust.

use regex::Regex;

pub use topics_server_js::SPACE;
pub const WORD: &str = "0-9A-Za-z_";

pub use topics_server_js::utf16_head_lossy as utf16_prefix;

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
