//! Images in a turn. Port of `image-normalize.ts` (the one place image bytes
//! are made safe to send), of the image half of `toolResultContent`
//! (`agent-loop.ts`), of `image-shape.ts` (the format and size come from the
//! BYTES, never from a name) and of the history rules of `compaction.ts`:
//! the budget that prunes the oldest images, and the strip of every image
//! after a 413.
//!
//! On macOS every raster image is re-encoded to JPEG with `sips`, shrunk only
//! when its long edge is over the cap; elsewhere an image goes out as it came
//! when it is within both caps. What cannot be made safe becomes TEXT naming
//! the problem, never an image block the API would refuse.
//!
//! Not ported: the image share of the token estimate (`estimateImageTokensTotal`),
//! so compaction here counts an image as nothing.

use base64::Engine;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::Duration;

const MAX_IMAGE_EDGE: f64 = 1568.0;
const HARD_IMAGE_EDGE: f64 = 2000.0;
const MAX_IMAGE_BASE64_CHARS: usize = 5 * 1024 * 1024;
const JPEG_QUALITY: &str = "80";
const SIPS_TIMEOUT: Duration = Duration::from_secs(20);
const HEAD_BYTES: usize = 64 * 1024;
pub const IMAGE_HISTORY_BYTE_BUDGET: usize = 20 * 1024 * 1024;
pub const IMAGE_HISTORY_COUNT_BUDGET: usize = 20;
const IMAGE_HISTORY_COUNT_TARGET: usize = 10;
const IMAGE_HISTORY_BYTE_TARGET: usize = 10 * 1024 * 1024;

/// One image a tool surfaced, before it is made safe to send.
pub struct RawImage {
    pub label: String,
    pub bytes: Vec<u8>,
}

#[derive(Clone, Copy, Debug)]
pub struct Shape {
    pub width: f64,
    pub height: f64,
    pub vector: bool,
    pub format: Option<&'static str>,
}

fn be32(b: &[u8], i: usize) -> u32 {
    u32::from_be_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]])
}
fn be16(b: &[u8], i: usize) -> u32 {
    u16::from_be_bytes([b[i], b[i + 1]]) as u32
}
fn le16(b: &[u8], i: usize) -> u32 {
    u16::from_le_bytes([b[i], b[i + 1]]) as u32
}
fn le32(b: &[u8], i: usize) -> u32 {
    u32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]])
}

fn png(b: &[u8]) -> Option<(u32, u32)> {
    if b.len() < 24 || !b.starts_with(b"\x89PNG\r\n\x1a\n") || &b[12..16] != b"IHDR" {
        return None;
    }
    Some((be32(b, 16), be32(b, 20)))
}

fn gif(b: &[u8]) -> Option<(u32, u32)> {
    if b.len() < 10 || !(b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a")) {
        return None;
    }
    Some((le16(b, 6), le16(b, 8)))
}

fn jpeg(b: &[u8]) -> Option<(u32, u32)> {
    if b.len() < 4 || b[0] != 0xff || b[1] != 0xd8 {
        return None;
    }
    let mut i = 2;
    while i + 9 < b.len() {
        if b[i] != 0xff {
            i += 1;
            continue;
        }
        let marker = b[i + 1];
        if marker == 0xff {
            i += 1;
            continue;
        }
        let is_sof = (0xc0..=0xcf).contains(&marker) && marker != 0xc4 && marker != 0xc8 && marker != 0xcc;
        if is_sof {
            return Some((be16(b, i + 7), be16(b, i + 5)));
        }
        if marker == 0xd8 || (0xd0..=0xd9).contains(&marker) {
            i += 2;
            continue;
        }
        if marker == 0xda {
            return None;
        }
        let len = be16(b, i + 2) as usize;
        if len < 2 {
            return None;
        }
        i += 2 + len;
    }
    None
}

