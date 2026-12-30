//! Strings as JavaScript counts and trims them.



pub(crate) use topics_server_js::js_trim as trim;

pub(crate) use topics_server_js::is_space;

/// `s.length`.
pub(crate) fn len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `s.slice(0, max)`. A surrogate pair cut in half is dropped whole.
pub(crate) fn head(s: &str, max: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &s[..i];
        }
    }
    s
}

pub(crate) use topics_server_js::string as string_of;
