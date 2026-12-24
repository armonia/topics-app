//! `image-normalize.ts`: the one place image bytes are made safe to send.

use std::path::Path;
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;

use base64::Engine;
use regex::Regex;
use serde::Serialize;

use super::shape::{shape_from_bytes, ImageShape};

pub const MAX_IMAGE_EDGE: u32 = 1568;
pub const HARD_IMAGE_EDGE: u32 = 2000;
pub const MAX_IMAGE_BASE64_CHARS: usize = 5 * 1024 * 1024;
const JPEG_QUALITY: u32 = 80;
const SIPS_TIMEOUT: Duration = Duration::from_millis(20_000);

/// The caption `read_file` writes beside an image.
pub fn image_caption(path: &str, width: f64, height: f64) -> String {
    let n = topics_server_core::js::number;
    format!("{path} ({}x{}, image attached)", n(width), n(height))
}

/// The path in an `image_caption`.
pub fn path_from_image_caption(text: &str) -> Option<&str> {
    static CAPTION: OnceLock<Option<Regex>> = OnceLock::new();
    // JavaScript's `.` stops at every line terminator, `\d` is ASCII.
    let re = CAPTION.get_or_init(|| Regex::new(r"^([^\n\r\x{2028}\x{2029}]+) \([0-9]+x[0-9]+, image attached\)(?:\n|$)").ok());
    re.as_ref()?.captures(text)?.get(1).map(|m| m.as_str())
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NormalizedImage {
    #[serde(rename = "mediaType")]
    pub media_type: String,
    pub data: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum NormalizeOutcome {
    Image { image: NormalizedImage, shape: ImageShape },
    Text { text: String },
}

/// Re-encodes to JPEG with `sips`, shrinking only past `MAX_IMAGE_EDGE` (`-Z` also scales up).
async fn recompress(bytes: &[u8], shape: &ImageShape) -> Option<Vec<u8>> {
    let mut random = [0u8; 8];
    getrandom::fill(&mut random).ok()?;
    let dir = std::env::temp_dir().join(format!("topics-img-{:016x}", u64::from_le_bytes(random)));
    let mut builder = tokio::fs::DirBuilder::new();
    #[cfg(unix)]
    builder.mode(0o700);
    builder.create(&dir).await.ok()?;
    let out = sips(&dir, bytes, shape).await;
    let _ = tokio::fs::remove_dir_all(&dir).await;
    out
}

async fn sips(dir: &Path, bytes: &[u8], shape: &ImageShape) -> Option<Vec<u8>> {
    let extension = match shape.format {
        Some("png") => ".png",
        Some("jpeg") => ".jpg",
        Some("gif") => ".gif",
        Some("webp") => ".webp",
        _ => "",
    };
    let input = dir.join(format!("in{extension}"));
    let output = dir.join("out.jpg");
    tokio::fs::write(&input, bytes).await.ok()?;
    let mut command = tokio::process::Command::new("/usr/bin/sips");
    command.args(["-s", "format", "jpeg", "-s", "formatOptions", &JPEG_QUALITY.to_string()]);
    if shape.width.max(shape.height) > f64::from(MAX_IMAGE_EDGE) {
        command.args(["-Z", &MAX_IMAGE_EDGE.to_string()]);
    }
    command.arg(&input).arg("--out").arg(&output).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true);
    let status = tokio::time::timeout(SIPS_TIMEOUT, command.status()).await.ok()?.ok()?;
    if !status.success() {
        return None;
    }
    tokio::fs::read(&output).await.ok()
}

/// A safe image block, or the text saying why there is none. `darwin` says
/// whether `sips` exists, so the other rules can be exercised anywhere.
pub async fn normalize_image(bytes: &[u8], label: &str, darwin: bool) -> NormalizeOutcome {
    let n = topics_server_core::js::number;
    let text = |text: String| NormalizeOutcome::Text { text };
    let Some(shape) = shape_from_bytes(bytes) else {
        return text(format!("{label}: formato immagine non riconosciuto (i byte non corrispondono a nessun formato noto)")); // allow-italian: text the model reads
    };
    let (width, height) = (n(shape.width), n(shape.height));
    let Some(format) = shape.format.filter(|_| !shape.vector) else {
        let source = String::from_utf8_lossy(bytes);
        return text(format!("{label}: SVG {width}x{height}, che l'API non accetta come immagine; il sorgente:\n{source}")); // allow-italian: text the model reads
    };
    let base64 = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);
    let hard = f64::from(HARD_IMAGE_EDGE);
    if !darwin {
        if shape.width.max(shape.height) <= hard && bytes.len().div_ceil(3) * 4 <= MAX_IMAGE_BASE64_CHARS {
            let image = NormalizedImage { media_type: format!("image/{format}"), data: base64(bytes) };
            return NormalizeOutcome::Image { image, shape };
        }
        return text(format!("{label}: immagine {width}x{height} di {} byte, oltre i limiti dell'API ({HARD_IMAGE_EDGE}px, 5 MB); senza macOS (sips) qui non si riduce, non inviata", bytes.len())); // allow-italian: text the model reads
    }
    let Some(resized) = recompress(bytes, &shape).await else {
        return text(format!("{label}: immagine non ridimensionabile (sips non è riuscito a convertire questo {format}), non inviata per evitare un rifiuto dell'API")); // allow-italian: text the model reads
    };
    match shape_from_bytes(&resized).filter(|s| s.width <= hard && s.height <= hard) {
        Some(out) => NormalizeOutcome::Image { image: NormalizedImage { media_type: "image/jpeg".into(), data: base64(&resized) }, shape: out },
        None => text(format!("{label}: l'immagine ridimensionata supera comunque il limite di {HARD_IMAGE_EDGE}px, non inviata")), // allow-italian: text the model reads
    }
}
