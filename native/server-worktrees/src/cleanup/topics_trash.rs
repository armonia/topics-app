//! `topics-trash.ts`: Topics' own Trash, for the systems that have none, so that a
//! folder is neither deleted at once nor kept for ever. In by rename only, out by
//! `scripts/topics-trash.ts`, or for good after 7 days; sooner, the oldest first
//! and never before 24 hours, while the disk is short. Never for good while its
//! commit is published nowhere.
//!
//!   {TOPICS_HOME}/removed-folders/{ms}-{rand}/entry.json
//!   {TOPICS_HOME}/removed-folders/{ms}-{rand}/folder

use std::hash::{BuildHasher, Hasher};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use topics_server_core::js::iso_time;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_core::Db;

use super::disk::{parse_date as parse_iso_ms, process_env};
use super::salvage::ARCHIVE_REF_PREFIX;
use super::saved::{unpublished_commit, SavedMemo};
use super::idle::resolve_cargo;
use super::slim::{directory_size_bytes, parse_slim_skip, slim_folder, SlimOptions};
use crate::api::git;

const KEEP_MS: i64 = 7 * 24 * 3_600_000;
const SHORT_DISK_KEEP_MS: i64 = 24 * 3_600_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrashEntry {
    pub version: u8,
    pub id: String,
    pub from: String,
    pub name: String,
    pub repo: Option<String>,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub task: Option<String>,
    pub at: String,
    pub bytes: u64,
}

pub fn topics_trash_dir(topics_home: &Path) -> PathBuf {
    topics_home.join("removed-folders")
}

/// The commit of an entry is held while the entry lives: its branch may be deleted right after.
pub fn trash_ref(id: &str) -> String {
    format!("{ARCHIVE_REF_PREFIX}trash/{id}")
}

fn real_directory(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.is_dir())
}

