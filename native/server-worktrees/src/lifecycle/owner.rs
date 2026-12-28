//! `server/services/worktree-owner.ts`: who made a checkout, written where git
//! keeps it: a marker and a lock in `<common-dir>/worktrees/<name>/`.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use topics_server_core::js::now_ms;
use topics_server_files::paths;

use crate::api::{git, Worktree};

pub const OWNER_MARKER_FILE: &str = "topics-owner";
/// The lock Topics takes: lifted whenever Topics removes the checkout.
pub const OWNER_LOCK_PREFIX: &str = "topics:";
/// The lock of the Claude Code hook: lifted only by [`claude_code_lock_verdict`].
pub const CLAUDE_CODE_LOCK_PREFIX: &str = "claude-code:";
pub const WORKTREE_CREATORS: [&str; 8] = ["topics", "claude-code", "claude-desktop", "codex", "jcode", "muse", "workflow", "adopted"];

const DAY_MS: i64 = 24 * 3_600_000;

/// The form git prints. For a path that is gone the nearest parent that exists
/// is resolved, or the same folder would read as two.
pub fn canonical_path(path: impl AsRef<Path>) -> PathBuf {
    let absolute = paths::resolve(path);
    match (paths::real(&absolute), absolute.parent(), absolute.file_name()) {
        (Ok(real), _, _) => real,
        (Err(_), Some(parent), Some(name)) => canonical_path(parent).join(name),
        _ => absolute,
    }
}