fn webp(b: &[u8]) -> Option<(u32, u32)> {
    if b.len() < 30 || &b[0..4] != b"RIFF" || &b[8..12] != b"WEBP" {
        return None;
    }
    match &b[12..16] {
        b"VP8X" => {
            let w = b[24] as u32 | (b[25] as u32) << 8 | (b[26] as u32) << 16;
            let h = b[27] as u32 | (b[28] as u32) << 8 | (b[29] as u32) << 16;
            Some((w + 1, h + 1))
        }
        b"VP8 " => {
            if b[23] != 0x9d || b[24] != 0x01 || b[25] != 0x2a {
                return None;
            }
            Some((le16(b, 26) & 0x3fff, le16(b, 28) & 0x3fff))
        }
        b"VP8L" => {
            if b[20] != 0x2f {
                return None;
            }
            let bits = le32(b, 21);
            Some(((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1))
        }
        _ => None,
    }
}

fn svg(b: &[u8]) -> Option<(f64, f64)> {
    static OPEN: OnceLock<Regex> = OnceLock::new();
    static VIEWBOX: OnceLock<Regex> = OnceLock::new();
    let text = String::from_utf8_lossy(&b[..b.len().min(HEAD_BYTES)]).into_owned();
    let tag = OPEN.get_or_init(|| Regex::new(r"(?i)<svg\b[^>]*>").unwrap()).find(&text)?.as_str().to_string();
    let attr = |name: &str| -> Option<f64> {
        let re = Regex::new(&format!(r#"(?i)\b{name}\s*=\s*["']\s*([0-9.]+)\s*(px)?\s*["']"#)).ok()?;
        let v: f64 = re.captures(&tag)?.get(1)?.as_str().parse().ok()?;
        (v.is_finite() && v > 0.0).then_some(v)
    };
    if let (Some(w), Some(h)) = (attr("width"), attr("height")) {
        return Some((w, h));
    }
    let vb = VIEWBOX.get_or_init(|| Regex::new(r#"(?i)\bviewBox\s*=\s*["']\s*[-0-9.]+[,\s]+[-0-9.]+[,\s]+([0-9.]+)[,\s]+([0-9.]+)\s*["']"#).unwrap());
    let c = vb.captures(&tag)?;
    let (w, h): (f64, f64) = (c[1].parse().ok()?, c[2].parse().ok()?);
    (w.is_finite() && h.is_finite() && w > 0.0 && h > 0.0).then_some((w, h))
}

/// `imageShapeFromBuffer`: the format and size, read from the bytes.
pub fn shape_of(b: &[u8]) -> Option<Shape> {
    let detectors: [(&'static str, fn(&[u8]) -> Option<(u32, u32)>); 4] = [("png", png), ("gif", gif), ("webp", webp), ("jpeg", jpeg)];
    for (format, detect) in detectors {
        if let Some((w, h)) = detect(b) {
            if w > 0 && h > 0 {
                return Some(Shape { width: w as f64, height: h as f64, vector: false, format: Some(format) });
            }
        }
    }
    let (w, h) = svg(b)?;
    Some(Shape { width: w, height: h, vector: true, format: None })
}

/// A number the way JavaScript prints it: no trailing `.0`.
fn num(v: f64) -> String {
    if v.fract() == 0.0 {
        format!("{}", v as i64)
    } else {
        v.to_string()
    }
}

/// `imageCaption`: what `read_file` writes beside an image.
pub fn caption(path: &str, shape: &Shape) -> String {
    format!("{path} ({}x{}, image attached)", num(shape.width), num(shape.height))
}

/// The path in a caption, anchored on its `(WxH, image attached)` tail.
fn path_from_caption(text: &str) -> Option<String> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^(.+) \(\d+x\d+, image attached\)(?:\n|$)").unwrap());
    re.captures(text).map(|c| c[1].to_string())
}

// `image-views.ts`: how many times a chat has looked at an image, counted in
// the history, and what is left when it goes. The strings match to the byte.

/// Above this many looks the read is refused (healthy chats reach 8).
pub const MAX_IMAGE_VIEWS: usize = 8;
const VIEWED: &str = "[image already viewed, no longer in context";
const NOT_SHOWN: &str = "[image not shown: the request could not carry it";

/// CRC32 (the zlib one) and length of the file's bytes.
pub fn content_id(bytes: &[u8]) -> String {
    let crc = !bytes.iter().fold(!0u32, |c, &b| (0..8).fold(c ^ u32::from(b), |c, _| (c >> 1) ^ (0xEDB8_8320 & 0u32.wrapping_sub(c & 1))));
    format!("{crc:08x}-{:x}", bytes.len())
}

/// The lines `read_file` writes under the caption. `views`: looks before this one.
pub fn view_note(id: &str, views: usize) -> String {
    let count = if views > 0 { format!(" Opened {} of {MAX_IMAGE_VIEWS} times in this chat.", views + 1) } else { String::new() };
    format!("[image id {id}] Write down what you see now: older images leave the context.{count}")
}

pub fn refusal(path: &str) -> String {
    format!("refused: you have already opened this image {MAX_IMAGE_VIEWS} times in this chat ({path}). It will not be shown again: conclude with what you have.")
}

pub fn is_placeholder(text: &str) -> bool {
    text.starts_with(VIEWED) || text.starts_with(NOT_SHOWN)
}

fn viewed_id(content: &Value) -> Option<&str> {
    static IN_CAPTION: OnceLock<Regex> = OnceLock::new();
    static ANYWHERE: OnceLock<Regex> = OnceLock::new();
    let text = match content.as_array() {
        Some(blocks) => blocks.iter().find(|b| b["type"] == "text")?["text"].as_str()?,
        None => content.as_str()?,
    };
    let re = if text.starts_with(VIEWED) {
        ANYWHERE.get_or_init(|| Regex::new(r"\[image id ([0-9a-f]+-[0-9a-f]+)\]").unwrap())
    } else {
        IN_CAPTION.get_or_init(|| Regex::new(r"^.+ \(\d+x\d+, image attached\)\n\[image id ([0-9a-f]+-[0-9a-f]+)\]").unwrap())
    };
    re.captures(text).and_then(|c| c.get(1)).map(|m| m.as_str())
}

/// How many tool results, in the history and in the round under way, were a look at image `id`.
pub fn count_views(history: &[Value], round: &[Value], id: &str) -> usize {
    let past = history.iter().filter_map(|m| m["content"].as_array()).flatten();
    past.chain(round).filter(|b| b["type"] == "tool_result" && viewed_id(&b["content"]) == Some(id)).count()
}

/// A reply after message `index` means a request carried it.
pub fn was_sent(history: &[Value], index: usize) -> bool {
    history.iter().skip(index + 1).any(|m| m["role"] == "assistant")
}

enum Normalized {
    Image { media_type: String, data: String },
    Text(String),
}

/// Re-encodes to JPEG with `sips`, shrinking only when the long edge is over the cap.
async fn recompress(bytes: &[u8], shape: &Shape) -> Option<Vec<u8>> {
    let dir = std::env::temp_dir().join(format!("topics-img-rs-{}-{}", std::process::id(), crate::turn::now_ms()));
    std::fs::create_dir_all(&dir).ok()?;
    let ext = match shape.format {
        Some("png") => ".png",
        Some("jpeg") => ".jpg",
        Some("gif") => ".gif",
        Some("webp") => ".webp",
        _ => "",
    };
    let (input, output) = (dir.join(format!("in{ext}")), dir.join("out.jpg"));
    let result = async {
        std::fs::write(&input, bytes).ok()?;
        let mut cmd = tokio::process::Command::new("/usr/bin/sips");
        cmd.args(["-s", "format", "jpeg", "-s", "formatOptions", JPEG_QUALITY]);
        if shape.width.max(shape.height) > MAX_IMAGE_EDGE {
            cmd.args(["-Z", &(MAX_IMAGE_EDGE as u32).to_string()]);
        }
        cmd.arg(&input).arg("--out").arg(&output).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).kill_on_drop(true);
        let status = tokio::time::timeout(SIPS_TIMEOUT, cmd.status()).await.ok()?.ok()?;
        if !status.success() {
            return None;
        }
        std::fs::read(&output).ok()
    }
    .await;
    let _ = std::fs::remove_dir_all(&dir);
    result
}

fn base64_len(n: usize) -> usize {
    n.div_ceil(3) * 4
}

async fn normalize(bytes: &[u8], label: &str) -> Normalized {
    let Some(shape) = shape_of(bytes) else {
        return Normalized::Text(format!("{label}: formato immagine non riconosciuto (i byte non corrispondono a nessun formato noto)"));
    };
    if shape.vector || shape.format.is_none() {
        return Normalized::Text(format!(
            "{label}: SVG {}x{}, che l'API non accetta come immagine; il sorgente:\n{}",
            num(shape.width),
            num(shape.height),
            String::from_utf8_lossy(bytes)
        ));
    }
    let b64 = base64::engine::general_purpose::STANDARD;
    if !cfg!(target_os = "macos") {
        if shape.width.max(shape.height) <= HARD_IMAGE_EDGE && base64_len(bytes.len()) <= MAX_IMAGE_BASE64_CHARS {
            return Normalized::Image { media_type: format!("image/{}", shape.format.unwrap_or("png")), data: b64.encode(bytes) };
        }
        return Normalized::Text(format!(
            "{label}: immagine {}x{} di {} byte, oltre i limiti dell'API ({}px, 5 MB); senza macOS (sips) qui non si riduce, non inviata",
            num(shape.width),
            num(shape.height),
            bytes.len(),
            HARD_IMAGE_EDGE as u32
        ));
    }
    let Some(resized) = recompress(bytes, &shape).await else {
        return Normalized::Text(format!(
            "{label}: immagine non ridimensionabile (sips non è riuscito a convertire questo {}), non inviata per evitare un rifiuto dell'API",
            shape.format.unwrap_or("formato")
        ));
    };
    match shape_of(&resized) {
        Some(out) if out.width <= HARD_IMAGE_EDGE && out.height <= HARD_IMAGE_EDGE => {
            Normalized::Image { media_type: "image/jpeg".into(), data: b64.encode(&resized) }
        }
        _ => Normalized::Text(format!("{label}: l'immagine ridimensionata supera comunque il limite di {}px, non inviata", HARD_IMAGE_EDGE as u32)),
    }
}

/// The content of a tool_result that carries images: the caption (with a note
/// for every image that could not be sent) and the image blocks, or just text.
pub async fn tool_result_content(text: &str, images: &[RawImage]) -> Value {
    let mut blocks: Vec<Value> = Vec::new();
    let mut notes: Vec<String> = Vec::new();
    for img in images {
        match normalize(&img.bytes, &img.label).await {
            Normalized::Image { media_type, data } => {
                blocks.push(json!({"type":"image","source":{"type":"base64","media_type":media_type,"data":data}}));
            }
            Normalized::Text(t) => notes.push(t),
        }
    }
    let joined = if notes.is_empty() { text.to_string() } else { format!("{text}\n\n{}", notes.join("\n")) };
    let clipped = crate::tools::clip_result(&joined);
    if blocks.is_empty() {
        return Value::String(clipped);
    }
    let mut all = vec![json!({"type":"text","text":clipped})];
    all.extend(blocks);
    Value::Array(all)
}

fn image_count(blocks: &[Value]) -> (usize, usize) {
    blocks.iter().filter(|c| c["type"] == "image").fold((0, 0), |(n, bytes), c| (n + 1, bytes + c["source"]["data"].as_str().map_or(0, str::len)))
}

fn has_image(blocks: &[Value]) -> bool {
    blocks.iter().any(|b| b["type"] == "image")
}

/// What replaces a pruned image. `seen` false: it was dropped before any
/// request carried it, so it is not a look and carries no id.
fn placeholder(blocks: &[Value], seen: bool) -> String {
    let caption = blocks.iter().find(|b| b["type"] == "text").and_then(|b| b["text"].as_str());
    let path = caption.and_then(|t| {
        path_from_caption(t).or_else(|| serde_json::from_str::<Value>(t).ok().and_then(|v| v["path"].as_str().map(str::to_string)))
    });
    let at = path.map(|p| format!(": {p}")).unwrap_or_default();
    if !seen {
        return format!("{NOT_SHOWN}{at}. Read it again, a few images at a time]");
    }
    let id = caption.and_then(|t| viewed_id(&Value::String(t.to_string())).map(|i| format!(" [image id {i}]"))).unwrap_or_default();
    format!("{VIEWED}{at}{id}. What you concluded about it above still holds]")
}

/// How many base64 characters cover the header `shape_of` reads.
const SHAPE_HEAD_B64_CHARS: usize = (64 * 1024 * 4usize).div_ceil(3);
/// The weight of an image whose size cannot be read.
const IMAGE_TOKEN_FALLBACK: usize = 1600;

/// `estimateImageTokens`: the API's own formula, from the size in the header.
fn image_tokens(data: &str) -> usize {
    let head = data.get(..SHAPE_HEAD_B64_CHARS).unwrap_or(data);
    // Whole groups only: a cut one decodes to nothing here, and the header comes long before it.
    let bytes = base64::engine::general_purpose::STANDARD.decode(&head[..head.len() / 4 * 4]).unwrap_or_default();
    match shape_of(&bytes) {
        Some(s) => ((s.width / 28.0).ceil() * (s.height / 28.0).ceil()) as usize,
        None => IMAGE_TOKEN_FALLBACK,
    }
}

/// `estimateImageTokensTotal` of one message: images live inside tool results only.
pub fn message_tokens(m: &Value) -> usize {
    let results = m["content"].as_array().into_iter().flatten().filter_map(|b| b["content"].as_array());
    results.flatten().filter(|b| b["type"] == "image").filter_map(|b| b["source"]["data"].as_str()).map(image_tokens).sum()
}

/// The content that replaces a tool result with images; none when it has no image.
pub fn placeholder_of(block: &Value, seen: bool) -> Option<Value> {
    let inner = block["content"].as_array().filter(|a| block["type"] == "tool_result" && has_image(a))?;
    Some(Value::String(placeholder(inner, seen)))
}

/// `(message index, block index, count, bytes)` of every tool_result that carries an image.
fn image_refs(history: &[Value]) -> Vec<(usize, usize, usize, usize)> {
    let mut refs = Vec::new();
    for (mi, m) in history.iter().enumerate() {
        let Some(content) = m["content"].as_array() else { continue };
        for (bi, b) in content.iter().enumerate() {
            let Some(inner) = b["content"].as_array().filter(|_| b["type"] == "tool_result") else { continue };
            let (n, bytes) = image_count(inner);
            if n > 0 {
                refs.push((mi, bi, n, bytes));
            }
        }
    }
    refs
}

fn replace_blocks(history: &mut [Value], targets: &HashSet<(usize, usize)>) {
    for &(mi, bi) in targets {
        let seen = was_sent(history, mi);
        let Some(block) = history.get_mut(mi).and_then(|m| m["content"].get_mut(bi)) else { continue };
        if let Some(text) = placeholder_of(block, seen) {
            block["content"] = text;
        }
    }
}

/// `enforceImageHistoryBudget`: past either budget, the OLDEST images become placeholders until both targets are met; the newest stays.
pub fn enforce_budget(history: &mut [Value]) {
    let refs = image_refs(history);
    let Some(newest) = refs.last().copied() else { return };
    let mut count: usize = refs.iter().map(|r| r.2).sum();
    let mut bytes: usize = refs.iter().map(|r| r.3).sum();
    if count <= IMAGE_HISTORY_COUNT_BUDGET && bytes <= IMAGE_HISTORY_BYTE_BUDGET {
        return;
    }
    let mut targets = HashSet::new();
    for r in &refs {
        if (r.0, r.1) == (newest.0, newest.1) {
            continue;
        }
        if count <= IMAGE_HISTORY_COUNT_TARGET && bytes <= IMAGE_HISTORY_BYTE_TARGET {
            break;
        }
        targets.insert((r.0, r.1));
        count -= r.2;
        bytes -= r.3;
    }
    replace_blocks(history, &targets);
}

/// `stripAllImages`: the last resort after a 413. True when anything was removed.
pub fn strip_all(history: &mut [Value]) -> bool {
    let targets: HashSet<(usize, usize)> = image_refs(history).into_iter().map(|r| (r.0, r.1)).collect();
    replace_blocks(history, &targets);
    !targets.is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG_1X1: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

    fn png_bytes() -> Vec<u8> {
        base64::engine::general_purpose::STANDARD.decode(PNG_1X1).unwrap()
    }

    #[test]
    fn the_shape_comes_from_the_bytes() {
        let s = shape_of(&png_bytes()).unwrap();
        assert_eq!((s.width, s.height, s.format), (1.0, 1.0, Some("png")));
        assert!(shape_of(b"this is not a picture\n").is_none());
        let s = shape_of(br#"<svg width="10" height="5.5"></svg>"#).unwrap();
        assert!(s.vector && s.format.is_none());
        assert_eq!(num(s.height), "5.5");
    }

    fn history_with(n: usize) -> Vec<Value> {
        (0..n)
            .map(|i| {
                json!({"role":"user","content":[{"type":"tool_result","tool_use_id":format!("t{i}"),"content":[
                    {"type":"text","text":format!("p{i}.png (1x1, image attached)")},
                    {"type":"image","source":{"type":"base64","media_type":"image/png","data":PNG_1X1}}]}]})
            })
            .collect()
    }

    #[test]
    fn past_the_count_budget_the_oldest_leave_a_placeholder_and_the_newest_stays() {
        let mut h = history_with(21);
        h.push(json!({"role":"assistant","content":"seen"}));
        enforce_budget(&mut h);
        assert_eq!(h[0]["content"][0]["content"], "[image already viewed, no longer in context: p0.png. What you concluded about it above still holds]");
        assert!(h[20]["content"][0]["content"].is_array());
        let left = image_refs(&h).iter().map(|r| r.2).sum::<usize>();
        assert_eq!(left, 10);
    }

    /// What the API can read back: a mark finds an entry an earlier request
    /// wrote at one of the 20 blocks behind it, over an identical prefix.
    fn messages_read_back(history: &[Value], written: &mut HashSet<String>) -> usize {
        let mut prefixes: Vec<(usize, String, bool)> = Vec::new();
        let mut so_far = String::new();
        for (mi, m) in history.iter().enumerate() {
            for b in m["content"].as_array().unwrap() {
                let mut bare = b.clone();
                let marked = bare.as_object_mut().unwrap().shift_remove("cache_control").is_some();
                so_far.push_str(&format!("{}{bare}", m["role"]));
                prefixes.push((mi + 1, so_far.clone(), marked));
            }
        }
        let marks: Vec<usize> = (0..prefixes.len()).filter(|i| prefixes[*i].2).collect();
        let hit = marks.iter().filter_map(|&i| (i.saturating_sub(20)..=i).rev().find(|&j| written.contains(&prefixes[j].1))).max();
        written.extend(marks.iter().map(|&i| prefixes[i].1.clone()));
        hit.map_or(0, |i| prefixes[i].0)
    }

    /// Thirty rounds of plain work, then one image a round. Returns what each
    /// request read back of its messages, and the first image's message.
    fn rounds_with_images(fourth_mark: bool) -> (Vec<usize>, usize) {
        let mut history = vec![json!({"role":"user","content":[{"type":"text","text":"go"}]})];
        let (mut written, mut read) = (HashSet::new(), Vec::new());
        for i in 0..51 {
            // Before the prune: the message right behind the oldest live image.
            let anchor = image_refs(&history).first().map(|r| r.0 - 1);
            enforce_budget(&mut history);
            crate::cache::mark_history(&mut history);
            if let Some(at) = anchor.filter(|_| fourth_mark) {
                let blocks = history[at]["content"].as_array_mut().unwrap();
                blocks.last_mut().unwrap()["cache_control"] = crate::cache::mark();
            }
            read.push(messages_read_back(&history, &mut written));
            history.push(json!({"role":"assistant","content":[{"type":"tool_use","id":format!("t{i}"),"name":"read_file","input":{}}]}));
            history.push(match i {
                0..30 => json!({"role":"user","content":[{"type":"tool_result","tool_use_id":format!("t{i}"),"content":"text"}]}),
                _ => history_with(1).remove(0),
            });
        }
        // The 21st image is in the history now: the next request prunes.
        let first = image_refs(&history)[0].0;
        let anchor = first - 1;
        enforce_budget(&mut history);
        crate::cache::mark_history(&mut history);
        if fourth_mark {
            history[anchor]["content"].as_array_mut().unwrap().last_mut().unwrap()["cache_control"] = crate::cache::mark();
        }
        read.push(messages_read_back(&history, &mut written));
        (read, first)
    }

    /// The defect: the request that prunes reads back no message, not even those
    /// before the first image, because no mark is left near them. The fourth
    /// mark the API allows, set right before the oldest live image, reads them all.
    #[test]
    fn a_prune_rewrites_every_message_unless_a_mark_sits_before_the_oldest_image() {
        let (today, _) = rounds_with_images(false);
        assert!(today[50] > 90, "an ordinary round reads the conversation back: {}", today[50]);
        assert_eq!(today[51], 0, "the round that prunes reads none of it");
        let (marked, first) = rounds_with_images(true);
        assert_eq!(marked[51], first, "with the fourth mark, all that precedes the first image");
    }

    #[test]
    fn a_strip_takes_every_image_and_reports_whether_it_found_one() {
        let mut h = history_with(2);
        assert!(strip_all(&mut h));
        assert!(!serde_json::to_string(&h).unwrap().contains(PNG_1X1));
        assert!(!strip_all(&mut h));
    }

    #[test]
    fn an_image_counts_as_viewed_until_and_after_it_leaves_and_an_unsent_one_does_not() {
        let id = content_id(&png_bytes());
        let text = format!("{}\n{}", caption("a.png", &shape_of(&png_bytes()).unwrap()), view_note(&id, 0));
        let block = json!({"type":"tool_result","tool_use_id":"t","content":[
            {"type":"text","text":text},{"type":"image","source":{"data":PNG_1X1}}]});
        assert_eq!(count_views(&[], std::slice::from_ref(&block), &id), 1);
        let gone = json!({"type":"tool_result","content":placeholder_of(&block, true).unwrap()});
        assert_eq!(count_views(&[json!({"role":"user","content":[gone]})], &[], &id), 1);
        let unsent = json!({"type":"tool_result","content":placeholder_of(&block, false).unwrap()});
        assert_eq!(count_views(&[], std::slice::from_ref(&unsent), &id), 0);
        assert_eq!(content_id(b"123456789"), "cbf43926-9");
    }

    #[test]
    fn a_caption_names_the_path_back() {
        let s = shape_of(&png_bytes()).unwrap();
        let c = caption("a b (1).png", &s);
        assert_eq!(c, "a b (1).png (1x1, image attached)");
        assert_eq!(path_from_caption(&c).as_deref(), Some("a b (1).png"));
    }
}
