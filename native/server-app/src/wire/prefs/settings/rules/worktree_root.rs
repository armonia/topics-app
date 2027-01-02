//! The root of the worktrees as Settings writes it: judged by the same code the
//! worktrees use, on every system, with the reason in words.

use std::path::Path;

use topics_server_worktrees::lifecycle::{normalize_worktree_root, worktree_root_refusal, Machine, RootRefusal};

fn machine(home: &Path) -> Machine {
    Machine { home: home.to_path_buf(), temp: std::env::temp_dir() }
}

/// The canonical form of a typed root, `None` when refused by its path alone.
pub fn normalize(raw: &str, home: &Path) -> Option<String> {
    normalize_worktree_root(raw, &machine(home)).map(|root| root.to_string_lossy().into_owned())
}

fn reason(refusal: RootRefusal) -> (&'static str, &'static str) {
    match refusal {
        RootRefusal::Relative => ("relative", "the folder must be an absolute path"),
        RootRefusal::Temp => ("temp", "a temp folder: the system cleans it under live checkouts"),
        RootRefusal::FilesystemRoot => ("filesystem-root", "the root of a disk"),
        RootRefusal::Home => ("home", "the home folder"),
        RootRefusal::HomeAncestor => ("home-ancestor", "a folder that contains the home folder"),
        RootRefusal::System => ("system", "a system folder"),
        RootRefusal::InsideProject => ("inside-project", "inside a project's repository"),
        RootRefusal::ContainsProject => ("contains-project", "it contains a project"),
        RootRefusal::NotEmpty => ("not-empty", "it already holds files that are not Topics' worktrees"),
    }
}

/// The root to store, or the reason it is refused: its code and its words.
pub fn judge(raw: &str, home: &Path, projects: &[String], default_root: &Path) -> Result<String, (&'static str, &'static str)> {
    let machine = machine(home);
    let ours = |root: &Path| {
        std::fs::symlink_metadata(root.join(".topics-worktree-root")).is_ok_and(|m| m.is_file())
            || normalize_worktree_root(&default_root.to_string_lossy(), &machine).is_some_and(|default| default == root)
    };
    worktree_root_refusal(raw, projects, ours, &machine).map(|root| root.to_string_lossy().into_owned()).map_err(reason)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn code(raw: &str, home: &str, project: &str) -> Result<String, &'static str> {
        judge(raw, Path::new(home), &[project.into()], &Path::new(home).join("wt")).map_err(|e| e.0)
    }

    /// @covers WORKTREE-STD-01
    #[cfg(unix)]
    #[test]
    fn home_temp_and_projects_are_refused_by_reason() {
        let judged = |raw: &str| code(raw, "/home/somebody", "/data/work/app");
        for (raw, want) in [("rel", "relative"), ("~", "home"), ("/home", "home-ancestor"), ("/", "filesystem-root"), ("/tmp/x", "temp"), ("/usr/local", "system"), ("/data/work/app/w", "inside-project"), ("/data/work", "contains-project")] {
            assert_eq!(judged(raw), Err(want), "{raw}");
        }
        assert_eq!(judged("~/trees"), Ok("/home/somebody/trees".to_string()));
    }

    /// @covers WORKTREE-STD-01
    #[cfg(windows)]
    #[test]
    fn a_windows_folder_is_accepted_or_refused_by_reason() {
        let judged = |raw: &str| code(raw, r"Q:\People\somebody", r"Q:\work\app");
        for (raw, want) in [("rel", "relative"), ("~", "home"), (r"Q:\People", "home-ancestor"), (r"Q:\", "filesystem-root"), (r"C:\Windows\x", "system"), (r"q:\WORK\app\w", "inside-project"), (r"Q:\work", "contains-project")] {
            assert_eq!(judged(raw), Err(want), "{raw}");
        }
        assert_eq!(judged(r"Q:\trees"), Ok(r"Q:\trees".to_string()));
        assert_eq!(judged(r"~\trees"), Ok(r"Q:\People\somebody\trees".to_string()));
    }
}
