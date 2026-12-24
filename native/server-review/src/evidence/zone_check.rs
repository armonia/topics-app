//! Visual delivery check: the change must stay inside the zone the person named.
//!
//! The zone is a fenced ```` ```zone ```` block in the thread, one `x,y,w,h`
//! per line; the delivery attaches a `before` and an `after` of the same size.
//! It never judges whether the change inside the zone is right.

use std::path::Path;

use serde::Serialize;
use topics_server_core::rusqlite::{self, Connection};

use super::text::{base_name, group, is_match, js_regexes, to_fixed};
use crate::ports::evidence::{PngCodec, PortResult, Raster};

/// JavaScript numbers: a person may write any digits.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct ZoneRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// Share of the pixels outside the zone that may differ before the check is red.
pub const ZONE_OUTSIDE_THRESHOLD: f64 = 0.002;
/// Difference summed over RGB up to which two pixels count as equal.
const PIXEL_TOLERANCE: u32 = 24;

js_regexes! {
    ZONE_BLOCK = r"```zone\s*\n([\s\S]*?)```", "";
    RECT_LINE = r"^\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*$", "";
    BEFORE = "before|prima", "i";
    AFTER = "after|dopo", "i";
    PNG = r"\.png$", "i";
}

fn rect_of(line: &str) -> Option<ZoneRect> {
    let found = RECT_LINE.find(line)?;
    let number = |index| group(&found, line, index).and_then(|digits| digits.parse().ok());
    Some(ZoneRect { x: number(1)?, y: number(2)?, w: number(3)?, h: number(4)? })
}

/// Rectangles of the last zone block in the texts, oldest first. Other lines are ignored.
pub fn parse_zone<'t>(texts: impl IntoIterator<Item = &'t str>) -> Option<Vec<ZoneRect>> {
    let mut last = None;
    for text in texts {
        for found in ZONE_BLOCK.find_iter(text) {
            let rects: Vec<ZoneRect> = group(&found, text, 1).unwrap_or_default().split('\n').filter_map(rect_of).collect();
            if !rects.is_empty() {
                last = Some(rects);
            }
        }
    }
    last
}

#[derive(Debug, Clone, PartialEq)]
pub struct ZoneResult {
    pub red: bool,
    /// Fraction of the pixels outside the zone that changed.
    pub outside_ratio: f64,
    pub changed_outside: u64,
    pub size_mismatch: bool,
    /// The zone in blue, the changes outside it in red, the rest dimmed.
    pub map: Option<Raster>,
}

pub fn compare_outside_zone(before: &Raster, after: &Raster, rects: &[ZoneRect], threshold: f64) -> ZoneResult {
    if (before.width, before.height) != (after.width, after.height) {
        return ZoneResult { red: true, outside_ratio: 1.0, changed_outside: 0, size_mismatch: true, map: None };
    }
    let (width, height) = (after.width as usize, after.height as usize);
    let at = |data: &[u8], index: usize| data.get(index).copied().unwrap_or(0);
    let mut map = vec![0u8; width * height * 4];
    let (mut changed, mut outside_total) = (0u64, 0u64);
    for (index, pixel) in map.chunks_exact_mut(4).enumerate() {
        let (x, y) = ((index % width) as f64, (index / width) as f64);
        let offset = index * 4;
        let mut diff = 0u32;
        for (channel, shown) in pixel[..3].iter_mut().enumerate() {
            let value = at(&after.data, offset + channel);
            diff += u32::from(at(&before.data, offset + channel).abs_diff(value));
            // 128 + 128 does not fit a byte: a white pixel becomes black, as in Bun.
            *shown = 128u8.wrapping_add(value.div_ceil(2));
        }
        pixel[3] = 255;
        if !rects.iter().any(|r| x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) {
            outside_total += 1;
            if diff > PIXEL_TOLERANCE {
                changed += 1;
                pixel[..3].copy_from_slice(&[255, 0, 0]);
            }
        }
    }
    let mut paint = |x: f64, y: f64| {
        if x >= 0.0 && y >= 0.0 && x < width as f64 && y < height as f64 {
            let offset = (y as usize * width + x as usize) * 4;
            map[offset..offset + 3].copy_from_slice(&[0, 90, 255]);
        }
    };
    // Whole numbers of a side that fall on the picture.
    let side = |from: f64, length: f64, end: usize| (0..end).map(|v| v as f64).filter(move |v| *v >= from && *v < from + length);
    for r in rects {
        for x in side(r.x, r.w, width) {
            paint(x, r.y);
            paint(x, r.y + r.h - 1.0);
        }
        for y in side(r.y, r.h, height) {
            paint(r.x, y);
            paint(r.x + r.w - 1.0, y);
        }
    }
    let outside_ratio = if outside_total > 0 { changed as f64 / outside_total as f64 } else { 0.0 };
    ZoneResult {
        red: outside_ratio > threshold,
        outside_ratio,
        changed_outside: changed,
        size_mismatch: false,
        map: Some(Raster { width: after.width, height: after.height, data: map }),
    }
}

