//! The few JavaScript string semantics the decision depends on. Where Rust's
//! own differ, the difference is a gate that answers two ways.

/// `\s` and `String.prototype.trim`: Rust's whitespace, minus U+0085, plus U+FEFF.
pub fn is_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `decodeURIComponent`. `None` where JavaScript throws `URIError`.
pub fn decode_uri_component(s: &str) -> Option<String> {
    fn escaped(bytes: &[u8], at: usize) -> Option<u8> {
        if bytes.get(at) != Some(&b'%') {
            return None;
        }
        let hex = |b: &u8| (*b as char).to_digit(16);
        Some((hex(bytes.get(at + 1)?)? * 16 + hex(bytes.get(at + 2)?)?) as u8)
    }
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'%' {
            out.push(bytes[i]);
            i += 1;
            continue;
        }
        let first = escaped(bytes, i)?;
        i += 3;
        let len = match first {
            0x00..=0x7f => 1,
            0xc0..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf7 => 4,
            _ => return None,
        };
        let mut sequence = vec![first];
        for _ in 1..len {
            sequence.push(escaped(bytes, i)?);
            i += 3;
        }
        // Rejects overlong forms, surrogates and stray continuation bytes, as JavaScript does.
        std::str::from_utf8(&sequence).ok()?;
        out.extend_from_slice(&sequence);
    }
    String::from_utf8(out).ok()
}
