//! The few JavaScript behaviours the answers depend on.

use serde_json::Value;

/// A SQLite value as `bun:sqlite` hands it to `JSON.stringify`.
pub fn value(v: rusqlite::types::ValueRef<'_>) -> Value {
    use rusqlite::types::ValueRef;
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => Value::from(i),
        ValueRef::Real(f) => number(f),
        ValueRef::Text(t) => Value::from(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Blob(_) => Value::Null,
    }
}

/// `10.0` is printed `10`.
pub fn number(f: f64) -> Value {
    if f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 {
        Value::from(f as i64)
    } else {
        Value::from(f)
    }
}

pub use topics_server_js::truthy;

/// `new Date(ms).toISOString()` of now.
pub fn now_iso() -> String {
    let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    iso(since.as_secs() as i64, since.subsec_millis())
}

pub fn iso(secs: i64, millis: u32) -> String {
    topics_server_js::iso_time(secs * 1000 + i64::from(millis))
}

#[cfg(test)]
mod tests {
    #[test]
    fn iso_matches_to_iso_string() {
        assert_eq!(super::iso(0, 0), "1970-01-01T00:00:00.000Z");
        assert_eq!(super::iso(951_782_400, 7), "2000-02-29T00:00:00.007Z");
        assert_eq!(super::iso(1_798_073_162, 42), "2026-12-24T00:46:02.042Z");
    }
}
