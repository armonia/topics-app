//! The files of a project as one flat list (`GET /api/files/flat`): the mirror
//! of `server/lib/flat-files.ts`. In a git checkout what git tracks comes first,
//! so the cap never costs a tracked file, and an ignored folder is never read.
//! Elsewhere the folder is walked.

use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::exec::{self, QUERY};
use crate::files::HEAVY_DIRS;
use crate::paths;

struct Collect {
    root: PathBuf,
    home: PathBuf,
    max: usize,
    files: Vec<String>,
    seen: HashSet<String>,
}

impl Collect {
    /// Full once it holds one more than asked: that one is what says it was cut.
    fn full(&self) -> bool {
        self.files.len() > self.max
    }

    fn add(&mut self, path: &Path) {
        if self.full() {
            return;
        }
        let Some(rel) = paths::below(path, &self.root) else { return };
        let rel = paths::text(&rel).replace(std::path::MAIN_SEPARATOR, "/");
        if self.seen.insert(rel.clone()) {
            self.files.push(rel);
        }
    }
}

/// The names that are never listed, plus the ones of the folder's `.gitignore`.
struct Excludes {
    names: HashSet<String>,
    prefixes: Vec<String>,
    suffixes: Vec<String>,
}

fn walk_excludes(dir: &Path) -> Excludes {
    let mut names = default_excludes();
    if let Ok(ignore) = fs::read_to_string(dir.join(".gitignore")) {
        names.extend(ignore.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#')).filter_map(|line| {
            let line = line.strip_suffix('/').unwrap_or(line);
            let clean = line.strip_prefix('/').unwrap_or(line);
            (!clean.is_empty()).then(|| clean.to_owned())
        }));
    }
    let prefixes = names.iter().filter_map(|p| p.strip_suffix('*')).map(str::to_owned).collect();
    let suffixes = names.iter().filter(|p| p.starts_with("*.")).map(|p| p[1..].to_owned()).collect();
    Excludes { names, prefixes, suffixes }
}

fn default_excludes() -> HashSet<String> {
    HEAVY_DIRS.iter().copied().chain([".git", ".DS_Store", ".backups"]).map(String::from).collect()
}

/// Depth first, by name. A folder that cannot be read fails the answer only
/// when it is the root: a nested one is skipped.
fn walk(c: &mut Collect, dir: &Path, excludes: &Excludes) -> io::Result<()> {
    if c.full() {
        return Ok(());
    }
    let mut entries: Vec<_> = match fs::read_dir(dir) {
        Ok(entries) => entries.flatten().collect(),
        Err(error) if dir == c.root => return Err(error),
        Err(_) => return Ok(()),
    };
    entries.sort_by_key(fs::DirEntry::file_name);
    for entry in entries {
        if c.full() {
            break;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if excludes.names.contains(&name) || excludes.suffixes.iter().any(|s| name.ends_with(s)) || excludes.prefixes.iter().any(|p| name.starts_with(p)) {
            continue;
        }
        let Ok(kind) = entry.file_type() else { continue };
        let path = entry.path();
        if kind.is_dir() {
            // No depth limit here: from HOME it would read into other apps' data.
            if !topics_native::is_protected(&path, &c.root, Some(&c.home)) {
                walk(c, &path, excludes)?;
            }
        } else if kind.is_file() {
            c.add(&path);
        }
    }
    Ok(())
}

/// Git's lists answer for `dir`: it is inside a checkout that does not ignore it, and not a whole home.
fn git_answers_for(dir: &Path, home: &Path) -> bool {
    let at = paths::real_or_same(dir);
    let home = paths::real_or_same(home);
    if home.starts_with(&at) {
        return false;
    }
    let Ok(done) = exec::git(dir, &["rev-parse", "--show-toplevel"], QUERY) else { return false };
    if !done.ok() || done.stdout.trim().is_empty() {
        return false;
    }
    let top = paths::real_or_same(Path::new(done.stdout.trim()));
    // A repo rooted at the home or above is not the project's, and a worktree folder is its own root.
    if top != at && (at.components().any(|part| part.as_os_str() == "worktrees") || home.starts_with(&top)) {
        return false;
    }
    exec::git(dir, &["check-ignore", "-q", "."], QUERY).is_ok_and(|done| done.code == Some(1))
}

fn git_list(dir: &Path, args: &[&str]) -> Option<Vec<String>> {
    let argv: Vec<&str> = ["ls-files", "-z"].iter().chain(args).copied().collect();
    let done = exec::git(dir, &argv, QUERY).ok().filter(exec::Output::ok)?;
    Some(done.stdout.split('\0').filter(|l| !l.is_empty()).map(str::to_owned).collect())
}

/// Tracked entries, the deleted ones, and the untracked that are not ignored.
fn checkout_lists(c: &Collect, dir: &Path) -> Option<(Vec<String>, HashSet<String>, Vec<String>)> {
    let root = dir == c.root;
    if root && !git_answers_for(dir, &c.home) || !root && !dir.join(".git").exists() {
        return None;
    }
    let tracked = git_list(dir, &["-s"])?;
    let gone = git_list(dir, &["-d"])?.into_iter().collect();
    // Git walks untracked folders itself: the protected ones are named to it as well.
    let protected: Vec<String> = paths::protected_dir_excludes(dir, &c.home).into_iter().map(|n| format!("--exclude={n}")).collect();
    let args: Vec<&str> = ["-o", "--exclude-standard"].into_iter().chain(protected.iter().map(String::as_str)).collect();
    Some((tracked, gone, git_list(dir, &args)?))
}

/// A checkout inside the listing (a submodule, a nested repo) is listed by its own git.
fn collect(c: &mut Collect, dir: &Path) -> io::Result<()> {
    if c.full() {
        return Ok(());
    }
    let Some((tracked, gone, others)) = checkout_lists(c, dir) else { return walk(c, dir, &walk_excludes(dir)) };
    let mut checkouts: Vec<String> = Vec::new();
    for entry in tracked {
        let Some((meta, path)) = entry.split_once('\t') else { continue };
        // 160000 is a submodule; 120000 a symlink, which this list never followed.
        if meta.starts_with("160000") {
            checkouts.push(path.to_owned());
        } else if !meta.starts_with("120000") && !gone.contains(path) {
            c.add(&dir.join(path));
        }
    }
    let excluded = default_excludes();
    for path in others {
        if path.split('/').any(|part| excluded.contains(part)) {
            continue;
        }
        match path.strip_suffix('/') {
            Some(nested) => checkouts.push(nested.to_owned()),
            // Git names an untracked symlink as it names a file: only files are listed.
            None if fs::symlink_metadata(dir.join(&path)).is_ok_and(|m| m.is_file()) => c.add(&dir.join(&path)),
            None => {}
        }
    }
    for path in checkouts {
        collect(c, &dir.join(path))?;
    }
    Ok(())
}

/// The files, relative to `root`, and whether the cap left some out.
pub fn list(root: &Path, max: usize) -> io::Result<(Vec<String>, bool)> {
    let mut c = Collect { root: root.to_path_buf(), home: exec::home_dir(), max, files: Vec::new(), seen: HashSet::new() };
    collect(&mut c, root)?;
    let truncated = c.files.len() > max;
    c.files.truncate(max);
    Ok((c.files, truncated))
}
