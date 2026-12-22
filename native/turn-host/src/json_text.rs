//! JSON as JavaScript reads it. `JSON.parse` keeps half a surrogate pair as it
//! is and `JSON.stringify` writes it back as an escape: text cut between two
//! UTF-16 units travels that way from the server, from a tool's answer and from
//! the model. A Rust string cannot hold it and `serde_json` refuses the whole
//! document, so a spec with one cut emoji was a turn that never answered. Half
//! a pair becomes U+FFFD here, what every UTF-8 encoder makes of it.

use serde_json::Value;

/// The code unit of the `\uXXXX` escape at the start of `b`.
fn unit(b: &[u8]) -> Option<u16> {
    let hex = b.strip_prefix(b"\\u")?.get(..4)?;
    u16::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()
}

/// The document with each unpaired surrogate escape replaced; `None` when it has none.
fn mended(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = String::new();
    let (mut kept, mut i) = (0, 0);
    while let Some(at) = bytes[i..].iter().position(|b| *b == b'\\').map(|n| i + n) {
        let paired = |low: Option<u16>| low.is_some_and(|u| (0xDC00..=0xDFFF).contains(&u));
        i = at
            + match unit(&bytes[at..]) {
                Some(0xD800..=0xDBFF) if paired(unit(&bytes[at + 6..])) => 12,
                Some(0xD800..=0xDFFF) => {
                    out.push_str(&text[kept..at]);
                    out.push_str("\\ufffd");
                    kept = at + 6;
                    6
                }
                Some(_) => 6,
                // Any other escape is two characters, a backslash first: `\\ud83d` is text, not an escape.
                None => 2,
            };
        if i >= bytes.len() {
            break;
        }
    }
    (kept > 0).then(|| out + &text[kept..])
}

pub fn parse(text: &str) -> Result<Value, serde_json::Error> {
    serde_json::from_str(text).or_else(|e| match mended(text) {
        Some(t) => serde_json::from_str(&t),
        None => Err(e),
    })
}

/// `parse` for the bytes of an answer, decoded as a browser decodes them.
pub fn parse_bytes(bytes: &[u8]) -> Result<Value, serde_json::Error> {
    parse(&String::from_utf8_lossy(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(json: &str) -> String {
        parse(json).unwrap().as_str().unwrap().to_string()
    }

    #[test]
    fn half_a_pair_is_the_replacement_character_and_a_whole_one_stays() {
        assert_eq!(text(r#""a\ud83d""#), "a\u{fffd}");
        assert_eq!(text(r#""\ude00b""#), "\u{fffd}b");
        assert_eq!(text(r#""\ud83d\ud83d\ude00\n""#), "\u{fffd}\u{1f600}\n");
        assert_eq!(text(r#""\ud83d\u0041""#), "\u{fffd}A");
        // An escaped backslash before the same letters is not an escape.
        assert_eq!(text(r#""\\ud83d \ud83d""#), "\\ud83d \u{fffd}");
    }

    #[test]
    fn a_broken_document_stays_broken() {
        for bad in ["{not json", r#""a\"#, r#""\ud83"#, r#"{"a":"\ud83d"#, "\\"] {
            assert!(parse(bad).is_err(), "{bad}");
        }
    }
}
