//! `server/services/worktree-owner.ts`: the marker and the lock that say who a
//! checkout belongs to, and when a lock may be lifted. Unknown is always "locked".

use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};
use topics_server_files::paths;

use crate::api::git;

pub const OWNER_MARKER_FILE: &str = "topics-owner";
pub const OWNER_LOCK_PREFIX: &str = "topics:";
pub const CLAUDE_CODE_LOCK_PREFIX: &str = "claude-code:";
pub const WORKTREE_CREATORS: [&str; 8] = ["topics", "claude-code", "claude-desktop", "codex", "jcode", "muse", "workflow", "adopted"];

const DAY_MS: f64 = 24.0 * 3_600_000.0;

pub fn is_worktree_creator(name: &str) -> bool {
    WORKTREE_CREATORS.contains(&name)
}

/// The path as git prints it: links resolved as far as it exists, the rest kept.
pub fn canonical_path(path: &Path) -> PathBuf {
    let clean = paths::resolve(path);
    let mut head = clean.as_path();
    let mut tail = Vec::new();
    loop {
        if let Ok(real) = paths::real(head) {
            return tail.iter().rev().fold(real, |at: PathBuf, part| at.join(part));
        }
        let (Some(parent), Some(name)) = (head.parent(), head.file_name()) else { return clean };
        tail.push(name.to_os_string());
        head = parent;
    }
}

/// What two paths are compared by: canonical, without case on Windows.
pub fn path_key(path: &Path) -> String {
    let text = paths::text(&canonical_path(path));
    if cfg!(windows) { text.to_lowercase() } else { text }
}

#[derive(Debug, Clone, PartialEq)]
pub struct OwnerSession {
    pub id: String,
    pub transcript: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct OwnerMarker {
    pub worktree_id: String,
    pub project_id: String,
    pub created_at: String,
    pub creator: Option<String>,
    pub session: Option<OwnerSession>,
    pub machine: Option<String>,
}

impl OwnerMarker {
    fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("worktreeId".into(), json!(self.worktree_id));
        out.insert("projectId".into(), json!(self.project_id));
        out.insert("createdAt".into(), json!(self.created_at));
        if let Some(creator) = &self.creator {
            out.insert("creator".into(), json!(creator));
        }
        if let Some(session) = &self.session {
            let mut value = json!({ "id": session.id });
            if let Some(transcript) = &session.transcript {
                value["transcript"] = json!(transcript);
            }
            out.insert("session".into(), value);
        }
        if let Some(machine) = &self.machine {
            out.insert("machine".into(), json!(machine));
        }
        Value::Object(out)
    }
}

/// `None` when one of the two ids is missing.
pub fn parse_owner_marker(value: &Value) -> Option<OwnerMarker> {
    let filled = |v: &Value| v.as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    Some(OwnerMarker {
        worktree_id: value["worktreeId"].as_str()?.to_owned(),
        project_id: value["projectId"].as_str()?.to_owned(),
        created_at: value["createdAt"].as_str().unwrap_or_default().to_owned(),
        creator: value.get("creator").map(|c| c.as_str().filter(|c| is_worktree_creator(c)).unwrap_or("adopted").to_owned()),
        session: filled(&value["session"]["id"]).map(|id| OwnerSession { id, transcript: filled(&value["session"]["transcript"]) }),
        machine: filled(&value["machine"]),
    })
}

/// The `gitdir:` line of a `.git` file.
fn gitdir_line(text: &str) -> Option<&str> {
    text.lines().find_map(|line| line.strip_prefix("gitdir:")).map(str::trim).filter(|dir| !dir.is_empty())
}

/// The admin folder of a LINKED worktree; `None` for a main checkout, a folder with
/// no `.git`, or one that cannot be read.
pub fn worktree_admin_dir(path: &Path) -> Option<PathBuf> {
    let dot_git = path.join(".git");
    if !dot_git.metadata().ok()?.is_file() {
        return None;
    }
    let text = std::fs::read_to_string(dot_git).ok()?;
    Some(paths::resolve(paths::resolve(path).join(gitdir_line(&text)?)))
}

/// Best effort: `false` when the admin folder is missing or refuses the write.
pub fn write_owner_marker(path: &Path, marker: &OwnerMarker) -> bool {
    let Some(admin) = worktree_admin_dir(path).filter(|dir| dir.exists()) else { return false };
    std::fs::write(admin.join(OWNER_MARKER_FILE), format!("{}\n", marker.to_json())).is_ok()
}

