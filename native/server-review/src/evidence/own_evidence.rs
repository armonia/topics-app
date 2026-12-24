//! Is the picture on a card somebody's evidence, which an automatic screenshot
//! must not replace? A delivery sheet and an earlier automatic shot are not.

use super::text::trim;
use crate::ports::evidence::MediaPaths;

/// A regular, non-empty file.
pub fn preview_file_exists(path: &str) -> bool {
    std::fs::metadata(path).is_ok_and(|stats| stats.is_file() && stats.len() > 0)
}

/// True when the card points at independent, durable evidence we can keep.
pub fn is_durable_preview_evidence(media: &impl MediaPaths, current: Option<&str>, exists: impl Fn(&str) -> bool) -> bool {
    let path = trim(current.unwrap_or_default());
    if path.is_empty() || media.is_delivery_sheet(path) || media.is_auto_captured(path) {
        return false;
    }
    media.is_previewable(path) && exists(path)
}

/// `explain`: a person asked for the shot again, so nothing is protected.
pub fn holds_own_evidence(media: &impl MediaPaths, current: Option<&str>, explain: bool, exists: impl Fn(&str) -> bool) -> bool {
    !explain && is_durable_preview_evidence(media, current, exists)
}
