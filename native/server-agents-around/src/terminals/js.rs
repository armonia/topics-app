//! The few JavaScript behaviours this area has to reproduce.

use serde_json::Value;

pub use topics_server_js::is_space;

pub use topics_server_js::js_trim as trim;

/// `Math.round`: halves go up.
pub fn round(x: f64) -> f64 {
    let floor = x.floor();
    if x - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

/// A JavaScript number as JSON writes it: no `.0` on integers, `null` if not finite.
pub fn num(x: f64) -> Value {
    if x.is_finite() && x.fract() == 0.0 && x.abs() <= 9_007_199_254_740_992.0 {
        Value::from(x as i64)
    } else {
        serde_json::Number::from_f64(x).map_or(Value::Null, Value::Number)
    }
}
