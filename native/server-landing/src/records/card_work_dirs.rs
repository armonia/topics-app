//! `services/card-work-dirs.ts`: the folders a card says its work lives in, the
//! `dir:` lines of its description. Such a repository may be no project and have
//! no registered worktree, so nothing else on the board leads to it.

use std::path::{Component, Path, PathBuf};

/// `path.resolve` of an absolute path.
fn normalized(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// The checkout that holds `path`; the home and what is above it only when named itself.
fn checkout_of(path: &Path, home: &Path) -> Option<PathBuf> {
    let mut dir = path;
    while let Some(parent) = dir.parent() {
        if dir == home && dir != path {
            return None;
        }
        if dir.join(".git").exists() {
            return Some(dir.to_path_buf());
        }
        dir = parent;
    }
    None
}

/// The git checkouts named by the `dir:` lines that exist on this machine.
pub fn card_work_dirs(description: &str, home: &Path) -> Vec<String> {
    let quote = |c: char| matches!(c, '`' | '"' | '\'');
    let blank = |c: char| c == ' ' || c == '\t';
    let mut roots: Vec<String> = Vec::new();
    for line in description.lines() {
        let Some(written) = line.trim_start_matches(blank).strip_prefix("dir:") else {
            continue;
        };
        let written = written.trim_matches(blank);
        let written = written.strip_prefix(quote).unwrap_or(written);
        let written = written.strip_suffix(quote).unwrap_or(written);
        // A path may hold spaces, and a remark may follow it: the whole text first.
        let first = written
            .split(|c: char| quote(c) || c.is_whitespace())
            .next()
            .unwrap_or("");
        for text in [written, first] {
            let path = match text.strip_prefix('~') {
                Some("") => home.to_path_buf(),
                Some(rest) if rest.starts_with('/') => home.join(rest.trim_start_matches('/')),
                _ => PathBuf::from(text),
            };
            if !path.is_absolute() || !path.exists() {
                continue;
            }
            if let Some(root) = checkout_of(&normalized(&path), &normalized(home)) {
                let root = root.to_string_lossy().into_owned();
                if !roots.contains(&root) {
                    roots.push(root);
                }
            }
            break;
        }
    }
    roots
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_checkout_of_a_dir_line_is_found_and_the_home_is_not_searched_by_accident() {
        let home = std::env::temp_dir().join(format!("card-dirs-{}", std::process::id()));
        let repo = home.join("my notes");
        std::fs::create_dir_all(repo.join(".git")).expect("repository");
        std::fs::create_dir_all(repo.join("sub")).expect("folder");
        std::fs::create_dir_all(home.join("loose")).expect("folder");
        let text = |dir: &str| format!("Fix it.\n  dir: {dir}\n");
        let found = vec![repo.to_string_lossy().into_owned()];
        assert_eq!(card_work_dirs(&text("~/my notes/sub"), &home), found);
        assert_eq!(
            card_work_dirs(&text(&format!("`{}/sub`", repo.display())), &home),
            found
        );
        assert!(card_work_dirs(&text("~/loose"), &home).is_empty());
        std::fs::create_dir_all(home.join(".git")).expect("a home that is a repository");
        assert!(card_work_dirs(&text("~/loose"), &home).is_empty());
        let _ = std::fs::remove_dir_all(&home);
    }
}
