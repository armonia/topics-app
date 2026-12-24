//! `server/lib/worktree-discard.ts` and `server/services/worktree-scratch.ts`: the
//! throwaway checkouts. The folder is moved aside FIRST, then unregistered, then
//! deleted: a kill in between never leaves a registered checkout with files missing.

use std::path::{Path, PathBuf};

use sha1::{Digest, Sha1};
use topics_server_files::paths;

use super::owner::{canonical_path, now_ms};
use crate::api::{git, run_git, LONG};

pub const ASIDE_MARK: &str = ".discarded-";
pub const SCRATCH_FOLDER: &str = "_scratch";
pub const SCRATCH_KINDS: [&str; 6] = ["land", "realign", "integrazione", "node-checks", "node-proofs", "native-chat"];
/// The kinds with no lease of their own, swept at boot.
pub const SWEPT_KINDS: [&str; 4] = ["land", "realign", "integrazione", "node-proofs"];

/// `scratchDir`: the folder of one kind of throwaway checkout, under the worktree root.
pub fn scratch_dir(root: &Path, kind: &str) -> PathBuf {
    root.join(SCRATCH_FOLDER).join(kind)
}

pub fn ensure_scratch_dir(root: &Path, kind: &str) -> std::io::Result<PathBuf> {
    let dir = scratch_dir(root, kind);
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

/// A stable short name for a checkout reused by what it is for.
pub fn scratch_id(parts: &[&str]) -> String {
    Sha1::digest(parts.join("\n").as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// `path` is exactly `{root}/_scratch/{kind}/{id}`, links resolved.
pub fn is_scratch_checkout(root: &Path, path: &Path) -> bool {
    let Some(below) = paths::below(&canonical_path(path), &canonical_path(root)) else { return false };
    let parts: Vec<String> = below.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
    matches!(parts.as_slice(), [folder, kind, _] if folder == SCRATCH_FOLDER && SCRATCH_KINDS.contains(&kind.as_str()))
}

/// Throws away a checkout of `{root}/_scratch`, and refuses any other path: this
/// deletes without asking what is inside, so it must not reach a card's worktree.
pub fn discard_scratch(root: &Path, repo: Option<&Path>, path: &Path) -> Result<(), String> {
    if !is_scratch_checkout(root, path) {
        return Err(format!("not a throwaway checkout, left alone: {}", path.display()));
    }
    discard_worktree(repo, path);
    // Bun swallows a failed delete; the caller is told, since it is about to reuse the path.
    if path.symlink_metadata().is_ok() {
        return Err(format!("throwaway checkout could not be removed: {}", path.display()));
    }
    Ok(())
}

/// `discardWorktree`. No question asked about the content: see [`discard_scratch`].
pub(crate) fn discard_worktree(repo: Option<&Path>, path: &Path) {
    let aside = PathBuf::from(format!("{}{ASIDE_MARK}{}-{:x}", path.display(), std::process::id(), now_ms()));
    // Missing already, or held open: git's own remove is the fallback.
    let moved = std::fs::rename(path, aside).is_ok();
    if let Some(repo) = repo {
        let text = path.to_string_lossy();
        if !moved {
            run_git(repo, &["worktree", "remove", "--force", &text], Vec::new(), LONG);
        }
        // A `worktree add` killed half way stays "locked initializing" for ever.
        git(repo, &["worktree", "unlock", &text]);
        drop_registrations_of(repo, path);
    }
    for leftover in aside_copies_of(path) {
        if let Err(error) = std::fs::remove_dir_all(&leftover) {
            eprintln!("[worktree-discard] {} stays: {error}", leftover.display());
        }
    }
}

/// Removes only the registrations that point at `path`, and only once it is gone: a
/// repository-wide prune would also drop those of folders missing for a moment.
pub fn drop_registrations_of(repo: &Path, path: &Path) {
    if path.exists() {
        return;
    }
    let common = git(repo, &["rev-parse", "--git-common-dir"]);
    let dir = common.stdout.trim();
    if !common.ok() || dir.is_empty() {
        return;
    }
    let admin = paths::resolve(paths::resolve(repo).join(dir)).join("worktrees");
    let wanted = canonical_path(&path.join(".git"));
    let Ok(entries) = std::fs::read_dir(admin) else { return };
    for entry in entries.flatten() {
        let Ok(pointer) = std::fs::read_to_string(entry.path().join("gitdir")) else { continue };
        if canonical_path(&entry.path().join(pointer.trim())) == wanted {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

fn aside_copies_of(path: &Path) -> Vec<PathBuf> {
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else { return Vec::new() };
    let prefix = format!("{}{ASIDE_MARK}", name.to_string_lossy());
    let Ok(entries) = std::fs::read_dir(parent) else { return Vec::new() };
    entries.flatten().filter(|e| e.file_name().to_string_lossy().starts_with(&prefix)).map(|e| e.path()).collect()
}

/// The repository a linked worktree belongs to, read from its `.git` file.
pub fn worktree_repo_of(dir: &Path) -> Option<PathBuf> {
    let admin = super::owner::worktree_admin_dir(dir)?;
    let worktrees = admin.parent()?;
    if worktrees.file_name()? != "worktrees" {
        return None;
    }
    let common = worktrees.parent()?;
    if common.file_name()? == ".git" { common.parent().map(Path::to_path_buf) } else { Some(common.to_path_buf()) }
}

/// `sweepScratch`: what a previous process left. For the boot only, when nothing of
/// this process is in flight.
pub fn sweep_scratch(root: &Path, kinds: &[&str]) -> Vec<PathBuf> {
    let mut gone = Vec::new();
    for kind in kinds {
        let dir = scratch_dir(root, kind);
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        let names: Vec<String> = entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        let mut done: Vec<&str> = Vec::new();
        for name in &names {
            let entry = name.split(ASIDE_MARK).next().unwrap_or(name);
            if entry.is_empty() || done.contains(&entry) {
                continue;
            }
            done.push(entry);
            let aside = format!("{entry}{ASIDE_MARK}");
            let repo = std::iter::once(entry)
                .chain(names.iter().map(String::as_str).filter(|n| n.starts_with(&aside)))
                .find_map(|n| worktree_repo_of(&dir.join(n)));
            let path = dir.join(entry);
            discard_worktree(repo.as_deref(), &path);
            gone.push(path);
        }
    }
    gone
}
