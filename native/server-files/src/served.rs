//! What the host needs to serve a file from disk by its path.

use std::path::Path;

use crate::{paths, project_path, Host};

pub use crate::media::mime_type;

/// `/media/` and `/uploads/` serve their own folder, by where the file really is:
/// a link that leaves it is followed as `/api/media` follows it.
pub fn may_serve(host: &dyn Host, path: &Path) -> bool {
    crate::media::is_media_path(host, path) || project_path(host, &paths::text(path)).is_some()
}

/// `/preview/` reaches the known projects and the media folders, nothing else.
pub fn may_preview(host: &dyn Host, path: &Path) -> bool {
    project_path(host, &paths::text(path)).is_some() || crate::media::is_media_path(host, path)
}