fn is_entry_name(id: &str) -> bool {
    id.split_once('-').is_some_and(|(ms, rand)| {
        ms.len() == 13 && ms.bytes().all(|b| b.is_ascii_digit()) && rand.len() == 6 && rand.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

/// The entries Topics wrote, the oldest first. Anything else in there is not listed.
pub fn list_topics_trash(dir: &Path) -> Vec<TrashEntry> {
    if !real_directory(dir) {
        return Vec::new();
    }
    let Ok(read) = std::fs::read_dir(dir) else { return Vec::new() };
    let entry = |id: String| {
        let at = dir.join(&id);
        let card = at.join("entry.json");
        if !is_entry_name(&id) || !real_directory(&at) || !real_directory(&at.join("folder")) || !std::fs::symlink_metadata(&card).is_ok_and(|m| m.is_file()) {
            return None;
        }
        let entry: TrashEntry = serde_json::from_slice(&std::fs::read(card).ok()?).ok()?;
        (entry.version == 1 && entry.id == id && parse_iso_ms(&entry.at).is_some()).then_some(entry)
    };
    let mut out: Vec<TrashEntry> = read.flatten().filter_map(|e| entry(e.file_name().to_string_lossy().into_owned())).collect();
    out.sort_by_key(|e| parse_iso_ms(&e.at));
    out
}

/// Where a folder comes from. Only a checkout says a repository.
#[derive(Debug, Default, Clone)]
pub struct Origin {
    pub repo: Option<String>,
    pub branch: Option<String>,
    pub task: Option<String>,
}

/// What a folder says of itself, for the doors that only get its path.
pub fn origin_of(path: &Path) -> Origin {
    if !path.join(".git").exists() {
        return Origin::default();
    }
    let said = |args: &[&str]| {
        let out = git(path, args);
        (out.code == 0).then(|| out.stdout.trim().to_owned()).filter(|s| !s.is_empty())
    };
    let repo = said(&["rev-parse", "--path-format=absolute", "--git-common-dir"])
        .and_then(|common| Path::new(&common).parent().map(|p| p.to_string_lossy().into_owned()));
    Origin { repo, branch: said(&["symbolic-ref", "--short", "-q", "HEAD"]), task: None }
}

/// `taskOfWorktree` for the folder of a row: worktree -> topic -> card, else its latest live attempt.
pub fn task_of_folder(db: &Connection, path: &str) -> Option<String> {
    let first = |sql: &str| db.query_row(sql, [path], |r| r.get::<_, String>(0)).optional().ok().flatten();
    first("SELECT t.id FROM worktrees w JOIN topics p ON p.worktree_id = w.id JOIN tasks t ON t.assigned_topic_id = p.id WHERE w.abs_path = ?1 LIMIT 1")
        .or_else(|| {
            first("SELECT t.id FROM worktrees w JOIN task_attempts a ON a.worktree_id = w.id JOIN tasks t ON t.id = a.task_id WHERE w.abs_path = ?1 AND a.state <> 'discarded' ORDER BY a.created_at DESC LIMIT 1")
        })
}

/// What a test stands in for: the clock, the disks and the rename.
pub struct Move<'a> {
    pub dir: &'a Path,
    pub now_ms: i64,
    pub device_of: &'a dyn Fn(&Path) -> std::io::Result<u64>,
    pub rename: &'a dyn Fn(&Path, &Path) -> std::io::Result<()>,
}

pub fn device_of(path: &Path) -> std::io::Result<u64> {
    let meta = std::fs::metadata(path)?;
    #[cfg(unix)]
    return Ok(std::os::unix::fs::MetadataExt::dev(&meta));
    // Elsewhere a rename across disks fails by itself.
    #[cfg(not(unix))]
    {
        let _ = meta;
        Ok(0)
    }
}

fn random_hex6() -> String {
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_u32(std::process::id());
    format!("{:06x}", hasher.finish() & 0xff_ffff)
}

fn create_private(dir: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)
}

pub fn move_to_topics_trash(path: &Path, origin: &Origin, how: &Move) -> Result<TrashEntry, String> {
    let id = format!("{:013}-{}", how.now_ms, random_hex6());
    let at = how.dir.join(&id);
    let repo = origin.repo.as_deref().map(Path::new);
    let mut head = None;
    let mut made = false;
    let mut work = || -> Result<TrashEntry, String> {
        let io = |e: std::io::Error| e.to_string();
        create_private(how.dir).map_err(io)?;
        if !real_directory(how.dir) {
            return Err(format!("{} non è una cartella vera", how.dir.display())); // allow-italian: thread line
        }
        if (how.device_of)(path).map_err(io)? != (how.device_of)(how.dir).map_err(io)? {
            return Err("il cestino di Topics è su un altro disco".into()); // allow-italian: thread line
        }
        std::fs::create_dir(&at).map_err(io)?;
        made = true;
        if let Some(repo) = repo {
            let tip = git(path, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
            head = (tip.code == 0).then(|| tip.stdout.trim().to_owned());
            if head.as_deref().is_some_and(|head| git(repo, &["update-ref", &trash_ref(&id), head]).code != 0) {
                return Err("il commit della cartella non è stato fissato".into()); // allow-italian: thread line
            }
            // Asked to git while the folder is still a checkout: afterwards nobody could say what is ignored.
            let skip = parse_slim_skip(process_env("TOPICS_WORKTREE_SLIM_SKIP").as_deref());
            slim_folder(&|_| true, path, &skip, &SlimOptions { sibling_proofs: false, cargo: resolve_cargo(&process_env) });
        }
        let entry = TrashEntry {
            version: 1,
            id: id.clone(),
            from: path.to_string_lossy().into_owned(),
            name: path.file_name().unwrap_or_default().to_string_lossy().into_owned(),
            repo: origin.repo.clone(),
            branch: origin.branch.clone(),
            head: head.clone(),
            task: origin.task.clone(),
            at: iso_time(how.now_ms),
            bytes: directory_size_bytes(path),
        };
        // The card first: a folder in there that nobody can place would be worse than one that stays.
        let card = serde_json::to_string_pretty(&entry).map_err(|e| e.to_string())?;
        std::fs::write(at.join("entry.json"), format!("{card}\n")).map_err(io)?;
        (how.rename)(path, &at.join("folder")).map_err(io)?;
        Ok(entry)
    };
    work().map_err(|error| {
        if made {
            let _ = std::fs::remove_file(at.join("entry.json"));
            // Not empty: left for a person.
            let _ = std::fs::remove_dir(&at);
            if let (Some(repo), Some(_)) = (repo, &head) {
                git(repo, &["update-ref", "-d", &trash_ref(&id)]);
            }
        }
        format!("non spostata nel cestino di Topics: {error}") // allow-italian: thread line
    })
}

/// Why an entry is not deleted for good: the ends of a card put in here folders whose
/// commits are only in this repository. `None`: a remote has them, or it was no checkout.
pub fn unpublished_entry(db: &Db, dir: &Path, entry: &TrashEntry, now_ms: i64, memo: &SavedMemo) -> Option<String> {
    match (&entry.repo, &entry.head) {
        (Some(repo), Some(head)) => unpublished_commit(db, repo, head, now_ms, memo),
        _ if std::fs::symlink_metadata(dir.join(&entry.id).join("folder/.git")).is_ok() => Some("checkout senza commit leggibile".into()),
        _ => None,
    }
}

/// Deletes for good the entries whose time is over, and says how many went. A time in
/// the future (a clock set back) waits; a disk nobody can measure is not a short one.
/// `kept`: why an entry stays all the same, however old it is or short the disk.
pub fn expire_topics_trash(dir: &Path, now_ms: i64, floor_gb: f64, free_gb: &dyn Fn() -> Option<f64>, kept: &dyn Fn(&TrashEntry) -> Option<String>) -> usize {
    let mut gone = 0;
    for entry in list_topics_trash(dir) {
        let Some(age) = parse_iso_ms(&entry.at).map(|at| now_ms - at) else { continue };
        if age < SHORT_DISK_KEEP_MS || (age < KEEP_MS && !free_gb().is_some_and(|free| free < floor_gb)) {
            continue;
        }
        if let Some(why) = kept(&entry) {
            eprintln!("[topics-trash] {} ({}) stays: {why}", entry.from, entry.id);
            continue;
        }
        let at = dir.join(&entry.id);
        // The folder before its card: a deletion cut short is still an entry, and the next
        // round ends it. `remove_dir_all` unlinks a link it meets, it never goes through it.
        match std::fs::remove_dir_all(at.join("folder")).and_then(|()| std::fs::remove_dir_all(&at)) {
            Ok(()) => {
                if let (Some(repo), Some(_)) = (&entry.repo, &entry.head) {
                    git(Path::new(repo), &["update-ref", "-d", &trash_ref(&entry.id)]);
                }
                gone += 1;
                println!("[topics-trash] deleted {} ({}), there since {}", entry.from, entry.id, entry.at);
            }
            Err(error) => eprintln!("[topics-trash] {} could not be deleted: {error}", entry.id),
        }
    }
    gone
}

#[cfg(test)]
#[path = "topics_trash_tests.rs"]
mod tests;
