//! Does a change on the disk say nothing to git? A project may hold a folder that never
//! rests and that git ignores (the server's own database, inside its own repository):
//! each write there asked for a whole status, which could only answer the same.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, PoisonError};
use std::time::{Duration, Instant, SystemTime};

use crate::paths;

/// The rules outside the project (`core.excludesFile`, `info/exclude`) are looked at again after this.
const KEEP: Duration = Duration::from_secs(60);
/// Past this many answers the memory starts again.
const MAX_ANSWERS: usize = 4096;

type Stamp = Option<(SystemTime, u64)>;

struct Known {
    at: Instant,
    /// A file added by force is tracked inside an ignored folder.
    index: Stamp,
    /// Ignored whole: what is below them too.
    ignored: HashSet<PathBuf>,
}

static KNOWN: LazyLock<Mutex<HashMap<PathBuf, Known>>> = LazyLock::new(Mutex::default);

fn index_stamp(dir: &Path) -> Stamp {
    let git = dir.ancestors().find_map(crate::watch::git_dir)?;
    let meta = std::fs::metadata(git.join("index")).ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

/// Is every one of `changed` a path git ignores, with nothing tracked in it? In doubt, no.
pub fn all_ignored(dir: &Path, changed: &[PathBuf]) -> bool {
    all_ignored_by(dir, changed, &|paths| topics_native::ignored_by_git(&paths::text(dir), paths).ok())
}

fn all_ignored_by(dir: &Path, changed: &[PathBuf], ask: &dyn Fn(&[&Path]) -> Option<Vec<Option<usize>>>) -> bool {
    let mut all = KNOWN.lock().unwrap_or_else(PoisonError::into_inner);
    if changed.is_empty() || changed.iter().any(|p| p.file_name().is_some_and(|name| name == ".gitignore")) {
        all.remove(dir);
        return false;
    }
    let index = index_stamp(dir);
    if index.is_none() || all.get(dir).is_some_and(|k| k.index != index || k.at.elapsed() > KEEP || k.ignored.len() > MAX_ANSWERS) {
        all.remove(dir);
    }
    let known = all.entry(dir.to_path_buf()).or_insert_with(|| Known { at: Instant::now(), index, ignored: HashSet::new() });
    let unknown: Vec<&Path> = changed.iter().map(PathBuf::as_path).filter(|p| !p.ancestors().any(|a| known.ignored.contains(a))).collect();
    if unknown.is_empty() {
        return true;
    }
    let answers = ask(&unknown).unwrap_or_default();
    let mut every = answers.len() == unknown.len();
    for (path, answer) in unknown.into_iter().zip(answers) {
        match answer.and_then(|up| path.ancestors().nth(up)) {
            Some(top) => drop(known.ignored.insert(top.to_path_buf())),
            None => every = false,
        }
    }
    every
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    fn git(dir: &Path, args: &[&str]) {
        assert!(std::process::Command::new("git").args(args).current_dir(dir).output().expect("git runs").status.success(), "{args:?}");
    }

    #[test]
    fn a_folder_git_ignores_is_asked_about_once_and_the_rest_always_counts() {
        let made = std::env::temp_dir().join(format!("topics-ignored-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&made);
        std::fs::create_dir_all(made.join("data/deep")).unwrap();
        let dir = std::fs::canonicalize(&made).unwrap();
        git(&dir, &["init", "-q"]);
        std::fs::write(dir.join(".gitignore"), "/data/\n*.log\n").unwrap();
        std::fs::write(dir.join("a.txt"), "a").unwrap();
        git(&dir, &["add", "."]);
        let asked = Cell::new(0);
        let ask = |paths: &[&Path]| {
            asked.set(asked.get() + 1);
            topics_native::ignored_by_git(&paths::text(&dir), paths).ok()
        };
        let quiet = |names: &[&str]| all_ignored_by(&dir, &names.iter().map(|n| dir.join(n)).collect::<Vec<_>>(), &ask);
        assert!(quiet(&["data/db-wal"]));
        assert!(quiet(&["data/db", "data/deep/x", "data"]), "one answer stands for the whole folder");
        assert_eq!(asked.get(), 1);
        assert!(quiet(&["run.log"]));
        assert!(!quiet(&["a.txt"]) && !quiet(&["new.txt"]) && !quiet(&["data/db", "a.txt"]));
        // The rules changed, then a file was added by force: seen at the first question.
        std::fs::write(dir.join("data/kept"), "k").unwrap();
        git(&dir, &["add", "-f", "data/kept"]);
        assert!(!quiet(&["data/kept"]));
        assert!(quiet(&["data/db-wal"]));
        std::fs::write(dir.join(".gitignore"), "").unwrap();
        assert!(!quiet(&[".gitignore"]) && !quiet(&["data/db-wal"]));
        let _ = std::fs::remove_dir_all(dir);
    }
}
