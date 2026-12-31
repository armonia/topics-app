//! What JavaScript does to text, numbers, dates and JSON values, written once.
//! A rule of the Rust server that has to answer as Bun did reads it from here.

mod date;
mod number;
mod text;
mod value;

pub use date::{civil_from_days, days_from_civil, iso_checked, iso_time, now_ms, parse_iso, parse_iso_day, IsoDate, MAX_DATE_MS};
#[cfg(feature = "local-time")]
pub use date::{local_instant, local_offset_ms};
pub use number::{json_number, number_text, parse_float, parse_int, round, string_to_number, to_fixed, whole};
pub use text::{
    is_space, js_trim, trim_end, trim_start, utf16_cmp, utf16_head, utf16_head_lossy, utf16_len, utf16_tail, SPACE,
    SPACE_CLASS,
};
pub use value::{string, string_or_undefined, to_number, truthy, truthy_opt};
