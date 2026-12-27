//! The size of every picture a message shows, sent along with the message and
//! never stored (`server/lib/media-size.ts`).

use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::path::Path;
use std::sync::{LazyLock, Mutex};
use std::time::SystemTime;

use regex::Regex;
use serde_json::{Map, Value};
use topics_server_core::paths;

use crate::ports::{ImageShapes, MediaPaths};
use crate::tool_output_store::text::js_trim;

/// The spaces of the JavaScript `\s`.
macro_rules! space {
    () => {
        r"\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}"
    };
}

static MEDIA_MARKER: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(concat!("MEDIA:([^", space!(), "]+)")).ok());
static ATTACHED: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(concat!(r"\[Attached file:[", space!(), r"]*([^\]]+)\]")).ok());
static MARKDOWN_TARGET: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(concat!(r"(!?)\[[^\]]*\]\([", space!(), r"]*<?([^)", space!(), r">]+)>?")).ok());
static VIDEO_EXT: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?i-u)\.(webm|mp4|mov|m4v)$").ok());
static SERVED: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^/api/media\?path=([^&#]+)").ok());
static REMOTE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^(?i-u:data|blob|https?):").ok());
static RASTER_EXT: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?i-u)\.(png|jpe?g|gif|webp)$").ok());

/// A path as it is on disk: the markdown parser percent-encodes the addresses it
/// hands over. `whole`: as `decodeURI`, which leaves the reserved marks encoded. A
/// stray `%` is taken as written.
fn path_of_href(href: &str, whole: bool) -> String {
    let bytes = href.as_bytes();
    let (mut out, mut at) = (Vec::with_capacity(bytes.len()), 0);
    while at < bytes.len() {
        if bytes[at] != b'%' {
            out.push(bytes[at]);
            at += 1;
            continue;
        }
        let code = href.get(at + 1..at + 3).filter(|h| h.bytes().all(|b| b.is_ascii_hexdigit())).and_then(|h| u8::from_str_radix(h, 16).ok());
        let Some(code) = code else { return href.to_string() };
        if whole && b";/?:@&=+$,#".contains(&code) {
            out.extend_from_slice(&bytes[at..at + 3]);
        } else {
            out.push(code);
        }
        at += 3;
    }
    String::from_utf8(out).unwrap_or_else(|_| href.to_string())
}

/// The file on disk of a clip named by a markdown link or image (`localClipPath`):
/// not a web address, not another route of the app.
fn local_clip_path(href: &str) -> Option<String> {
    let served = SERVED.as_ref()?.captures(href).and_then(|c| c.get(1));
    let mut path = served.map_or_else(|| path_of_href(href, true), |m| path_of_href(m.as_str(), false));
    if path.starts_with("uploads/") || path.starts_with("./uploads/") {
        path = format!("/uploads/{}", path.rsplit("uploads/").next().unwrap_or_default());
    }
    let rest = path.strip_prefix('/')?;
    let routed = rest.starts_with('/') || rest.starts_with("api/") || rest.starts_with("preview/");
    (!routed && VIDEO_EXT.as_ref()?.is_match(&path)).then_some(path)
}

/// The path a markdown image, or a link to a clip, is drawn under.
fn markdown_media_path(src: &str, image: bool) -> Option<String> {
    let clip = local_clip_path(src);
    if clip.is_some() || !image {
        return clip;
    }
    if REMOTE.as_ref()?.is_match(src) {
        return None;
    }
    let mut path = src.to_string();
    if !path.starts_with('/') {
        if let Some((_, after)) = path.rsplit_once("uploads/") {
            path = format!("/uploads/{after}");
        }
    }
    ["/uploads/", "/Users/", "/tmp/"].iter().any(|root| path.starts_with(root)).then_some(path)
}

fn collect(text: &str, into: &mut Vec<String>) {
    if !text.contains("MEDIA:") && !text.contains("[Attached file:") && !text.contains("](") {
        return;
    }
    let groups = |re: &'static LazyLock<Option<Regex>>| {
        re.as_ref().into_iter().flat_map(|re| re.captures_iter(text)).filter_map(|c| c.get(1).map(|m| m.as_str()))
    };
    into.extend(groups(&MEDIA_MARKER).map(str::to_string));
    into.extend(groups(&ATTACHED).map(|p| js_trim(p).to_string()));
    if text.contains("](") {
        let targets = MARKDOWN_TARGET.as_ref().into_iter().flat_map(|re| re.captures_iter(text));
        into.extend(targets.filter_map(|c| markdown_media_path(c.get(2)?.as_str(), c.get(1).is_some_and(|bang| bang.as_str() == "!"))));
    }
}

