pub mod boot_native_turns;
pub mod boot_partial_sweep;
pub mod declared_wait;
pub mod native_chat_lock;
pub mod native_chat_sweep;
pub mod open_questions;
pub mod permission_bridge;
pub mod permission_paint;
pub mod person_key_approval;
pub mod plan_approval;
pub mod question_outlives_asker;
pub mod resume_gate;
pub mod resume_notices;
pub mod resume_sweep_clock;
pub mod ripresa_boot;
pub mod shared_open_questions;
pub mod shared_parked_question;
pub mod shared_permission_decision;
pub mod shared_question_prose;
pub mod side_question;
pub mod stale_stream_sweep;
pub mod stale_streams;

use topics_server_core::rusqlite::types::Value as SqlValue;

pub(crate) use topics_server_js::is_space as js_space;

pub(crate) use topics_server_js::js_trim;

/// `text.slice(0, units)`, counted in UTF-16 units as JavaScript does. A cut
/// through a surrogate pair leaves what Bun ends up storing: U+FFFD.
pub(crate) fn js_prefix(text: &str, units: usize) -> String {
    let mut used = 0;
    let mut out = String::new();
    for c in text.chars() {
        if used + c.len_utf16() > units {
            if used < units {
                out.push('\u{fffd}');
            }
            break;
        }
        used += c.len_utf16();
        out.push(c);
    }
    out
}

/// `Math.round`.
pub(crate) fn js_round(value: f64) -> i64 {
    topics_server_js::round(value) as i64
}

/// `Date.parse` of the ISO forms the server writes; NaN for anything else. A
/// time with no zone is read as UTC.
pub fn parse_time(text: &str) -> f64 {
    topics_server_js::parse_iso_day(text).map_or(f64::NAN, |date| date.utc_ms() as f64)
}

/// A random version 4 UUID (`crypto.randomUUID`).
pub(crate) fn uuid() -> String {
    let mut b = [0u8; 16];
    if getrandom::fill(&mut b).is_err() {
        // No entropy source: the clock and the address of the buffer still tell ids apart.
        let address = b.as_ptr() as u128;
        let seed = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        b.copy_from_slice(&(seed ^ address).to_le_bytes());
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

pub(crate) fn now_iso() -> String {
    topics_server_core::js::iso_time(topics_server_core::js::now_ms())
}

/// A text column as SQLite hands it over.
pub(crate) fn text_of(value: &SqlValue) -> Option<String> {
    match value {
        SqlValue::Text(s) => Some(s.clone()),
        SqlValue::Blob(b) => Some(String::from_utf8_lossy(b).into_owned()),
        SqlValue::Integer(n) => Some(n.to_string()),
        SqlValue::Real(n) => Some(topics_server_core::js::number(*n)),
        SqlValue::Null => None,
    }
}

#[cfg(test)]
mod tests;
