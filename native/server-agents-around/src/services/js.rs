//! The few JavaScript behaviours the area relies on.

/// What `\s` matches in a JavaScript regex, as a character class body.
pub use topics_server_js::SPACE as WS;

pub use topics_server_js::is_space;

pub use topics_server_js::js_trim as trim;

/// `s.slice(0, n)` counted in UTF-16 units; a split surrogate pair becomes U+FFFD.
pub fn head_units(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

/// `Number(string)`; `None` stands for NaN.
pub fn number(s: &str) -> Option<f64> {
    Some(topics_server_js::string_to_number(s)).filter(|n| !n.is_nan())
}

pub use topics_server_js::number_text;

/// `encodeURIComponent`.
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub use topics_server_js::truthy;