/// The raster images and the clips a message draws, by the key the client looks them up with.
pub fn image_paths_of(msg: &Value) -> Vec<String> {
    let mut found = Vec::new();
    if let Some(content) = msg.get("content").and_then(Value::as_str) {
        collect(content, &mut found);
    }
    for block in msg.get("blocks").and_then(Value::as_array).into_iter().flatten() {
        if block.get("kind").and_then(Value::as_str) != Some("tool") {
            if let Some(text) = block.get("text").and_then(Value::as_str) {
                collect(text, &mut found);
            }
        }
    }
    for path in msg.get("media").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
        found.push(path.to_string());
    }
    let mut seen = std::collections::HashSet::new();
    found.retain(|p| seen.insert(p.clone()) && [&RASTER_EXT, &VIDEO_EXT].iter().any(|ext| ext.as_ref().is_some_and(|re| re.is_match(p))));
    found
}

/// EXIF orientation of a JPEG, 1 when absent or unreadable.
pub fn jpeg_orientation(b: &[u8]) -> u16 {
    if b.len() < 4 || b[0] != 0xff || b[1] != 0xd8 {
        return 1;
    }
    let mut i = 2;
    while i + 4 <= b.len() {
        if b[i] != 0xff {
            return 1;
        }
        let marker = b[i + 1];
        if marker == 0xda || marker == 0xd9 {
            return 1;
        }
        let len = usize::from(u16::from_be_bytes([b[i + 2], b[i + 3]]));
        if len < 2 {
            return 1;
        }
        if marker == 0xe1 && i + 4 + len - 2 <= b.len() && b.get(i + 4..i + 10) == Some(&b"Exif\0\0"[..]) {
            return tiff_orientation(b.get(i + 10..i + 2 + len).unwrap_or_default());
        }
        i += 2 + len;
    }
    1
}

fn tiff_orientation(t: &[u8]) -> u16 {
    if t.len() < 8 {
        return 1;
    }
    let le = match &t[..2] {
        b"II" => true,
        b"MM" => false,
        _ => return 1,
    };
    let u16_at = |o: usize| {
        let pair = [t.get(o).copied().unwrap_or(0), t.get(o + 1).copied().unwrap_or(0)];
        if le { u16::from_le_bytes(pair) } else { u16::from_be_bytes(pair) }
    };
    let quad = [t[4], t[5], t[6], t[7]];
    let directory = if le { u32::from_le_bytes(quad) } else { u32::from_be_bytes(quad) } as usize;
    if directory.saturating_add(2) > t.len() {
        return 1;
    }
    for k in 0..usize::from(u16_at(directory)) {
        let entry = directory + 2 + k * 12;
        if entry + 12 > t.len() {
            return 1;
        }
        if u16_at(entry) == 0x0112 {
            let v = u16_at(entry + 8);
            return if (1..=8).contains(&v) { v } else { 1 };
        }
    }
    1
}

const HEAD_BYTES: u64 = 64 * 1024;

fn read_head(file: &str) -> Option<Vec<u8>> {
    let mut head = Vec::new();
    std::fs::File::open(file).ok()?.take(HEAD_BYTES).read_to_end(&mut head).ok()?;
    (!head.is_empty()).then_some(head)
}

