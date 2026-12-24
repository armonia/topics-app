//! `salvageCheckout` of `server/services/worktree-gc-salvage.ts`: what only the
//! folder remembers is put under a ref before the folder goes.
//!
//! `git worktree remove` deletes the worktree's admin folder too, and with it the
//! only names of some commits: a detached HEAD, its reflog, the autostash of a
//! rebase that stopped, `refs/worktree/*`. One archive commit takes the lost tips
//! as parents, so one ref keeps them all.

use std::collections::{BTreeSet, HashSet};
use std::path::{Path, PathBuf};

use crate::ports::Checkouts;

const ARCHIVE_REF_PREFIX: &str = "refs/topics/archive/";
/// Files of the admin folder that name commits on their own.
const COMMIT_FILES: [&str; 11] = [
    "HEAD", "rebase-merge/autostash", "rebase-apply/autostash", "MERGE_AUTOSTASH", "rebase-merge/orig-head", "rebase-apply/orig-head",
    "ORIG_HEAD", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD",
];
/// Commits per git command: a long reflog must not outgrow the argument limit.
const CHUNK: usize = 400;

/// The admin folder named by the `.git` file of a linked worktree.
fn admin_dir(path: &Path) -> Option<PathBuf> {
    let dot_git = path.join(".git");
    if !dot_git.is_file() {
        return None;
    }
    let text = std::fs::read_to_string(&dot_git).ok()?;
    let named = text.lines().find_map(|line| line.strip_prefix("gitdir:"))?.trim();
    Some(path.join(named))
}

fn take(text: &str, found: &mut BTreeSet<String>) {
    for run in text.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')) {
        let sha = matches!(run.len(), 40 | 64) && run.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        if sha && run.bytes().any(|b| b != b'0') {
            found.insert(run.to_string());
        }
    }
}

/// An error when a file is there and cannot be read: an unread reflog is not an empty one.
fn commits_named_by(git: &dyn Checkouts, admin: &Path, repo: &Path) -> Result<Vec<String>, ()> {
    let mut found = BTreeSet::new();
    let admin_text = admin.to_string_lossy().into_owned();
    let ask = |args: &[&str], found: &mut BTreeSet<String>| {
        let all: Vec<&str> = ["--git-dir", &admin_text].into_iter().chain(args.iter().copied()).collect();
        let out = git.git(repo, &all);
        if out.code != 0 {
            return Err(());
        }
        take(&out.stdout, found);
        Ok(())
    };
    let log = admin.join("logs").join("HEAD");
    // The file holds old and new ids of every move; a message after the tab may quote anything.
    if log.exists() {
        for line in std::fs::read_to_string(&log).map_err(|_| ())?.split('\n') {
            take(line.split('\t').next().unwrap_or_default(), &mut found);
        }
    } else {
        ask(&["reflog", "show", "--format=%H", "HEAD"], &mut found)?;
    }
    for name in COMMIT_FILES {
        let file = admin.join(name);
        if file.exists() {
            take(&std::fs::read_to_string(file).map_err(|_| ())?, &mut found);
        }
    }
    ask(&["for-each-ref", "--format=%(objectname)", "refs/worktree", "refs/bisect", "refs/rewritten"], &mut found)?;
    Ok(found.into_iter().collect())
}

/// The commits only the folder keeps, each with its parents.
fn lost_with(git: &dyn Checkouts, admin: &Path, repo: &Path) -> Result<Vec<(String, Vec<String>)>, ()> {
    let mut lost: Vec<(String, Vec<String>)> = Vec::new();
    let mut seen = HashSet::new();
    let common = admin.parent().and_then(Path::parent).ok_or(())?.to_string_lossy().into_owned();
    for some in commits_named_by(git, admin, repo)?.chunks(CHUNK) {
        // `--single-worktree` before `--all` leaves out the HEAD of the folder about to go;
        // `--ignore-missing`: an id git already dropped cannot be saved.
        let mut args = vec!["--git-dir", common.as_str(), "rev-list", "--ignore-missing", "--parents"];
        args.extend(some.iter().map(String::as_str));
        args.extend(["--not", "--single-worktree", "--all"]);
        let out = git.git(repo, &args);
        if out.code != 0 {
            return Err(());
        }
        for line in out.stdout.lines() {
            let mut ids = line.split_whitespace().map(str::to_string);
            let Some(sha) = ids.next() else { continue };
            if seen.insert(sha.clone()) {
                lost.push((sha, ids.collect()));
            }
        }
    }
    Ok(lost)
}

