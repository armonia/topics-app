//! `services/image-shape.ts`: format and size of an image, read from its bytes.

use std::io::Read;
use std::path::Path;
use std::sync::OnceLock;

use regex::Regex;
use serde::Serialize;

use super::js;

const HEAD_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct ImageShape {
    pub width: f64,
    pub height: f64,
    pub ratio: f64,
    pub vector: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<&'static str>,
}

fn be16(b: &[u8], i: usize) -> Option<u32> {
    Some(u32::from(u16::from_be_bytes(b.get(i..i + 2)?.try_into().ok()?)))
}

fn le16(b: &[u8], i: usize) -> Option<u32> {
    Some(u32::from(u16::from_le_bytes(b.get(i..i + 2)?.try_into().ok()?)))
}

fn be32(b: &[u8], i: usize) -> Option<u32> {
    Some(u32::from_be_bytes(b.get(i..i + 4)?.try_into().ok()?))
}

fn le24(b: &[u8], i: usize) -> Option<u32> {
    let s = b.get(i..i + 3)?;
    Some(s.iter().rev().fold(0, |acc, byte| (acc << 8) | u32::from(*byte)))
}

fn png(b: &[u8]) -> Option<(u32, u32)> {
    if b.len() < 24 || !b.starts_with(b"\x89PNG\r\n\x1a\n") || b.get(12..16)? != b"IHDR" {
        return None;
    }
    Some((be32(b, 16)?, be32(b, 20)?))
}

fn gif(b: &[u8]) -> Option<(u32, u32)> {
    if b.len() < 10 || !(b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a")) {
        return None;
    }
    Some((le16(b, 6)?, le16(b, 8)?))
}

fn jpeg(b: &[u8]) -> Option<(u32, u32)> {
    if b.len() < 4 || !b.starts_with(&[0xff, 0xd8]) {
        return None;
    }
    let mut i = 2;
    while i + 9 < b.len() {
        if *b.get(i)? != 0xff {
            i += 1;
            continue;
        }
        let marker = *b.get(i + 1)?;
        match marker {
            0xff => i += 1,
            0xc0..=0xcf if !matches!(marker, 0xc4 | 0xc8 | 0xcc) => return Some((be16(b, i + 7)?, be16(b, i + 5)?)),
            0xd0..=0xd9 => i += 2,
            0xda => return None,
            _ => {
                let len = be16(b, i + 2)? as usize;
                if len < 2 {
                    return None;
                }
                i += 2 + len;
            }
        }
    }
    None
}

fn webp(b: &[u8]) -> Option<(u32, u32)> {
    if b.len() < 30 || !b.starts_with(b"RIFF") || b.get(8..12)? != b"WEBP" {
        return None;
    }
    match b.get(12..16)? {
        b"VP8X" => Some((le24(b, 24)? + 1, le24(b, 27)? + 1)),
        b"VP8 " => (b.get(23..26)? == [0x9d, 0x01, 0x2a]).then_some(()).and_then(|()| Some((le16(b, 26)? & 0x3fff, le16(b, 28)? & 0x3fff))),
        b"VP8L" => {
            if *b.get(20)? != 0x2f {
                return None;
            }
            let bits = u32::from_le_bytes(b.get(21..25)?.try_into().ok()?);
            Some(((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1))
        }
        _ => None,
    }
}

/// `\s` is JavaScript's, `\b` is ASCII, as in the source expressions.
fn js_regex(pattern: &str) -> Option<Regex> {
    Regex::new(&pattern.replace(r"\s", &format!("[{}]", js::SPACE_CLASS)).replace(r"\b", r"(?-u:\b)")).ok()
}

fn svg(b: &[u8]) -> Option<(f64, f64)> {
    static OPEN: OnceLock<Option<Regex>> = OnceLock::new();
    static SIZE: OnceLock<[Option<Regex>; 2]> = OnceLock::new();
    static VIEW_BOX: OnceLock<Option<Regex>> = OnceLock::new();
    let text = String::from_utf8_lossy(b);
    let tag = OPEN.get_or_init(|| js_regex(r"(?i)<svg\b[^>]*>")).as_ref()?.find(&text)?.as_str();
    let size = SIZE.get_or_init(|| {
        ["width", "height"].map(|name| js_regex(&format!(r#"(?i)\b{name}\s*=\s*["']\s*([0-9.]+)\s*(px)?\s*["']"#)))
    });
    let attr = |re: &Option<Regex>| -> Option<f64> {
        let v: f64 = re.as_ref()?.captures(tag)?.get(1)?.as_str().parse().ok()?;
        (v.is_finite() && v > 0.0).then_some(v)
    };
    if let (Some(w), Some(h)) = (attr(&size[0]), attr(&size[1])) {
        return Some((w, h));
    }
    // `[,\s]` is a class: written out, the replacement above would nest brackets.
    let view_box = VIEW_BOX.get_or_init(|| {
        let s = js::SPACE_CLASS;
        Regex::new(&format!(
            r#"(?i)(?-u:\b)viewBox[{s}]*=[{s}]*["'][{s}]*[-0-9.]+[,{s}]+[-0-9.]+[,{s}]+([0-9.]+)[,{s}]+([0-9.]+)[{s}]*["']"#
        ))
        .ok()
    });
    let found = view_box.as_ref()?.captures(tag)?;
    let number = |i: usize| -> Option<f64> {
        let v: f64 = found.get(i)?.as_str().parse().ok()?;
        (v.is_finite() && v > 0.0).then_some(v)
    };
    Some((number(1)?, number(2)?))
}

/// `imageShapeFromBuffer`.
pub fn shape_from_bytes(b: &[u8]) -> Option<ImageShape> {
    type Detect = fn(&[u8]) -> Option<(u32, u32)>;
    let raster: [(&'static str, Detect); 4] = [("png", png), ("gif", gif), ("webp", webp), ("jpeg", jpeg)];
    for (format, detect) in raster {
        let Some((width, height)) = detect(b) else { continue };
        if width == 0 || height == 0 {
            continue;
        }
        let (width, height) = (f64::from(width), f64::from(height));
        return Some(ImageShape { width, height, ratio: height / width, vector: false, format: Some(format) });
    }
    let (width, height) = svg(b.get(..HEAD_BYTES).unwrap_or(b))?;
    Some(ImageShape { width, height, ratio: height / width, vector: true, format: None })
}

/// `imageShape`: reads the head, and the whole file only for a JPEG whose size lies further in.
pub fn shape_of_file(path: &Path) -> Option<ImageShape> {
    let mut head = Vec::new();
    std::fs::File::open(path).ok()?.take(HEAD_BYTES as u64).read_to_end(&mut head).ok()?;
    if head.is_empty() {
        return None;
    }
    shape_from_bytes(&head).or_else(|| {
        let cut = head.len() == HEAD_BYTES && head.starts_with(&[0xff, 0xd8, 0xff]);
        cut.then(|| std::fs::read(path).ok()).flatten().and_then(|whole| shape_from_bytes(&whole))
    })
}