/// Where on disk a path named by a message lives, or `None` when the server
/// would refuse to send it.
pub fn media_file_of(path: &str, uploads_dir: &str, allowed: &dyn MediaPaths) -> Option<String> {
    if let Some(tail) = path.strip_prefix("/uploads/") {
        let root = paths::resolve(uploads_dir);
        // `resolve(join(root, tail))`: an absolute-looking tail stays below the root.
        let file = paths::join(&root, tail);
        return (file != root && file.starts_with(&root)).then(|| paths::text(&file));
    }
    if !Path::new(path).is_absolute() {
        return None;
    }
    let file = paths::text(&paths::resolve(path));
    allowed.is_path_allowed(&file).then_some(file)
}

/// Sizes already read, by file and mtime; bounded, oldest first out.
const CACHE_MAX: usize = 1000;

#[derive(Default)]
struct Cache {
    entries: HashMap<String, (SystemTime, Option<(f64, f64)>)>,
    order: VecDeque<String>,
}

#[derive(Default)]
pub struct MediaSizer {
    cache: Mutex<Cache>,
}

fn read_size(shapes: &dyn ImageShapes, file: &str) -> Option<(f64, f64)> {
    if VIDEO_EXT.as_ref().is_some_and(|re| re.is_match(file)) {
        return crate::clip_size::clip_size(file);
    }
    let shape = shapes.shape(file)?;
    let format = shape.format.as_deref().filter(|f| !f.is_empty())?;
    if shape.vector {
        return None;
    }
    if format == "jpeg" && read_head(file).is_some_and(|head| jpeg_orientation(&head) >= 5) {
        return Some((shape.height, shape.width));
    }
    Some((shape.width, shape.height))
}

impl MediaSizer {
    fn cached_size(&self, shapes: &dyn ImageShapes, file: &str) -> Option<(f64, f64)> {
        let meta = std::fs::metadata(file).ok()?;
        if !meta.is_file() {
            return None;
        }
        let mtime = meta.modified().ok()?;
        let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((at, size)) = cache.entries.get(file) {
            if *at == mtime {
                return *size;
            }
        }
        let size = read_size(shapes, file);
        if cache.entries.insert(file.to_string(), (mtime, size)).is_some() {
            cache.order.retain(|f| f != file);
        }
        cache.order.push_back(file.to_string());
        if cache.entries.len() > CACHE_MAX {
            if let Some(oldest) = cache.order.pop_front() {
                cache.entries.remove(&oldest);
            }
        }
        size
    }

    /// `{path: [width, height]}` of the pictures a message draws, `None` when none is known.
    pub fn media_sizes_of(&self, msg: &Value, uploads_dir: &str, allowed: &dyn MediaPaths, shapes: &dyn ImageShapes) -> Option<Value> {
        let mut out = Map::new();
        for path in image_paths_of(msg) {
            let size = media_file_of(&path, uploads_dir, allowed).and_then(|file| self.cached_size(shapes, &file));
            if let Some((w, h)) = size {
                out.insert(path, Value::from(vec![w, h]));
            }
        }
        (!out.is_empty()).then_some(Value::Object(out))
    }

    /// The message or frame with `mediaSizes` added when a size is known.
    pub fn with_media_sizes(&self, mut msg: Value, uploads_dir: &str, allowed: &dyn MediaPaths, shapes: &dyn ImageShapes) -> Value {
        if let Some(sizes) = self.media_sizes_of(&msg, uploads_dir, allowed, shapes) {
            if let Some(object) = msg.as_object_mut() {
                object.insert("mediaSizes".into(), sizes);
            }
        }
        msg
    }
}

#[cfg(test)]
mod clip_tests {
    use super::*;

    /// @covers MEDIA-06
    #[test]
    fn a_link_to_a_clip_is_measured_and_a_web_address_is_not() {
        let said = "see [the take](/tmp/a%20take.mp4) and ![shot](uploads/x.png), [served](/api/media?path=%2Ftmp%2Fb.webm), [route](/api/x.mp4), [web](https://x/y.mp4), [doc](/tmp/readme.md)";
        assert_eq!(image_paths_of(&serde_json::json!({ "content": said })), ["/tmp/a take.mp4", "/uploads/x.png", "/tmp/b.webm"]);
    }
}
