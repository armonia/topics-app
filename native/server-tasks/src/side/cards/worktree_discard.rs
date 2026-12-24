//! `server/lib/worktree-discard.ts`: throwing one worktree away without touching
//! the registration of any other.

use std::ffi::OsString;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub const ASIDE_MARK: &str = ".discarded-";

/// `git <args>` in a folder; the exit code is all that is read.
pub type DiscardGit<'a> = &'a dyn Fn(&Path, &[&str]);

/// `path.resolve`: absolute, with `.` and `..` folded without touching the disk.
fn resolve(base: &Path, path: &Path) -> PathBuf {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        let base = if base.is_absolute() { base.to_path_buf() } else { std::env::current_dir().unwrap_or_default().join(base) };
        base.join(path)
    };
    let mut out = PathBuf::new();
    for part in joined.components() {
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

fn canonical(path: &Path) -> PathBuf {
    let full = resolve(Path::new("."), path);
    let mut head = full.clone();
    let mut tail: Vec<OsString> = Vec::new();
    loop {
        if let Ok(mut real) = fs::canonicalize(&head) {
            real.extend(tail.iter().rev());
            return real;
        }
        let (Some(name), Some(up)) = (head.file_name().map(OsString::from), head.parent().map(Path::to_path_buf)) else { return full };
        tail.push(name);
        head = up;
    }
}

fn common_git_dir(repo: &Path) -> Option<PathBuf> {
    let mut child = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(["rev-parse", "--git-common-dir"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    // The answer is one line: it fits the pipe, so waiting before reading is safe.
    let started = Instant::now();
    while child.try_wait().ok()?.is_none() {
        if started.elapsed() > Duration::from_secs(10) {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    let output = child.wait_with_output().ok()?;
    let dir = String::from_utf8(output.stdout).ok()?;
    let dir = dir.trim();
    (output.status.success() && !dir.is_empty()).then(|| resolve(repo, Path::new(dir)))
}

pub fn drop_registrations_of(repo: &Path, path: &Path) {
    if path.exists() {
        return;
    }
    let Some(common) = common_git_dir(repo) else { return };
    let admin = common.join("worktrees");
    let Ok(entries) = fs::read_dir(&admin) else { return };
    let wanted = canonical(&path.join(".git"));
    for entry in entries.flatten() {
        let dir = entry.path();
        let Ok(pointer) = fs::read_to_string(dir.join("gitdir")) else { continue };
        if canonical(&resolve(&dir, Path::new(pointer.trim()))) == wanted {
            let _ = fs::remove_dir_all(&dir);
        }
    }
}

fn aside_copies_of(path: &Path) -> Vec<PathBuf> {
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else { return Vec::new() };
    let prefix = format!("{}{ASIDE_MARK}", name.to_string_lossy());
    let Ok(entries) = fs::read_dir(parent) else { return Vec::new() };
    entries.flatten().filter(|e| e.file_name().to_string_lossy().starts_with(&prefix)).map(|e| e.path()).collect()
}

/// `rm(path, { recursive, force })`.
pub fn delete_tree(path: &Path) {
    let _ = match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(_) => Ok(()),
    };
}

pub fn discard_worktree(git: DiscardGit, repo: Option<&Path>, path: &Path, delete_tree: &dyn Fn(&Path)) {
    let stamp = topics_server_core::js::now_ms();
    let mut aside = path.as_os_str().to_os_string();
    aside.push(format!("{ASIDE_MARK}{}-{stamp:x}", std::process::id()));
    let moved = fs::rename(path, &aside).is_ok();
    if let Some(repo) = repo {
        let target = path.to_string_lossy();
        if !moved {
            git(repo, &["worktree", "remove", "--force", &target]);
        }
        git(repo, &["worktree", "unlock", &target]);
        drop_registrations_of(repo, path);
    }
    for leftover in aside_copies_of(path) {
        delete_tree(&leftover);
    }
}

/// The repository a worktree belongs to, read from its `.git` file.
pub fn worktree_repo_of(dir: &Path) -> Option<PathBuf> {
    let text = fs::read_to_string(dir.join(".git")).ok()?;
    let line = text.lines().find_map(|l| l.strip_prefix("gitdir:"))?.trim();
    if line.is_empty() {
        return None;
    }
    let admin = resolve(dir, Path::new(line));
    if admin.parent()?.file_name()? != "worktrees" {
        return None;
    }
    let common = admin.parent()?.parent()?;
    if common.file_name()? == ".git" {
        common.parent().map(Path::to_path_buf)
    } else {
        Some(common.to_path_buf())
    }
}