fn archive(git: &dyn Checkouts, path: &Path, admin: &Path, repo: &Path) -> Result<(), ()> {
    let lost = lost_with(git, admin, repo)?;
    let inner: HashSet<&String> = lost.iter().flat_map(|(_, parents)| parents).collect();
    let tips: Vec<&String> = lost.iter().map(|(sha, _)| sha).filter(|sha| !inner.contains(sha)).collect();
    if tips.is_empty() {
        return Ok(());
    }
    let message = format!("Commits only the worktree {} reached (reflog, autostash, private refs)", path.display());
    let mut head = String::new();
    for some in tips.chunks(CHUNK) {
        let tree = format!("{}^{{tree}}", some[0]);
        let mut args = vec!["-c", "user.name=Topics", "-c", "user.email=topics@localhost", "commit-tree", tree.as_str()];
        for parent in std::iter::once(&head).filter(|h| !h.is_empty()).chain(some.iter().copied()) {
            args.extend(["-p", parent.as_str()]);
        }
        args.extend(["-m", message.as_str()]);
        let out = git.git(repo, &args);
        head = out.stdout.trim().to_string();
        if out.code != 0 || head.is_empty() {
            return Err(());
        }
    }
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let id: String = name.split(|c: char| !c.is_ascii_alphanumeric()).filter(|p| !p.is_empty()).collect::<Vec<_>>().join("-");
    let reference = format!("{ARCHIVE_REF_PREFIX}salvage/{id}/{}", head.get(..12).unwrap_or(&head));
    if git.git(repo, &["update-ref", &reference, &head]).code != 0 || git.git(repo, &["rev-parse", "--verify", &reference]).stdout.trim() != head {
        return Err(());
    }
    // The same question again: the ref counts only if nothing is lost any more.
    lost_with(git, admin, repo)?.is_empty().then_some(()).ok_or(())
}

/// `None` when nothing would be lost any more, else why the folder must stay.
pub fn salvage_checkout(git: &dyn Checkouts, path: &Path, repo: &Path) -> Option<&'static str> {
    // git lost the registration: reflog and private refs went with it, nothing is left to save.
    let admin = admin_dir(path).filter(|admin| admin.exists())?;
    archive(git, path, &admin, repo).err().map(|()| "unsaved-commits")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ports::GitOut;

    struct Real;

    impl Checkouts for Real {
        fn git(&self, cwd: &Path, args: &[&str]) -> GitOut {
            let mut command = std::process::Command::new("git");
            command.arg("-C").arg(cwd).args(["-c", "user.name=t", "-c", "user.email=t@localhost"]).args(args);
            let out = command.output().unwrap();
            GitOut { code: out.status.code().unwrap_or(-1), stdout: String::from_utf8_lossy(&out.stdout).into_owned() }
        }
        fn scratch_dir(&self) -> PathBuf {
            PathBuf::new()
        }
        fn scratch_id(&self, key: &str) -> String {
            key.into()
        }
        fn worktree_repo_of(&self, _: &Path) -> Option<PathBuf> {
            None
        }
    }

    #[test]
    fn a_commit_only_the_reflog_holds_survives_the_folder() {
        let root = std::env::temp_dir().join(format!("topics-salvage-{}", std::process::id()));
        let (repo, folder) = (root.join("repo"), root.join("chat-1"));
        std::fs::create_dir_all(&repo).unwrap();
        let run = |cwd: &Path, args: &[&str]| {
            let out = Real.git(cwd, args);
            assert_eq!(out.code, 0, "{args:?}");
            out.stdout.trim().to_string()
        };
        run(&repo, &["init", "-q", "-b", "main"]);
        run(&repo, &["commit", "-q", "--allow-empty", "-m", "base"]);
        run(&repo, &["worktree", "add", "-q", "--detach", folder.to_str().unwrap()]);
        run(&folder, &["commit", "-q", "--allow-empty", "-m", "only here"]);
        let lost = run(&folder, &["rev-parse", "HEAD"]);
        run(&folder, &["reset", "-q", "--hard", "HEAD~1"]);
        assert_eq!(salvage_checkout(&Real, &folder, &repo), None);
        assert!(run(&repo, &["for-each-ref", "--contains", &lost, "--format=%(refname)"]).starts_with("refs/topics/archive/salvage/chat-1/"));
        std::fs::remove_dir_all(root).ok();
    }
}
