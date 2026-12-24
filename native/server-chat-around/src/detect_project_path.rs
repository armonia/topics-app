//! Guessing the project folder of a chat from its messages
//! (`server/lib/detect-project-path.ts`).

use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use topics_server_core::paths;

pub trait FsProbe {
    fn exists(&self, path: &str) -> bool;
    fn is_dir(&self, path: &str) -> bool;
}

/// The real disk.
pub struct RealFs;

impl FsProbe for RealFs {
    fn exists(&self, path: &str) -> bool {
        Path::new(path).exists()
    }
    fn is_dir(&self, path: &str) -> bool {
        Path::new(path).is_dir()
    }
}

#[derive(Debug, Clone)]
pub struct Message {
    pub role: String,
    pub content: String,
}

/// In priority order. ASCII case folding and classes, JavaScript's `\s`.
static PATTERNS: LazyLock<[Regex; 3]> = LazyLock::new(|| {
    let s = r"[\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";
    let path = r"(?-u:[A-Za-z0-9_./-])+";
    [
        format!(r"(?i-u:in|to|at|from|create|mkdir|cd){s}+(/(?i-u:tmp|users|home|var|opt|srv)/{path})"),
        format!(r"(?i-u:in|to|at|from|create|mkdir|cd){s}+(~/{path})"),
        format!(r"(?i-u:project|app|directory|folder|dir){s}+(?i-u:at|in|is)?{s}*(/{path})"),
    ]
    .map(|p| Regex::new(&p).expect("constant pattern"))
});

fn candidates_in(text: &str, home: &str) -> Vec<String> {
    let mut out = Vec::new();
    for pattern in PATTERNS.iter() {
        for found in pattern.captures_iter(text) {
            let Some(raw) = found.get(1) else { continue };
            let mut p = raw.as_str().trim_end_matches(['.', ',', ';', ':', '!', '?', ')']).to_string();
            if let Some(tail) = p.strip_prefix("~/") {
                // `path.join` normalizes and keeps a trailing slash.
                let slash = tail.ends_with('/');
                let mut joined = paths::text(&paths::resolve(Path::new(home).join(tail.trim_start_matches('/'))));
                if slash && !joined.ends_with('/') {
                    joined.push('/');
                }
                p = joined;
            }
            // Fewer than two levels is a root, not a project.
            if p.split('/').filter(|part| !part.is_empty()).count() >= 2 {
                out.push(p);
            }
        }
    }
    out
}

pub fn detect_project_path(messages: &[Message], fs: &dyn FsProbe, home: &str) -> Option<String> {
    let all = messages.iter().map(|m| m.content.as_str()).collect::<Vec<_>>().join("\n");
    if let Some(found) = candidates_in(&all, home).into_iter().find(|c| fs.exists(c) && fs.is_dir(c)) {
        return Some(found);
    }
    // The fallback, on the person's words only: a folder about to be born.
    let asked = messages.iter().filter(|m| m.role == "user").map(|m| m.content.as_str()).collect::<Vec<_>>().join("\n");
    candidates_in(&asked, home).into_iter().find(|c| {
        let parent = Path::new(c).parent().map(paths::text).unwrap_or_default();
        !fs.exists(c) && fs.is_dir(&parent)
    })
}