/// The latest attached `before` and `after` image from a list of paths, oldest first.
pub fn pick_before_after(paths: &[String]) -> Option<(String, String)> {
    let find = |word: &regress::Regex| paths.iter().rev().find(|p| is_match(&PNG, p) && is_match(word, base_name(p))).cloned();
    Some((find(&BEFORE)?, find(&AFTER)?))
}

/// The text and the attached files of a comment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ThreadMedia {
    pub content: String,
    pub media: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum ZoneCheckOutcome {
    /// No zone declared, or no pair of images that can be read.
    Skipped,
    Green { outside_ratio: f64 },
    Red { reason: String, map_path: Option<String>, before: String, after: String },
}

/// Runs the check over a card thread.
pub fn run_zone_check(png: &impl PngCodec, thread: &[ThreadMedia]) -> ZoneCheckOutcome {
    let Some(rects) = parse_zone(thread.iter().map(|c| c.content.as_str())) else { return ZoneCheckOutcome::Skipped };
    let media: Vec<String> = thread.iter().flat_map(|c| c.media.iter().cloned()).collect();
    let Some((before, after)) = pick_before_after(&media) else { return ZoneCheckOutcome::Skipped };
    let read = |path: &str| -> PortResult<Raster> { png.decode(&std::fs::read(path).map_err(|e| e.to_string())?) };
    let (Ok(first), Ok(second)) = (read(&before), read(&after)) else { return ZoneCheckOutcome::Skipped };
    let result = compare_outside_zone(&first, &second, &rects, ZONE_OUTSIDE_THRESHOLD);
    if !result.red {
        return ZoneCheckOutcome::Green { outside_ratio: result.outside_ratio };
    }
    let map_path = result.map.as_ref().and_then(|map| {
        let path = Path::new(&after).with_file_name(format!("zone-map-{}", base_name(&after)));
        std::fs::write(&path, png.encode(map).ok()?).ok()?;
        Some(path.to_string_lossy().into_owned())
    });
    let reason = if result.size_mismatch {
        "prima e dopo hanno dimensioni diverse: allegali alla stessa dimensione".into()
    } else {
        format!(
            "{} pixel cambiati fuori dalla zona ({}%, soglia {}%)",
            result.changed_outside,
            to_fixed(result.outside_ratio * 100.0, 2),
            to_fixed(ZONE_OUTSIDE_THRESHOLD * 100.0, 1)
        )
    };
    ZoneCheckOutcome::Red { reason, map_path, before, after }
}

/// The text and attached files of every comment of a card, oldest first.
pub fn read_thread_media(db: &Connection, task_id: &str) -> rusqlite::Result<Vec<ThreadMedia>> {
    let mut query =
        db.prepare_cached("SELECT content, media FROM task_comments WHERE task_id = ? AND kind IN ('comment','delivery') ORDER BY created_at ASC")?;
    let rows = query.query_map([task_id], |r| {
        let media: Option<String> = r.get(1)?;
        Ok(ThreadMedia { content: r.get(0)?, media: string_list(media.as_deref()).unwrap_or_default() })
    })?;
    rows.collect()
}

/// The strings of a JSON array column; `None` when it is not an array.
pub(super) fn string_list(raw: Option<&str>) -> Option<Vec<String>> {
    match serde_json::from_str(raw?).ok()? {
        serde_json::Value::Array(items) => Some(items.into_iter().filter_map(|v| if let serde_json::Value::String(s) = v { Some(s) } else { None }).collect()),
        _ => None,
    }
}
