//! `server/services/worktree-gc-salvage.ts`: what only the folder remembers, put
//! under a ref before the folder goes.
//!
//! `git worktree remove` deletes the admin folder of the worktree, and with it the
//! only names of some commits: a detached HEAD, its reflog, the autostash of a
//! stopped rebase, `refs/worktree/*`. One archive commit takes the lost tips as
//! parents, so one ref keeps them all.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use crate::api::{git, run_git, LONG};
use crate::git::worktree_registration_lost;
use crate::ports::HIDDEN_FILE_REASON;
use crate::lifecycle::{has_initialized_submodules, worktree_admin_dir};

pub const ARCHIVE_REF_PREFIX: &str = "refs/topics/archive/";
/// Files of the admin folder that name commits on their own.
const COMMIT_FILES: [&str; 11] = [
    "HEAD", // a detached one, when its reflog is gone
    "rebase-merge/autostash",
    "rebase-apply/autostash",
    "MERGE_AUTOSTASH",
    "rebase-merge/orig-head",
    "rebase-apply/orig-head",
    "ORIG_HEAD",
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "REBASE_HEAD",
];
/// Commits per git command: a long reflog must not outgrow the argument limit.
const CHUNK: usize = 400;

/// Point an archive ref at `sha`. True only when it reads back that commit.
pub fn write_archive_ref(repo: &Path, reference: &str, sha: &str) -> bool {
    git(repo, &["update-ref", reference, sha]).ok() && git(repo, &["rev-parse", "--verify", reference]).stdout.trim() == sha
}

/// Every whole object id written in `text`.
fn take_shas(text: &str, found: &mut Vec<String>, known: &mut HashSet<String>) {
    for word in text.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')) {
        let is_sha = matches!(word.len(), 40 | 64) && word.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        if is_sha && word.bytes().any(|b| b != b'0') && known.insert(word.to_owned()) {
            found.push(word.to_owned());
        }
    }
}

/// `Err` when a file is there and cannot be read: an unread reflog is not an empty one.
fn commits_named_by(admin: &Path, repo: &Path) -> Result<Vec<String>, ()> {
    let (mut found, mut known) = (Vec::new(), HashSet::new());
    let admin_text = admin.to_string_lossy();
    let ask = |args: &[&str]| {
        let out = run_git(repo, &[&["--git-dir", &admin_text][..], args].concat(), Vec::new(), LONG);
        if out.ok() { Ok(out.stdout) } else { Err(()) }
    };
    let read = |path: &Path| std::fs::read(path).map(|b| String::from_utf8_lossy(&b).into_owned()).map_err(drop);
    let log = admin.join("logs").join("HEAD");
    if log.try_exists().map_err(drop)? {
        // The file holds old and new ids of every move; a message after the tab may quote anything.
        for line in read(&log)?.split('\n') {
            take_shas(line.split('\t').next().unwrap_or(""), &mut found, &mut known);
        }
    } else {
        take_shas(&ask(&["reflog", "show", "--format=%H", "HEAD"])?, &mut found, &mut known);
    }
    for name in COMMIT_FILES {
        let file = admin.join(name);
        if file.try_exists().map_err(drop)? {
            take_shas(&read(&file)?, &mut found, &mut known);
        }
    }
    take_shas(&ask(&["for-each-ref", "--format=%(objectname)", "refs/worktree", "refs/bisect", "refs/rewritten"])?, &mut found, &mut known);
    Ok(found)
}

/// The commits only the folder keeps, each with its parents. `Err` when git did not answer.
fn lost_with(admin: &Path, repo: &Path) -> Result<Vec<(String, Vec<String>)>, ()> {
    let mut lost: Vec<(String, Vec<String>)> = Vec::new();
    let mut listed = HashSet::new();
    // The repository's own git dir, whose HEAD stays.
    let common: PathBuf = admin.parent().and_then(Path::parent).ok_or(())?.to_path_buf();
    let common = common.to_string_lossy();
    for some in commits_named_by(admin, repo)?.chunks(CHUNK) {
        // `--all` counts the HEAD of every worktree, the one about to go included: `--single-worktree`, before it,
        // leaves only the asker's. `--ignore-missing`: an id git already dropped must not hold the folder for good.
        let mut args = vec!["--git-dir", &common, "rev-list", "--ignore-missing", "--parents"];
        args.extend(some.iter().map(String::as_str));
        args.extend(["--not", "--single-worktree", "--all"]);
        let out = run_git(repo, &args, Vec::new(), LONG);
        if !out.ok() {
            return Err(());
        }
        for line in out.stdout.lines() {
            let mut words = line.split_whitespace();
            if let Some(sha) = words.next().filter(|sha| listed.insert(sha.to_string())) {
                lost.push((sha.to_owned(), words.map(str::to_owned).collect()));
            }
        }
    }
    Ok(lost)
}

