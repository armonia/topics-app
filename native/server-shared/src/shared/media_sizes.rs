//! `shared/media-sizes.ts`: the size of each picture a message draws.

use std::collections::BTreeMap;

/// `[width, height]` in CSS pixels.
pub type MediaSize = [f64; 2];

/// By the path the client looks the picture up with.
pub type MediaSizes = BTreeMap<String, MediaSize>;
