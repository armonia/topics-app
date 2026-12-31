//! The few JavaScript conversions whose result shows in an answer.

use serde_json::{Map, Value};

/// A number as `JSON.stringify` writes it: no `.0` on an integer, `null` when not finite.
pub use topics_server_js::json_number as num;

/// `Math.round`: halves go up, also below zero.
pub use topics_server_js::round;

/// A number inside a template string. Exact for the magnitudes used here.
pub fn text(value: f64) -> String {
    format!("{value}")
}

/// `toFixed(1)`: an exact tie (an odd number of quarters) goes up, where Rust goes to even.
pub fn fixed1(value: f64) -> String {
    let quarters = value * 4.0;
    if quarters.fract() == 0.0 && quarters % 2.0 != 0.0 {
        return format!("{:.1}", value + 0.01_f64.copysign(value));
    }
    format!("{value:.1}")
}

pub use topics_server_js::js_trim as trim;

pub use topics_server_js::string_to_number as number;

pub fn object<const N: usize>(entries: [(&str, Value); N]) -> Value {
    Value::Object(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect::<Map<_, _>>())
}