pub fn read_owner_marker(path: &Path) -> Option<OwnerMarker> {
    let text = std::fs::read_to_string(worktree_admin_dir(path)?.join(OWNER_MARKER_FILE)).ok()?;
    parse_owner_marker(&serde_json::from_str(&text).ok()?)
}

/// One entry of `git worktree list --porcelain -z`.
#[derive(Debug, Clone, Default, PartialEq)]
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

pub fn parse_worktree_list(stdout: &str) -> Vec<ListedWorktree> {
    let mut out = Vec::new();
    for record in stdout.split("\0\0") {
        let mut entry = ListedWorktree::default();
        for field in record.split('\0').filter(|f| !f.is_empty()) {
            let (key, value) = field.split_once(' ').map_or((field, None), |(k, v)| (k, Some(v)));
            match (key, value) {
                ("worktree", Some(path)) => entry.path = path.to_owned(),
                ("HEAD", Some(head)) => entry.head = Some(head.to_owned()),
                ("branch", Some(name)) => entry.branch = Some(name.strip_prefix("refs/heads/").unwrap_or(name).to_owned()),
                ("detached", None) => entry.detached = true,
                ("bare", None) => entry.bare = true,
                ("locked", why) => {
                    entry.locked = true;
                    entry.lock_reason = why.filter(|w| !w.is_empty()).map(str::to_owned);
                }
                ("prunable", _) => entry.prunable = true,
                _ => {}
            }
        }
        if !entry.path.is_empty() {
            out.push(entry);
        }
    }
    out
}

/// `None` when git could not answer: never read as "nothing is there".
pub fn list_repo_worktrees(repo: &Path) -> Option<Vec<ListedWorktree>> {
    let listed = git(repo, &["worktree", "list", "--porcelain", "-z"]);
    listed.ok().then(|| parse_worktree_list(&listed.stdout))
}

pub fn locked_by_topics(entry: &ListedWorktree) -> bool {
    entry.locked && entry.lock_reason.as_deref().unwrap_or_default().starts_with(OWNER_LOCK_PREFIX)
}

/// Takes Topics' lock. Already locked counts as done.
pub fn lock_owned(repo: &Path, path: &Path, label: &str) -> bool {
    let locked = git(repo, &["worktree", "lock", "--reason", &format!("{OWNER_LOCK_PREFIX}{label}"), &path.to_string_lossy()]);
    locked.ok() || locked.stderr.to_lowercase().contains("already locked")
}

/// Marker and lock of a checkout Topics created or restored.
pub fn mark_owned(repo: &Path, path: &Path, row: &crate::api::Worktree) {
    let marker = OwnerMarker {
        worktree_id: row.id.clone(),
        project_id: row.project_id.clone(),
        created_at: row.created_at.clone(),
        ..OwnerMarker::default()
    };
    write_owner_marker(path, &marker);
    lock_owned(repo, path, &row.name);
}

/// What the `claude-code:` lock rule looks at. `None` is "cannot tell".
#[derive(Debug, Clone)]
pub struct ClaudeCodeLockFacts {
    pub lock_reason: String,
    pub marker: Option<OwnerMarker>,
    pub transcript_idle_ms: Option<f64>,
    pub dirty: bool,
    /// Every commit of HEAD is on a remote.
    pub merged_or_pushed: bool,
    pub age_ms: Option<f64>,
    pub abandon_ms: f64,
}

/// `Ok` lifts the lock, `Err` says why it stays.
pub fn claude_code_lock_verdict(facts: &ClaudeCodeLockFacts) -> Result<(), &'static str> {
    let Some(session) = facts.lock_reason.strip_prefix(CLAUDE_CODE_LOCK_PREFIX) else { return Err("not a claude-code lock") };
    let named = facts.marker.as_ref().is_some_and(|marker| {
        marker.creator.as_deref() == Some("claude-code") && !session.is_empty() && marker.session.as_ref().is_some_and(|s| s.id == session)
    });
    if !named {
        return Err("the marker does not name this session");
    }
    if !facts.transcript_idle_ms.is_some_and(|idle| idle >= facts.abandon_ms) {
        return Err("the session transcript is not silent long enough");
    }
    if facts.dirty {
        return Err("the tree has changes");
    }
    if !facts.merged_or_pushed {
        return Err("commits that are on no remote");
    }
    if !facts.age_ms.is_some_and(|age| age >= DAY_MS) {
        return Err("younger than 24 h");
    }
    Ok(())
}

