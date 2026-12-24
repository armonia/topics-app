//! `server/lib/canonical-project-path.ts`: a project's identity is the
//! directory, so a link is resolved once, when the path comes in.

use std::path::Path;

use topics_server_files::paths;

use crate::server::data_dir::node_join;
use crate::services::app_settings::js_trim;

/// `home` is the user's home folder.
pub fn canonical_project_path(raw: &str, home: &str) -> String {
    let raw = js_trim(raw);
    if raw.is_empty() {
        return String::new();
    }
    let expanded = if raw == "~" {
        home.to_string()
    } else if let Some(rest) = raw.strip_prefix("~/") {
        node_join(&[home, rest])
    } else {
        raw.to_string()
    };
    // `/(.)\/+$/`: trailing slashes go, the root stays.
    let trimmed = expanded.trim_end_matches('/');
    let abs = if trimmed.is_empty() && !expanded.is_empty() { "/" } else { trimmed };
    match paths::real(Path::new(abs)) {
        Ok(found) => paths::text(&found),
        Err(_) => abs.to_string(),
    }
}
