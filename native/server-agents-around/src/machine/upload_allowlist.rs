//! `server/lib/upload-allowlist.ts`: which files `browser_upload` may read.
//! Pure: the caller passes real paths. The refusals are read by people, in the
//! language Bun writes them.

use std::path::Path;

use topics_server_files::paths;

use super::js_trim;

pub fn is_inside_root(candidate: &str, root: &str) -> bool {
    paths::is_inside(Path::new(candidate), Path::new(root))
}

#[derive(Default)]
pub struct UploadRootsInput {
    pub media_dirs: Vec<String>,
    pub uploads_dir: Option<String>,
    pub project_paths: Vec<String>,
    /// `TOPICS_UPLOAD_ROOTS`.
    pub extra_roots: Vec<String>,
}

/// The allowed roots, resolved and without repeats. None means no upload.
pub fn upload_allowed_roots(input: &UploadRootsInput) -> Vec<String> {
    let all = input.media_dirs.iter().chain(input.uploads_dir.iter()).chain(input.project_paths.iter()).chain(input.extra_roots.iter());
    let mut out: Vec<String> = Vec::new();
    for root in all {
        let trimmed = js_trim(root);
        if trimmed.is_empty() {
            continue;
        }
        let abs = paths::text(&paths::resolve(trimmed));
        // `/`, or a whole drive on Windows, as a root would cancel the allowlist in silence.
        // Bun compares with the separator alone and lets `D:\` through.
        if Path::new(&abs).parent().is_some() && !out.contains(&abs) {
            out.push(abs);
        }
    }
    out
}

/// Whether a real path (symlinks already resolved) may be uploaded.
pub fn check_upload_path(real_path: &str, roots: &[String]) -> Result<(), String> {
    if roots.is_empty() {
        return Err("browser_upload: nessuna radice consentita configurata. Nessun file può essere caricato. Definisci TOPICS_UPLOAD_ROOTS o registra il progetto.".into()); // allow-italian: the answer of Bun
    }
    if roots.iter().any(|r| is_inside_root(real_path, r)) {
        return Ok(());
    }
    Err(format!(
        "browser_upload: percorso fuori dalle radici consentite: {real_path}. Radici attese: {}. Se il file serve davvero, spostalo sotto una di queste (o aggiungi la radice a TOPICS_UPLOAD_ROOTS).", // allow-italian: the answer of Bun
        roots.join(", ")
    ))
}

pub fn parse_extra_roots(raw: Option<&str>) -> Vec<String> {
    raw.unwrap_or("").split(':').map(js_trim).filter(|s| !s.is_empty()).map(str::to_owned).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers AUTHGATE-02
    #[test]
    fn roots_are_contained_not_prefixes() {
        let roots = upload_allowed_roots(&UploadRootsInput {
            media_dirs: vec!["/h/media".into()],
            extra_roots: vec![" ".into(), "/".into(), "/h/media/".into()],
            ..Default::default()
        });
        assert_eq!(roots, [paths::text(&paths::resolve("/h/media"))], "neither the empty one nor the whole disk");
        #[cfg(windows)]
        assert!(upload_allowed_roots(&UploadRootsInput { extra_roots: vec!["C:\\".into()], ..Default::default() }).is_empty());
        let real = |path: &str| paths::text(&paths::resolve(path));
        assert!(check_upload_path(&real("/h/media/a.png"), &roots).is_ok());
        assert!(check_upload_path(&real("/h/media-stolen/s"), &roots).is_err());
        assert!(check_upload_path("/h/media/a.png", &[]).is_err());
        assert_eq!(parse_extra_roots(Some("/a: /b :")), ["/a", "/b"]);
    }
}