/// Milliseconds of an ISO moment as `Date.toISOString` writes it.
pub fn iso_ms(text: &str) -> Option<i64> {
    let number = |from: usize, to: usize| text.get(from..to)?.parse::<i64>().ok();
    if text.len() < 20 || !text.ends_with('Z') || text.get(10..11) != Some("T") {
        return None;
    }
    let (year, month, day) = (number(0, 4)?, number(5, 7)?, number(8, 10)?);
    let (hour, minute, second) = (number(11, 13)?, number(14, 16)?, number(17, 19)?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let millis = if text.len() >= 24 { number(20, 23)? } else { 0 };
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    Some(((days * 24 + hour) * 60 + minute) * 60_000 + second * 1000 + millis)
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

/// Git is asked only when the files alone would already allow the lift.
pub fn read_claude_code_lock_facts(path: &Path, lock_reason: &str, abandon_days: f64) -> ClaudeCodeLockFacts {
    let marker = read_owner_marker(path);
    let now = now_ms();
    let transcript = marker.as_ref().and_then(|m| m.session.as_ref()?.transcript.clone());
    let changed = transcript.and_then(|file| std::fs::metadata(file).ok()?.modified().ok());
    let mut facts = ClaudeCodeLockFacts {
        lock_reason: lock_reason.to_owned(),
        transcript_idle_ms: changed.map(|at| at.elapsed().map_or(0.0, |d| d.as_millis() as f64)),
        dirty: false,
        merged_or_pushed: true,
        age_ms: marker.as_ref().and_then(|m| iso_ms(&m.created_at)).map(|born| (now - born).max(0) as f64),
        abandon_ms: abandon_days * DAY_MS,
        marker,
    };
    let worth_asking = claude_code_lock_verdict(&facts).is_ok();
    facts.dirty = true;
    facts.merged_or_pushed = false;
    if worth_asking {
        let status = git(path, &["--no-optional-locks", "status", "--porcelain"]);
        facts.dirty = !status.ok() || !status.stdout.trim().is_empty();
        let ahead = git(path, &["rev-list", "--count", "HEAD", "--not", "--remotes"]);
        facts.merged_or_pushed = ahead.ok() && ahead.stdout.trim() == "0";
    }
    facts
}

/// `lockLiftRule`: Topics' own lock always, a `claude-code:` one when its session is
/// over and nothing would be lost, any other never.
pub fn may_lift_lock(entry: &ListedWorktree, abandon_days: f64) -> bool {
    if !entry.locked || locked_by_topics(entry) {
        return true;
    }
    let reason = entry.lock_reason.as_deref().unwrap_or_default();
    claude_code_lock_verdict(&read_claude_code_lock_facts(Path::new(&entry.path), reason, abandon_days)).is_ok()
}

/// The lock read off the admin folder, for when git cannot list. `None`: unknown,
/// which means protected.
pub fn read_lock_off_disk(path: &Path) -> Option<ListedWorktree> {
    let mut entry = ListedWorktree { path: path.to_string_lossy().into_owned(), ..ListedWorktree::default() };
    match path.join(".git").metadata() {
        Err(error) => return (error.kind() == ErrorKind::NotFound).then_some(entry),
        Ok(found) if !found.is_file() => return Some(entry),
        Ok(_) => {}
    }
    match std::fs::read_to_string(worktree_admin_dir(path)?.join("locked")) {
        Ok(reason) => {
            entry.locked = true;
            let reason = reason.strip_suffix('\n').map_or(reason.as_str(), |r| r.strip_suffix('\r').unwrap_or(r));
            entry.lock_reason = (!reason.is_empty()).then(|| reason.to_owned());
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(_) => return None,
    }
    Some(entry)
}

/// Lifts a lock its rule allows. `false`: the checkout is still protected.
pub fn unlock_owned(repo: &Path, path: &Path, may_lift: impl Fn(&ListedWorktree) -> bool) -> bool {
    let entry = match list_repo_worktrees(repo) {
        Some(listed) => {
            let wanted = canonical_path(path);
            match listed.into_iter().find(|w| canonical_path(Path::new(&w.path)) == wanted) {
                Some(entry) => entry,
                None => return true,
            }
        }
        None => match read_lock_off_disk(path) {
            Some(entry) => entry,
            None => return false,
        },
    };
    if !entry.locked {
        return true;
    }
    may_lift(&entry) && git(repo, &["worktree", "unlock", &path.to_string_lossy()]).ok()
}
