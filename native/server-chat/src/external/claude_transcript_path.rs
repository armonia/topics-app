//! `scripts/lib/usage/claude-transcript-path.ts`: where a Claude Code session's
//! transcript lives under `<home>/.claude/projects`.

use std::path::{Path, PathBuf};

use topics_server_core::paths;

/// Every UTF-16 unit that is not an ASCII letter or digit becomes `-`.
pub fn claude_project_dir_name(cwd: &str) -> String {
    let mut out = String::with_capacity(cwd.len());
    for c in cwd.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else {
            out.extend(std::iter::repeat_n('-', c.len_utf16()));
        }
    }
    out
}

fn projects_root(home: &Path) -> PathBuf {
    home.join(".claude").join("projects")
}

/// The names a transcript can be filed under: the resolved cwd first, then the raw one.
pub fn claude_transcript_candidates(home: &Path, cwd: &str, session_id: &str) -> Vec<PathBuf> {
    let name = |dir: &str| projects_root(home).join(claude_project_dir_name(dir)).join(format!("{session_id}.jsonl"));
    let raw = name(cwd);
    // `realpathSync("")` of Bun answers the working directory.
    match paths::real(Path::new(if cwd.is_empty() { "." } else { cwd })) {
        Ok(real) => {
            let resolved = name(&paths::text(&real));
            if resolved == raw {
                vec![raw]
            } else {
                vec![resolved, raw]
            }
        }
        Err(_) => vec![raw],
    }
}

/// The candidate that exists, else the raw name.
pub fn claude_transcript_path(home: &Path, cwd: &str, session_id: &str) -> PathBuf {
    let mut candidates = claude_transcript_candidates(home, cwd, session_id);
    match candidates.iter().position(|c| c.exists()) {
        Some(at) => candidates.swap_remove(at),
        None => candidates.pop().unwrap_or_default(),
    }
}

/// The transcript wherever the CLI filed it: the current cwd first, then every folder.
pub fn find_claude_transcript(home: &Path, cwd: &str, session_id: &str) -> Option<PathBuf> {
    let here = claude_transcript_path(home, cwd, session_id);
    if here.exists() {
        return Some(here);
    }
    let mut dirs: Vec<PathBuf> = std::fs::read_dir(projects_root(home)).ok()?.filter_map(|e| Some(e.ok()?.path())).collect();
    dirs.sort();
    dirs.into_iter().map(|dir| dir.join(format!("{session_id}.jsonl"))).find(|c| c.exists())
}

pub struct OrphanCheck<'a> {
    pub home: &'a Path,
    pub cwd: Option<&'a str>,
    pub claude_session_id: Option<&'a str>,
    pub updated_at_ms: f64,
    pub now_ms: f64,
    pub grace_ms: f64,
    pub transcript_exists: &'a dyn Fn(&Path) -> bool,
    /// `find_claude_transcript`, when the caller has it.
    pub find_anywhere: Option<&'a dyn Fn(&str) -> bool>,
}

/// Is the transcript missing where the provider will resume from? False whenever
/// that cannot be proven.
pub fn is_transcript_orphaned(check: &OrphanCheck) -> bool {
    let (Some(id), Some(cwd)) = (check.claude_session_id.filter(|s| !s.is_empty()), check.cwd.filter(|s| !s.is_empty())) else { return false };
    if check.updated_at_ms > 0.0 && check.now_ms - check.updated_at_ms < check.grace_ms {
        return false;
    }
    if (check.transcript_exists)(&claude_transcript_path(check.home, cwd, id)) {
        return false;
    }
    !check.find_anywhere.is_some_and(|find| find(id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_is_orphaned_only_when_that_can_be_proven() {
        let check = |id: Option<&str>, updated: f64, exists: bool| {
            is_transcript_orphaned(&OrphanCheck {
                home: Path::new("/nowhere"),
                cwd: Some("/a_b.c"),
                claude_session_id: id,
                updated_at_ms: updated,
                now_ms: 1000.0,
                grace_ms: 100.0,
                transcript_exists: &|_| exists,
                find_anywhere: None,
            })
        };
        assert!(check(Some("s"), 0.0, false));
        assert!(!check(None, 0.0, false));
        assert!(!check(Some("s"), 990.0, false));
        assert!(!check(Some("s"), 0.0, true));
        assert_eq!(claude_project_dir_name("/a_b.c"), "-a-b-c");
    }
}
