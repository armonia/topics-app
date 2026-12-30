//! `services/image-shape.ts`: format and size of an image, read from its bytes.
//! The one of `server-shared`.

use std::path::Path;

pub use topics_server_shared::services::image_shape::{image_shape_from_buffer as shape_from_bytes, ImageShape};

pub fn shape_of_file(path: &Path) -> Option<ImageShape> {
    topics_server_shared::services::image_shape::image_shape(path.to_str()?)
}
