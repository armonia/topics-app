//! `shared/project-name.ts`: the name of a project nobody registered.

/// What is written when the project cannot be told.
pub const UNKNOWN_PROJECT_NAME: &str = "Progetto sconosciuto";

fn is_uuid(s: &str) -> bool {
    let parts: Vec<&str> = s.split('-').collect();
    parts.len() == 5 && parts.iter().zip([8, 4, 4, 4, 12]).all(|(p, n)| p.len() == n && p.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// A POSIX or Windows absolute path.
fn is_absolute_path(s: &str) -> bool {
    let b = s.as_bytes();
    s.starts_with('/') || s.starts_with("\\\\") || (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/'))
}

/// The readable name carried by a project id, or `None` when it has none.
pub fn project_name_from_id(project_id: &str) -> Option<String> {
    if is_absolute_path(project_id) {
        let folder = project_id.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or("");
        return (!folder.is_empty()).then(|| folder.to_string());
    }
    if is_uuid(project_id) {
        return None;
    }
    let without_hash = match project_id.rsplit_once('-') {
        Some((head, tail)) if !tail.is_empty() => head,
        _ => project_id,
    };
    let code = without_hash.len() >= 12 && without_hash.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-');
    (!code).then(|| without_hash.to_string())
}

pub fn unregistered_project_name(project_id: &str) -> String {
    project_name_from_id(project_id).unwrap_or_else(|| UNKNOWN_PROJECT_NAME.to_string())
}