/// What two paths are compared by; never shown.
pub fn path_key(path: impl AsRef<Path>) -> String {
    let text = paths::text(&canonical_path(path));
    if cfg!(windows) { text.to_lowercase() } else { text }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OwnerSession {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub transcript: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerMarker {
    pub worktree_id: String,
    pub project_id: String,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub creator: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub session: Option<OwnerSession>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub machine: Option<String>,
}

/// The admin folder a `.git` file names.
pub fn admin_dir_from_dot_git(path: &Path, content: &str) -> Option<PathBuf> {
    let target = content.lines().find_map(|line| line.strip_prefix("gitdir:")).map(str::trim).filter(|t| !t.is_empty())?;
    Some(paths::resolve(path.join(target)))
}

/// The admin folder of a linked worktree; `None` for a main checkout.
pub fn worktree_admin_dir(path: &Path) -> Option<PathBuf> {
    let dot_git = path.join(".git");
    if !dot_git.is_file() {
        return None;
    }
    admin_dir_from_dot_git(path, &String::from_utf8_lossy(&fs::read(dot_git).ok()?))
}

/// False when the admin folder is missing or cannot be written.
pub fn write_owner_marker(path: &Path, marker: &OwnerMarker) -> bool {
    let Some(admin) = worktree_admin_dir(path).filter(|dir| dir.exists()) else { return false };
    serde_json::to_string(marker).is_ok_and(|text| fs::write(admin.join(OWNER_MARKER_FILE), text + "\n").is_ok())
}

pub fn read_owner_marker(path: &Path) -> Option<OwnerMarker> {
    let text = fs::read(worktree_admin_dir(path)?.join(OWNER_MARKER_FILE)).ok()?;
    parse_owner_marker(&serde_json::from_slice(&text).ok()?)
}

/// v1 had three fields. A creator nobody knows reads as `adopted`.
pub fn parse_owner_marker(value: &Value) -> Option<OwnerMarker> {
    let text = |value: &Value| value.as_str().filter(|t| !t.is_empty()).map(str::to_owned);
    let creator = value.get("creator").map(|c| c.as_str().filter(|c| WORKTREE_CREATORS.contains(c)).unwrap_or("adopted").to_owned());
    Some(OwnerMarker {
        worktree_id: value["worktreeId"].as_str()?.to_owned(),
        project_id: value["projectId"].as_str()?.to_owned(),
        created_at: value["createdAt"].as_str().unwrap_or_default().to_owned(),
        creator,
        session: text(&value["session"]["id"]).map(|id| OwnerSession { id, transcript: text(&value["session"]["transcript"]) }),
        machine: text(&value["machine"]),
    })
}

/// One entry of `git worktree list --porcelain -z`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ListedWorktree {
    pub path: String,
    pub head: Option<String>,
    /// Without `refs/heads/`; `None` when detached or bare.
    pub branch: Option<String>,
    pub detached: bool,
    pub bare: bool,
    pub locked: bool,
    pub lock_reason: Option<String>,
    pub prunable: bool,
}

impl ListedWorktree {
    fn at(path: &Path) -> Self {
        ListedWorktree { path: paths::text(path), ..Self::default() }
    }

    pub fn locked_by_topics(&self) -> bool {
        self.locked_with(OWNER_LOCK_PREFIX)
    }

    pub fn locked_by_claude_code(&self) -> bool {
        self.locked_with(CLAUDE_CODE_LOCK_PREFIX)
    }

    fn locked_with(&self, prefix: &str) -> bool {
        self.locked && self.lock_reason.as_deref().unwrap_or_default().starts_with(prefix)
    }

    /// Topics' own lock always, a `claude-code:` one when its rule says so, any other never.
    pub fn may_be_unlocked(&self, abandon_days: impl FnOnce() -> f64) -> bool {
        if !self.locked || self.locked_by_topics() {
            return true;
        }
        let reason = self.lock_reason.as_deref().unwrap_or_default();
        claude_code_lock_verdict(&read_claude_code_lock_facts(Path::new(&self.path), reason, abandon_days(), now_ms())).lift
    }
}

/// Records end with a double NUL; a lock reason may hold anything but NUL.
pub fn parse_worktree_list(stdout: &str) -> Vec<ListedWorktree> {
    let read = |record: &str| {
        let mut entry = ListedWorktree::default();
        for field in record.split('\0') {
            let (key, value) = field.split_once(' ').map_or((field, None), |(k, v)| (k, Some(v)));
            match (key, value) {
                ("worktree", Some(path)) => entry.path = path.to_owned(),
                ("HEAD", Some(sha)) => entry.head = Some(sha.to_owned()),
                ("branch", Some(name)) => entry.branch = Some(name.strip_prefix("refs/heads/").unwrap_or(name).to_owned()),
                ("detached", None) => entry.detached = true,
                ("bare", None) => entry.bare = true,
                ("locked", reason) => {
                    entry.locked = true;
                    entry.lock_reason = reason.filter(|r| !r.is_empty()).map(str::to_owned);
                }
                ("prunable", _) => entry.prunable = true,
                _ => {}
            }
        }
        entry
    };
    stdout.split("\0\0").map(read).filter(|entry| !entry.path.is_empty()).collect()
}

/// `None` when git could not answer, which is not an empty list.
pub fn list_repo_worktrees(repo: &Path) -> Option<Vec<ListedWorktree>> {
    let out = git(repo, &["worktree", "list", "--porcelain", "-z"]);
    out.ok().then(|| parse_worktree_list(&out.stdout))
}

/// Records and locks a checkout Topics made; the answer says whether the lock is there.
pub fn mark_owned(repo: &Path, path: &Path, row: &Worktree) -> bool {
    let marker = OwnerMarker {
        worktree_id: row.id.clone(),
        project_id: row.project_id.clone(),
        created_at: row.created_at.clone(),
        creator: None,
        session: None,
        machine: None,
    };
    write_owner_marker(path, &marker);
    lock_owned(repo, path, &row.name)
}

/// Already locked counts as done.
pub fn lock_owned(repo: &Path, path: &Path, label: &str) -> bool {
    let out = git(repo, &["worktree", "lock", "--reason", &format!("{OWNER_LOCK_PREFIX}{label}"), &path.to_string_lossy()]);
    out.ok() || out.stderr.to_lowercase().contains("already locked")
}

/// The lock read off the disk, when git cannot list. `None` is "cannot tell",
/// which protects; a folder that is gone or not linked has no lock.
pub fn read_lock_off_disk(path: &Path) -> Option<ListedWorktree> {
    let mut entry = ListedWorktree::at(path);
    match fs::metadata(path.join(".git")) {
        Err(error) => return (error.kind() == ErrorKind::NotFound).then_some(entry),
        Ok(found) if !found.is_file() => return Some(entry),
        Ok(_) => {}
    }
    match fs::read(worktree_admin_dir(path)?.join("locked")) {
        Ok(reason) => {
            let reason = String::from_utf8_lossy(&reason);
            let reason = reason.strip_suffix('\n').map_or(&*reason, |r| r.strip_suffix('\r').unwrap_or(r));
            entry.locked = true;
            entry.lock_reason = (!reason.is_empty()).then(|| reason.to_owned());
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(_) => return None,
    }
    Some(entry)
}

/// Lifts a lock `may_lift` allows. False means the checkout is still protected:
/// a foreign lock, or an answer nobody can give.
pub fn unlock_owned(repo: &Path, path: &Path, may_lift: impl FnOnce(&ListedWorktree) -> bool) -> bool {
    let target = canonical_path(path);
    let entry = match list_repo_worktrees(repo) {
        Some(list) => list.into_iter().find(|w| canonical_path(&w.path) == target),
        None => match read_lock_off_disk(path) {
            Some(entry) => Some(entry),
            None => return false,
        },
    };
    match entry {
        Some(entry) if entry.locked => may_lift(&entry) && git(repo, &["worktree", "unlock", &path.to_string_lossy()]).ok(),
        _ => true,
    }
}

/// Makes git forget the checkout of `branch` whose folder is gone, so the branch
/// can be checked out again. Only when the place it lived in is there: a missing
/// disk is not a deleted folder. A foreign lock stays.
pub fn forget_gone_checkout(repo: &Path, branch: &str, may_lift: impl FnOnce(&ListedWorktree) -> bool) {
    let gone = |w: &ListedWorktree| {
        let path = Path::new(&w.path);
        w.branch.as_deref() == Some(branch) && !path.exists() && path.parent().is_some_and(Path::exists)
    };
    let Some(entry) = list_repo_worktrees(repo).and_then(|list| list.into_iter().find(gone)) else { return };
    if unlock_owned(repo, Path::new(&entry.path), may_lift) {
        git(repo, &["worktree", "remove", &entry.path]);
    }
}

/// What the rule of a `claude-code:` lock looks at.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeCodeLockFacts {
    pub lock_reason: String,
    pub marker: Option<OwnerMarker>,
    /// `None` when the transcript cannot be read.
    pub transcript_idle_ms: Option<i64>,
    pub dirty: bool,
    /// Every commit of HEAD is on a remote.
    pub merged_or_pushed: bool,
    /// `None` when the marker has no date.
    pub age_ms: Option<i64>,
    pub abandon_ms: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LockVerdict {
    pub lift: bool,
    pub reason: &'static str,
}

/// Every fact must say the session is over; anything unknown is a no.
pub fn claude_code_lock_verdict(facts: &ClaudeCodeLockFacts) -> LockVerdict {
    let refuse = |reason| LockVerdict { lift: false, reason };
    let Some(session) = facts.lock_reason.strip_prefix(CLAUDE_CODE_LOCK_PREFIX) else { return refuse("not a claude-code lock") };
    let named = facts.marker.as_ref().is_some_and(|marker| {
        marker.creator.as_deref() == Some("claude-code") && !session.is_empty() && marker.session.as_ref().is_some_and(|s| s.id == session)
    });
    if !named {
        return refuse("the marker does not name this session");
    }
    if facts.transcript_idle_ms.is_none_or(|idle| (idle as f64) < facts.abandon_ms) {
        return refuse("the session transcript is not silent long enough");
    }
    if facts.dirty {
        return refuse("the tree has changes");
    }
    if !facts.merged_or_pushed {
        return refuse("commits that are on no remote");
    }
    if facts.age_ms.is_none_or(|age| age < DAY_MS) {
        return refuse("younger than 24 h");
    }
    LockVerdict { lift: true, reason: "the claude-code session is over and nothing would be lost" }
}

/// `Date.parse` of the two forms markers have: `toISOString`, and `worktree-hook.sh`
/// with no milliseconds. Any other form is unknown, and unknown protects.
fn parse_iso_ms(text: &str) -> Option<i64> {
    let whole_second = text.strip_suffix('Z').filter(|head| head.len() == 19).map(|head| format!("{head}.000Z"));
    let text = whole_second.as_deref().unwrap_or(text);
    let bytes = text.as_bytes();
    let shape = bytes.len() == 24 && bytes.iter().enumerate().all(|(i, b)| match i {
        4 | 7 => *b == b'-',
        10 => *b == b'T',
        13 | 16 => *b == b':',
        19 => *b == b'.',
        23 => *b == b'Z',
        _ => b.is_ascii_digit(),
    });
    if !shape {
        return None;
    }
    let part = |from: usize, to: usize| text.get(from..to)?.parse::<i64>().ok();
    let (year, month, day) = (part(0, 4)?, part(5, 7)?, part(8, 10)?);
    // Days since 1970-01-01 (Howard Hinnant's algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    let ms = (((days * 24 + part(11, 13)?) * 60 + part(14, 16)?) * 60 + part(17, 19)?) * 1000 + part(20, 23)?;
    // A date that does not exist does not come back as it was written.
    (topics_server_core::js::iso_time(ms) == text).then_some(ms)
}

/// The files first; git only when they already allow a lift, since this runs over every live session.
pub fn read_claude_code_lock_facts(path: &Path, lock_reason: &str, abandon_days: f64, now: i64) -> ClaudeCodeLockFacts {
    let marker = read_owner_marker(path);
    let transcript = marker.as_ref().and_then(|m| m.session.as_ref()?.transcript.as_ref());
    let changed = transcript.and_then(|file| fs::metadata(file).ok()?.modified().ok()?.duration_since(UNIX_EPOCH).ok());
    let mut facts = ClaudeCodeLockFacts {
        lock_reason: lock_reason.to_owned(),
        transcript_idle_ms: changed.map(|at| (now - at.as_millis() as i64).max(0)),
        age_ms: marker.as_ref().and_then(|m| parse_iso_ms(&m.created_at)).map(|born| (now - born).max(0)),
        marker,
        dirty: false,
        merged_or_pushed: true,
        abandon_ms: abandon_days * DAY_MS as f64,
    };
    let worth_asking = claude_code_lock_verdict(&facts).lift;
    facts.dirty = true;
    facts.merged_or_pushed = false;
    if worth_asking {
        // Never takes the `index.lock` a live session needs.
        let status = git(path, &["--no-optional-locks", "status", "--porcelain"]);
        facts.dirty = !status.ok() || !status.stdout.trim().is_empty();
        let ahead = git(path, &["rev-list", "--count", "HEAD", "--not", "--remotes"]);
        facts.merged_or_pushed = ahead.ok() && ahead.stdout.trim() == "0";
    }
    facts
}