/// Archives the commits that would go with the folder. `None` when nothing would
/// be lost any more, else why the folder must stay. Asked twice it writes once.
pub fn salvage_folder(id: &str, path: &Path, repo: &Path) -> Option<String> {
    let refused = |why: &str| Some(format!("commit solo di questa cartella non archiviati: {why}"));
    // git lost the registration: reflog and private refs went with it, nothing is left to save.
    let admin = worktree_admin_dir(path).filter(|dir| dir.exists())?;
    let Ok(lost) = lost_with(&admin, repo) else { return refused("storia non leggibile") };
    let inner: HashSet<&str> = lost.iter().flat_map(|(_, parents)| parents.iter().map(String::as_str)).collect();
    let tips: Vec<&str> = lost.iter().map(|(sha, _)| sha.as_str()).filter(|sha| !inner.contains(sha)).collect();
    if tips.is_empty() {
        return None;
    }
    let message = format!("Commits only the worktree {} reached (reflog, autostash, private refs)", path.display());
    let mut head = String::new();
    for some in tips.chunks(CHUNK) {
        let tree = format!("{}^{{tree}}", some[0]);
        let mut args = vec!["-c", "user.name=Topics", "-c", "user.email=topics@localhost", "commit-tree", &tree];
        for parent in Some(head.as_str()).filter(|h| !h.is_empty()).into_iter().chain(some.iter().copied()) {
            args.extend(["-p", parent]);
        }
        args.extend(["-m", &message]);
        let out = run_git(repo, &args, Vec::new(), LONG);
        let written = out.stdout.trim().to_owned();
        if !out.ok() || written.is_empty() {
            return refused("commit di archivio non scritto");
        }
        head = written;
    }
    let short: String = head.chars().take(12).collect();
    if !write_archive_ref(repo, &format!("{ARCHIVE_REF_PREFIX}salvage/{id}/{short}"), &head) {
        return refused("riferimento non scritto");
    }
    // The same question again: the ref counts only if nothing is lost any more.
    match lost_with(&admin, repo) {
        Ok(left) if left.is_empty() => None,
        _ => refused("riferimento non verificato"),
    }
}

/// `salvage_folder` for a checkout known only by its path: the ref carries the folder's name.
pub fn salvage_checkout(path: &Path, repo: &Path) -> Option<String> {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let mut id = String::new();
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            id.push(c);
        } else if !id.ends_with('-') {
            id.push('-');
        }
    }
    salvage_folder(&id, path, repo)
}

/// A tracked file git was told not to look at (`skip-worktree`,
/// `assume-unchanged`): its changes never show in `git status`. A sparse checkout
/// marks the files it left out: only one on disk counts.
pub fn hidden_file_reason(path: &Path) -> Option<String> {
    // Without its registration the folder has no index of its own to ask.
    if worktree_registration_lost(path) {
        return None;
    }
    let out = run_git(path, &["--no-optional-locks", "ls-files", "-v", "-z"], Vec::new(), LONG);
    if !out.ok() {
        return Some("file nascosti a git illeggibili".into());
    }
    let hidden = |line: &&str| {
        let mark = line.bytes().next().unwrap_or(0);
        (mark.is_ascii_lowercase() || mark == b'S') && line.get(1..2) == Some(" ") && path.join(&line[2..]).exists()
    };
    out.stdout.split('\0').find(hidden).map(|line| format!("{HIDDEN_FILE_REASON}{}", &line[2..]))
}

/// What no ref can take and keeps the folder: a submodule's own repository, an
/// ignored file only it has (`own_ignored` answers the reason), a file hidden from git.
pub fn only_in_folder(path: &Path, own_ignored: impl FnOnce() -> Option<String>) -> Option<String> {
    if has_initialized_submodules(path) {
        return Some("sottomodulo nella cartella: i suoi commit stanno solo lì".into());
    }
    own_ignored().or_else(|| hidden_file_reason(path))
}

/// Row id -> why its last removal could not save its commits. The plan writes
/// nothing, so it repeats this.
fn unsaved() -> std::sync::MutexGuard<'static, HashMap<String, String>> {
    static UNSAVED: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    UNSAVED.get_or_init(Mutex::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub fn salvage_refused(id: &str) -> Option<String> {
    unsaved().get(id).cloned()
}

/// What the manager asks before every automatic removal of a row. A folder git
/// no longer knows is not asked about its content: git cannot answer.
pub fn salvage_row(id: &str, path: &Path, repo: &Path, own_ignored: impl FnOnce() -> Option<String>) -> Option<String> {
    let kept = worktree_admin_dir(path).filter(|dir| dir.exists()).and_then(|_| only_in_folder(path, own_ignored));
    let why = kept.or_else(|| salvage_folder(id, path, repo));
    match &why {
        Some(why) => unsaved().insert(id.to_owned(), why.clone()),
        None => unsaved().remove(id),
    };
    why
}
