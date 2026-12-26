//! Matching a human project reference against candidates (`server/lib/project-ref.ts`).

use crate::pty_activity::js_trim;

#[derive(Debug, Clone, Default)]
pub struct ProjectRefCandidate {
    pub path: String,
    pub name: Option<String>,
    pub slug: Option<String>,
}

fn basename(path: &str) -> String {
    path.split('/').rfind(|s| !s.is_empty()).unwrap_or_default().to_lowercase()
}

/// Every matching path, strongest tier first: slug, name, folder name.
/// `slugify` is the project store's own.
pub fn match_project_ref_all(reference: &str, candidates: &[ProjectRefCandidate], slugify: impl Fn(&str) -> String) -> Vec<String> {
    let raw = js_trim(reference);
    if raw.is_empty() {
        return Vec::new();
    }
    let lower = raw.to_lowercase();
    let slug = slugify(raw);
    let by_slug = candidates.iter().filter(|c| c.slug.as_deref().is_some_and(|s| !s.is_empty() && s == slug));
    let by_name = candidates.iter().filter(|c| c.name.as_deref().is_some_and(|n| !n.is_empty() && n.to_lowercase() == lower));
    let by_folder = candidates.iter().filter(|c| basename(&c.path) == lower);
    let mut out: Vec<String> = Vec::new();
    for c in by_slug.chain(by_name).chain(by_folder) {
        if !out.contains(&c.path) {
            out.push(c.path.clone());
        }
    }
    out
}
