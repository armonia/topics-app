//! `server/services/image-shape.ts`: width and height of an image, read from
//! its header. In doubt the answer is `None`.

use std::fs::File;
use std::io::Read;

use regex::Regex;

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
pub struct ImageShape {
    pub width: f64,
    pub height: f64,
    /// height / width.
    pub ratio: f64,
    pub vector: bool,
    /// The container format, from the bytes; absent for a vector.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<&'static str>,
}

/// Enough for the header of every format here.
const HEAD_BYTES: usize = 64 * 1024;

fn read_head(path: &str) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    File::open(path).ok()?.take(HEAD_BYTES as u64).read_to_end(&mut bytes).ok()?;
    (!bytes.is_empty()).then_some(bytes)
}

fn byte(b: &[u8], at: usize) -> u32 {
    b.get(at).copied().map_or(0, u32::from)
}

fn le(b: &[u8], at: usize, len: usize) -> u32 {
    (0..len).map(|i| byte(b, at + i) << (8 * i)).sum()
}

fn be(b: &[u8], at: usize, len: usize) -> u32 {
    (0..len).map(|i| byte(b, at + i) << (8 * (len - 1 - i))).sum()
}

fn png(b: &[u8]) -> Option<(u32, u32)> {
    if b.len() < 24 || !b.starts_with(b"\x89PNG\r\n\x1a\n") || &b[12..16] != b"IHDR" {
        return None;
    }
    Some((be(b, 16, 4), be(b, 20, 4)))
}

fn gif(b: &[u8]) -> Option<(u32, u32)> {
    if b.len() < 10 || !(b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a")) {
        return None;
    }
    Some((le(b, 6, 2), le(b, 8, 2)))
}

fn jpeg(b: &[u8]) -> Option<(u32, u32)> {
    if b.len() < 4 || !b.starts_with(&[0xff, 0xd8]) {
        return None;
    }
    let mut i = 2;
    while i + 9 < b.len() {
        if b[i] != 0xff || b[i + 1] == 0xff {
            i += 1;
            continue;
        }
        let marker = b[i + 1];
        // SOF0-SOF15 carry the size; C4, C8 and CC are not SOF.
        if (0xc0..=0xcf).contains(&marker) && !matches!(marker, 0xc4 | 0xc8 | 0xcc) {
            return Some((be(b, i + 7, 2), be(b, i + 5, 2)));
        }
        if (0xd0..=0xd9).contains(&marker) {
            i += 2;
            continue;
        }
        if marker == 0xda {
            return None;
        }
        let len = be(b, i + 2, 2) as usize;
        if len < 2 {
            return None;
        }
        i += 2 + len;
    }
    None
}

fn webp(b: &[u8]) -> Option<(u32, u32)> {
    if b.len() < 30 || &b[..4] != b"RIFF" || &b[8..12] != b"WEBP" {
        return None;
    }
    match &b[12..16] {
        b"VP8X" => Some((le(b, 24, 3) + 1, le(b, 27, 3) + 1)),
        b"VP8 " => (b[23..26] == [0x9d, 0x01, 0x2a]).then(|| (le(b, 26, 2) & 0x3fff, le(b, 28, 2) & 0x3fff)),
        b"VP8L" if b[20] == 0x2f => {
            let bits = le(b, 21, 4);
            Some(((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1))
        }
        _ => None,
    }
}

/// `\s` of a JavaScript regex.
const SPACE: &str = r"[\t\n\x0B\x0C\r \u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}]";

/// A JavaScript `/i` regex without `u`: ASCII folding and ASCII word breaks;
/// `\s` is written `%s`.
fn js_regex(source: &str) -> Option<Regex> {
    Regex::new(&source.replace("%s", SPACE)).ok()
}

/// `Number()` of a run of digits and dots, when it is a positive length.
fn positive(s: &str) -> Option<f64> {
    s.parse::<f64>().ok().filter(|v| v.is_finite() && *v > 0.0)
}

fn svg(b: &[u8]) -> Option<(f64, f64)> {
    let text = String::from_utf8_lossy(b);
    let tag = js_regex(r"(?i-u:<svg\b)[^>]*>")?.find(&text)?.as_str();
    let attr = |name: &str| {
        let source = format!(r#"(?-u:\b)(?i-u:{name})%s*=%s*["']%s*([0-9.]+)%s*(?i-u:px)?%s*["']"#);
        positive(js_regex(&source)?.captures(tag)?.get(1)?.as_str())
    };
    if let (Some(w), Some(h)) = (attr("width"), attr("height")) {
        return Some((w, h));
    }
    let view_box = js_regex(
        r#"(?-u:\b)(?i-u:viewBox)%s*=%s*["']%s*[-0-9.]+(?:,|%s)+[-0-9.]+(?:,|%s)+([0-9.]+)(?:,|%s)+([0-9.]+)%s*["']"#,
    )?;
    let found = view_box.captures(tag)?;
    Some((positive(found.get(1)?.as_str())?, positive(found.get(2)?.as_str())?))
}

type Detector = fn(&[u8]) -> Option<(u32, u32)>;

const RASTER_DETECTORS: [(&str, Detector); 4] = [("png", png), ("gif", gif), ("webp", webp), ("jpeg", jpeg)];

/// The same question on bytes already in hand.
pub fn image_shape_from_buffer(b: &[u8]) -> Option<ImageShape> {
    let shape = |width: f64, height: f64, format: Option<&'static str>| ImageShape { width, height, ratio: height / width, vector: format.is_none(), format };
    for (format, detect) in RASTER_DETECTORS {
        match detect(b) {
            Some((w, h)) if w > 0 && h > 0 => return Some(shape(w.into(), h.into(), Some(format))),
            _ => {}
        }
    }
    let (w, h) = svg(&b[..b.len().min(HEAD_BYTES)])?;
    Some(shape(w, h, None))
}

/// The size of a PNG, JPEG, GIF, WebP or SVG file; the format comes from the
/// bytes, not from the name.
pub fn image_shape(path: &str) -> Option<ImageShape> {
    let head = read_head(path)?;
    let shape = image_shape_from_buffer(&head);
    // A JPEG whose APP segments fill the window before its SOF.
    let cut = head.len() == HEAD_BYTES && head.starts_with(&[0xff, 0xd8, 0xff]);
    if shape.is_some() || !cut {
        return shape;
    }
    image_shape_from_buffer(&std::fs::read(path).ok()?)
}

/// Bytes per pixel under which a raster image shows nothing.
pub const BLANK_DENSITY_FLOOR: f64 = 0.01;

pub fn is_blank_like_image(bytes: f64, width: f64, height: f64, vector: bool) -> bool {
    let pixels = width * height;
    if pixels <= 0.0 || bytes <= 0.0 || vector {
        return false;
    }
    bytes / pixels < BLANK_DENSITY_FLOOR
}
