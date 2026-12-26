//! `shared/media-kind.ts`: what an attached file is, decided by its extension.
//! `isPdfPath` is called by the client alone.

use std::sync::LazyLock;

use regex::Regex;

use crate::shared::views_util::js_trim;

/// The folder of the delivery sheets the server draws by itself.
pub const DELIVERY_SHEET_DIR: &str = "task-sheets";
/// The folder of the photos the server takes by itself.
pub const AUTO_PREVIEW_DIR: &str = "task-previews";

fn pattern(source: &str) -> Regex {
    Regex::new(&format!(r"(?i-u){source}(?:\?|#|\z)")).expect("a fixed pattern")
}

static VIDEO: LazyLock<Regex> = LazyLock::new(|| pattern(r"\.(?:webm|mp4|mov|m4v)"));
static IMAGE: LazyLock<Regex> = LazyLock::new(|| pattern(r"\.(?:png|jpe?g|gif|webp|svg|avif)"));
// `(?u:..)`: the class must still match any character, not one byte.
static DELIVERY_SHEET: LazyLock<Regex> = LazyLock::new(|| pattern(&format!(r"/{DELIVERY_SHEET_DIR}/(?u:[^/]+)\.svg")));
static AUTO_PREVIEW: LazyLock<Regex> = LazyLock::new(|| pattern(&format!(r"/{AUTO_PREVIEW_DIR}/(?u:[^/]+)\.(?:png|jpe?g|webp)")));

pub fn is_video_path(path: Option<&str>) -> bool {
    path.is_some_and(|p| VIDEO.is_match(p))
}

pub fn is_image_path(path: Option<&str>) -> bool {
    path.is_some_and(|p| IMAGE.is_match(p))
}

/// Can it be the preview of a delivery: an image or a clip.
pub fn is_previewable_path(path: Option<&str>) -> bool {
    is_image_path(path) || is_video_path(path)
}

pub fn is_delivery_sheet_path(path: Option<&str>) -> bool {
    path.is_some_and(|p| DELIVERY_SHEET.is_match(js_trim(p)))
}

pub fn is_auto_captured_preview(path: Option<&str>) -> bool {
    path.is_some_and(|p| AUTO_PREVIEW.is_match(js_trim(p)))
}
