//! `shared/ask-images.ts`: the pictures a question carries.

use std::sync::LazyLock;

use serde_json::Value;

use crate::shared::relay_http::js_trim;

/// The most pictures one question carries.
pub const MAX_QUESTION_IMAGES: usize = 4;

/// `decodeURIComponent`, `None` where it throws `URIError`.
pub fn decode_uri_component(text: &str) -> Option<String> {
    fn escaped(bytes: &[u8], at: usize) -> Option<u8> {
        let hex = bytes.get(at..at + 3)?;
        if hex[0] != b'%' || !hex[1].is_ascii_hexdigit() || !hex[2].is_ascii_hexdigit() {
            return None;
        }
        u8::from_str_radix(std::str::from_utf8(&hex[1..]).ok()?, 16).ok()
    }
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] != b'%' {
            out.push(bytes[at]);
            at += 1;
            continue;
        }
        let first = escaped(bytes, at)?;
        at += 3;
        let len = match first {
            0x00..=0x7f => 1,
            0xc2..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf4 => 4,
            _ => return None,
        };
        let mut sequence = vec![first];
        for _ in 1..len {
            sequence.push(escaped(bytes, at)?);
            at += 3;
        }
        out.extend_from_slice(std::str::from_utf8(&sequence).ok()?.as_bytes());
    }
    String::from_utf8(out).ok()
}

static FILE_DRIVE: LazyLock<Option<regex::Regex>> = LazyLock::new(|| regex::Regex::new(r"^/[A-Za-z]:[/\\]").ok());
static MEDIA: LazyLock<Option<regex::Regex>> =
    LazyLock::new(|| regex::Regex::new(r"/api/media\?(?:[^\n\r\x{2028}\x{2029}]*&)?path=([^&#]+)").ok());

/// `askImagePath`: a plain path, a `file://` URL or a media link. `Err` is the
/// `URIError` Bun throws on a broken escape.
pub fn ask_image_path(reference: &str) -> Result<String, String> {
    let uri_error = || "URI error".to_string();
    let raw = js_trim(reference);
    if let Some(rest) = raw.strip_prefix("file://") {
        let path = decode_uri_component(rest).ok_or_else(uri_error)?;
        let drive = FILE_DRIVE.as_ref().is_some_and(|r| r.is_match(&path));
        return Ok(if drive { path[1..].to_string() } else { path });
    }
    if let Some(found) = MEDIA.as_ref().and_then(|r| r.captures(raw)).and_then(|c| c.get(1)) {
        return decode_uri_component(found.as_str()).ok_or_else(uri_error);
    }
    Ok(raw.to_string())
}

/// `cleanImageRef`.
pub fn clean_image_ref(raw: &Value) -> Option<String> {
    let trimmed = js_trim(raw.as_str()?);
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

/// `cleanImageRefs`.
pub fn clean_image_refs(raw: &Value) -> Vec<String> {
    raw.as_array()
        .map(|items| items.iter().filter_map(clean_image_ref).take(MAX_QUESTION_IMAGES).collect())
        .unwrap_or_default()
}

/// `questionImageRefs`: question pictures first, no repeats.
pub fn question_image_refs(questions: &[Value]) -> Vec<String> {
    let mut seen: Vec<String> = Vec::new();
    let mut add = |reference: Option<&str>| {
        if let Some(r) = reference.filter(|r| !r.is_empty()) {
            if !seen.iter().any(|s| s == r) {
                seen.push(r.to_string());
            }
        }
    };
    for question in questions {
        for reference in question["images"].as_array().into_iter().flatten() {
            add(reference.as_str());
        }
        for option in question["options"].as_array().into_iter().flatten() {
            add(option["image"].as_str());
        }
    }
    seen
}

static PICTURE_WORD: LazyLock<Option<fancy_regex::Regex>> = LazyLock::new(|| {
    fancy_regex::Regex::new(
        r"(?i)(?<![\p{L}\p{N}_./-])(?:foto|fotografi[ae]|schermat[ae]|screenshots?|scatt[oi]|immagin[ei]|photos?|pictures?|images?)(?![\p{L}\p{N}_/-]|\.[A-Za-z0-9_\x{17f}\x{212a}])",
    )
    .ok()
});
static QUOTED_CODE: LazyLock<Option<regex::Regex>> = LazyLock::new(|| {
    regex::Regex::new(concat!(
        r"```(?s:.*?)```|`[^`]*`|(?-u:\b)https?://[^",
        r"\t-\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}",
        r"]+"
    ))
    .ok()
});

/// `talksAboutPictures`: code spans and links do not count.
pub fn talks_about_pictures(texts: &[Value]) -> bool {
    let (Some(word), Some(code)) = (PICTURE_WORD.as_ref(), QUOTED_CODE.as_ref()) else { return false };
    texts.iter().filter_map(Value::as_str).any(|t| word.is_match(&code.replace_all(t, " ")).unwrap_or(false))
}
