//! The few string and date behaviours of JavaScript this area depends on.

pub use topics_server_js::is_space as is_js_space;

pub use topics_server_js::js_trim as trim;

pub use topics_server_js::trim_end;

/// `s.replace(/\s+/g, " ")`.
pub fn collapse(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut space = false;
    for c in s.chars() {
        if is_js_space(c) {
            if !space {
                out.push(' ');
            }
            space = true;
        } else {
            out.push(c);
            space = false;
        }
    }
    out
}

/// `s.length`: UTF-16 units.
pub fn len(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// `s.slice(0, max)`. A surrogate pair cut in half is dropped whole.
pub fn cut(s: &str, max: usize) -> &str {
    let mut units = 0;
    for (at, c) in s.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &s[..at];
        }
    }
    s
}


/// `Date.parse` for the ISO 8601 forms. A date and time with no offset is read
/// as UTC: `local_offset_min` shifts it when the server is not on UTC. `None`
/// is `NaN`. A form that is not ISO (a mail header, what a person typed) is read
/// as the inbox reads it.
pub fn date_parse(text: &str, local_offset_min: i64) -> Option<i64> {
    iso_parse(text, local_offset_min).or_else(|| crate::inbox::js::date_parse(text))
}

fn iso_parse(text: &str, local_offset_min: i64) -> Option<i64> {
    let date = topics_server_js::parse_iso(text)?;
    date.instant_or(|wall| Some(wall - local_offset_min * 60_000))
}

pub use topics_server_core::js::iso_time;
