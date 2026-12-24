//! Small pieces of JavaScript behaviour the `checks` modules share.

use serde_json::Value;
use topics_server_core::rusqlite::{types::ValueRef, Connection, Params};

/// `Date.parse` for the ISO forms the server stores. A form without a zone is
/// read as UTC (JavaScript reads it as local time).
pub fn parse_date(text: &str) -> Option<i64> {
    let b = text.as_bytes();
    let num = |from: usize, len: usize| -> Option<i64> {
        let part = b.get(from..from + len)?;
        part.iter().all(u8::is_ascii_digit).then(|| part.iter().fold(0i64, |a, d| a * 10 + i64::from(d - b'0')))
    };
    let (year, month, day) = (num(0, 4)?, num(5, 2)?, num(8, 2)?);
    if b.get(4) != Some(&b'-') || b.get(7) != Some(&b'-') || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let (mut hour, mut minute, mut second, mut milli, mut offset) = (0, 0, 0, 0, 0);
    let mut at = 10;
    if at < b.len() {
        if b[at] != b'T' && b[at] != b' ' {
            return None;
        }
        hour = num(at + 1, 2)?;
        minute = num(at + 4, 2)?;
        if b.get(at + 3) != Some(&b':') {
            return None;
        }
        at += 6;
        if b.get(at) == Some(&b':') {
            second = num(at + 1, 2)?;
            at += 3;
            if b.get(at) == Some(&b'.') {
                at += 1;
                let mut digits = 0;
                while b.get(at).is_some_and(u8::is_ascii_digit) {
                    if digits < 3 {
                        milli = milli * 10 + i64::from(b[at] - b'0');
                    }
                    digits += 1;
                    at += 1;
                }
                if digits == 0 {
                    return None;
                }
                for _ in digits..3 {
                    milli *= 10;
                }
            }
        }
        match b.get(at) {
            None => {}
            Some(b'Z') if at + 1 == b.len() => {}
            Some(sign @ (b'+' | b'-')) if at + 6 == b.len() && b[at + 3] == b':' => {
                let minutes = num(at + 1, 2)? * 60 + num(at + 4, 2)?;
                offset = if *sign == b'+' { minutes } else { -minutes };
            }
            _ => return None,
        }
        if hour > 24 || minute > 59 || second > 59 || (hour == 24 && (minute, second, milli) != (0, 0, 0)) {
            return None;
        }
    }
    // Days from the civil date (Howard Hinnant's algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 24 + hour) * 60 + minute - offset) * 60_000 + second * 1000 + milli)
}

/// `Math.round`.
pub fn round(n: f64) -> f64 {
    (n + 0.5).floor()
}

/// `Math.round(n * 10) / 10`.
pub fn round1(n: f64) -> f64 {
    round(n * 10.0) / 10.0
}

/// A number as `String(n)` writes it.
pub fn num(n: f64) -> String {
    topics_server_core::js::number(n)
}

/// `!!value`.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// A string field of an object, `None` when absent or not a string.
pub fn text<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

/// The first `n` UTF-16 units of a string (`slice(0, n)`), never cutting a character.
pub fn js_head(s: &str, n: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        units += c.len_utf16();
        if units > n {
            return &s[..i];
        }
    }
    s
}

/// The rows of a query as objects, columns in order, like `db.query(sql).all()`.
pub fn rows(db: &Connection, sql: &str, params: impl Params) -> Result<Vec<Value>, String> {
    let mut statement = db.prepare(sql).map_err(|e| e.to_string())?;
    let names: Vec<String> = statement.column_names().iter().map(|n| n.to_string()).collect();
    let mut found = statement.query(params).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    while let Some(row) = found.next().map_err(|e| e.to_string())? {
        let mut object = serde_json::Map::new();
        for (i, name) in names.iter().enumerate() {
            let value = match row.get_ref(i).map_err(|e| e.to_string())? {
                ValueRef::Null | ValueRef::Blob(_) => Value::Null,
                ValueRef::Integer(n) => Value::from(n),
                ValueRef::Real(f) => Value::from(f),
                ValueRef::Text(t) => Value::from(String::from_utf8_lossy(t).into_owned()),
            };
            object.insert(name.clone(), value);
        }
        out.push(Value::Object(object));
    }
    Ok(out)
}

/// The first row of a query, like `db.query(sql).get()`.
pub fn row(db: &Connection, sql: &str, params: impl Params) -> Result<Option<Value>, String> {
    Ok(rows(db, sql, params)?.into_iter().next())
}
