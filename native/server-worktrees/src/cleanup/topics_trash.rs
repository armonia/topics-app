//! TOPICS' OWN TRASH (`server/services/topics-trash.ts`), for the systems that
//! have none (a headless Linux node, Windows): without it a folder either was
//! deleted at once or stayed for ever. And the one door ([`folder_trash`]) every
//! automatic removal goes through.
//!
//!   {TOPICS_HOME}/removed-folders/{ms}-{rand}/entry.json   where it came from, repository, branch, commit, card, when
//!   {TOPICS_HOME}/removed-folders/{ms}-{rand}/folder       the folder, minus what can be rebuilt
//!
//! In by `rename` only: never a copy, so a folder on another disk stays where it
//! is. Out by `scripts/topics-trash.ts restore <id>`, or for good after 7 days;
//! sooner, the oldest first and never before 24 hours, while free disk is under
//! the floor the dispatcher already stops at (`worktree_disk_floor_gb`).

use std::hash::{BuildHasher, Hasher};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_core::{js, Db};

use super::disk::{parse_date, process_env, topics_home, Env};
use super::gate::{FolderOrigin, TrashDoor};
use super::root::{read_volume, volume_stat};
use super::salvage::ARCHIVE_REF_PREFIX;
use super::slim::{directory_size_bytes, slim_built, Skip};
use crate::api::git;

const KEEP_MS: i64 = 7 * 24 * 3_600_000;
const SHORT_DISK_KEEP_MS: i64 = 24 * 3_600_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct EntryCard {
    pub version: u32,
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

#[derive(Debug, Clone, PartialEq)]
pub struct TopicsTrashEntry {
    pub card: EntryCard,
    /// Where the folder is now.
    pub folder: PathBuf,
}

pub fn topics_trash_dir(env: Env) -> PathBuf {
    topics_home(env).join("removed-folders")
}

/// The commit of an entry is held while the entry lives: its branch may be
/// deleted right after.
pub fn trash_ref(id: &str) -> String {
    format!("{ARCHIVE_REF_PREFIX}trash/{id}")
}

fn real_directory(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.is_dir())
}

/// `^\d{13}-[0-9a-f]{6}$`.
fn entry_name(id: &str) -> bool {
    id.split_once('-').is_some_and(|(at, rand)| {
        at.len() == 13 && at.bytes().all(|b| b.is_ascii_digit()) && rand.len() == 6 && rand.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

/// The entries Topics wrote, the oldest first. Anything else in there (a link, a
/// card that names another entry) is not listed.
pub fn list_topics_trash(dir: &Path) -> Vec<TopicsTrashEntry> {
    if !real_directory(dir) {
        return Vec::new();
    }
    let Ok(names) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut out: Vec<(i64, TopicsTrashEntry)> = names
        .flatten()
        .filter_map(|e| {
            let id = e.file_name().into_string().ok()?;
            let at = dir.join(&id);
            let folder = at.join("folder");
            if !entry_name(&id) || !real_directory(&at) || !real_directory(&folder) {
                return None;
            }
            let file = at.join("entry.json");
            if !std::fs::symlink_metadata(&file).is_ok_and(|m| m.is_file()) {
                return None;
            }
            let card: EntryCard = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
            let when = parse_date(&card.at)?;
            (card.version == 1 && card.id == id).then_some((when, TopicsTrashEntry { card, folder }))
        })
        .collect();
    out.sort_by(|a, b| (a.0, &a.1.card.id).cmp(&(b.0, &b.1.card.id)));
    out.into_iter().map(|(_, entry)| entry).collect()
}

#[cfg(unix)]
fn device_of(path: &Path) -> std::io::Result<u64> {
    std::fs::metadata(path).map(|m| std::os::unix::fs::MetadataExt::dev(&m))
}

/// Without a device number the drive of the path is what a rename cannot leave.
#[cfg(not(unix))]
fn device_of(path: &Path) -> std::io::Result<u64> {
    let real = std::fs::canonicalize(path)?;
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    if let Some(first) = real.components().next() {
        std::hash::Hash::hash(first.as_os_str(), &mut hasher);
    }
    Ok(hasher.finish())
}

pub struct MoveDeps<'a> {
    pub dir: PathBuf,
    pub now_ms: i64,
    pub device_of: &'a dyn Fn(&Path) -> std::io::Result<u64>,
    pub rename: &'a dyn Fn(&Path, &Path) -> std::io::Result<()>,
}

impl MoveDeps<'static> {
    pub fn real(dir: PathBuf) -> Self {
        MoveDeps { dir, now_ms: js::now_ms(), device_of: &device_of, rename: &|from, to| std::fs::rename(from, to) }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Moved {
    pub target: PathBuf,
    /// What the folder weighs in there, lighter than it was.
    pub bytes: u64,
}

/// Six hexadecimal digits nobody else is likely to pick in the same millisecond.
fn random_suffix() -> String {
    let seed = std::collections::hash_map::RandomState::new().build_hasher().finish();
    format!("{:06x}", seed & 0x00ff_ffff)
}

fn private_dir(dir: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)
}

pub fn move_to_topics_trash(path: &Path, origin: &FolderOrigin, deps: &MoveDeps) -> Result<Moved, String> {
    let id = format!("{:013}-{}", deps.now_ms, random_suffix());
    let at = deps.dir.join(&id);
    let repo = origin.repo.as_deref().filter(|r| !r.is_empty()).map(Path::new);
    let mut head: Option<String> = None;
    let mut made = false;
    let failed = |error: String| format!("non spostata nel cestino di Topics: {error}"); // allow-italian: shown to the person, as Bun writes it
    let moved = (|| -> Result<Moved, String> {
        let io = |error: std::io::Error| failed(error.to_string());
        private_dir(&deps.dir).map_err(io)?;
        if !real_directory(&deps.dir) {
            return Err(format!("{} non è una cartella vera", deps.dir.display())); // allow-italian: shown to the person
        }
        if (deps.device_of)(path).map_err(io)? != (deps.device_of)(&deps.dir).map_err(io)? {
            return Err("il cestino di Topics è su un altro disco".into()); // allow-italian: shown to the person
        }
        std::fs::create_dir(&at).map_err(io)?;
        made = true;
        if let Some(repo) = repo {
            let tip = git(path, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
            head = tip.ok().then(|| tip.stdout.trim().to_string());
            if let Some(head) = &head {
                if !git(repo, &["update-ref", &trash_ref(&id), head]).ok() {
                    return Err(failed("il commit della cartella non è stato fissato".into())); // allow-italian: shown to the person
                }
            }
            // Asked to git while the folder is still a checkout: afterwards nobody
            // could say what is ignored.
            slim_built(path, &Skip::default());
        }
        let bytes = directory_size_bytes(path);
        let card = EntryCard {
            version: 1,
            id: id.clone(),
            from: path.to_string_lossy().into_owned(),
            name: path.file_name().unwrap_or_default().to_string_lossy().into_owned(),
            repo: origin.repo.clone(),
            branch: origin.branch.clone(),
            head: head.clone(),
            task: origin.task.clone(),
            at: js::iso_time(deps.now_ms),
            bytes,
        };
        // The card first: a folder in there that nobody can place would be worse
        // than one that stays.
        let text = serde_json::to_string_pretty(&card).map_err(|e| failed(e.to_string()))?;
        std::fs::write(at.join("entry.json"), format!("{text}\n")).map_err(io)?;
        let target = at.join("folder");
        (deps.rename)(path, &target).map_err(io)?;
        Ok(Moved { target, bytes })
    })();
    if moved.is_err() && made {
        // Not written yet, or not empty (left for a person): neither matters.
        let _ = std::fs::remove_file(at.join("entry.json"));
        let _ = std::fs::remove_dir(&at);
        if let (Some(repo), Some(_)) = (repo, &head) {
            git(repo, &["update-ref", "-d", &trash_ref(&id)]);
        }
    }
    moved
}

pub struct ExpireDeps<'a> {
    pub dir: PathBuf,
    pub now_ms: i64,
    /// Free GB under which the oldest go early.
    pub floor_gb: f64,
    /// `None` when nobody can measure it: that is not a short disk.
    pub free_gb: &'a dyn Fn() -> Option<f64>,
}

/// The free GB of the volume of the Trash.
pub fn free_gb_of(dir: &Path) -> Option<f64> {
    read_volume(&dir.to_string_lossy(), &volume_stat).map(|v| v.free_gb)
}

/// Deletes for good the entries whose time is over. Returns how many went. A
/// time in the future (a clock set back) waits.
pub fn expire_topics_trash(deps: &ExpireDeps) -> usize {
    let short_disk = || (deps.free_gb)().is_some_and(|free| free < deps.floor_gb);
    let mut gone = 0;
    for entry in list_topics_trash(&deps.dir) {
        let card = &entry.card;
        let age = deps.now_ms - parse_date(&card.at).unwrap_or(deps.now_ms);
        if age < SHORT_DISK_KEEP_MS || (age < KEEP_MS && !short_disk()) {
            continue;
        }
        // The folder before its card: a deletion cut short is still an entry, and
        // the next round ends it. `remove_dir_all` unlinks a link it meets, it
        // never goes through it.
        let removed = std::fs::remove_dir_all(&entry.folder).and_then(|()| std::fs::remove_dir_all(deps.dir.join(&card.id)));
        if let Err(error) = removed {
            eprintln!("[topics-trash] {} could not be deleted {error}", card.id);
            continue;
        }
        if let (Some(repo), Some(_)) = (&card.repo, &card.head) {
            git(Path::new(repo), &["update-ref", "-d", &trash_ref(&card.id)]);
        }
        gone += 1;
        println!("[topics-trash] deleted {} ({}), there since {}", card.from, card.id, card.at);
    }
    gone
}

/// The e2e server says no: its folders must not fill the Trash of whoever runs
/// it ([`topics_server_files::has_trash`] answers that too).
pub fn uses_system_trash(env: Env) -> bool {
    topics_server_files::has_trash(env)
}

/// The card a worktree row belongs to (`worktree-task-of.ts`): worktree, topic,
/// task, else the latest non-discarded attempt that used it.
fn task_of_worktree(db: &Connection, worktree_id: &str) -> rusqlite::Result<Option<String>> {
    let topic: Option<String> = db.query_row("SELECT id FROM topics WHERE worktree_id = ? LIMIT 1", [worktree_id], |r| r.get(0)).optional()?;
    if let Some(topic) = topic {
        let task = db.query_row("SELECT id FROM tasks WHERE assigned_topic_id = ? LIMIT 1", [topic], |r| r.get(0)).optional()?;
        if task.is_some() {
            return Ok(task);
        }
    }
    let attempt = db
        .query_row(
            "SELECT t.id FROM task_attempts a JOIN tasks t ON t.id = a.task_id \
             WHERE a.worktree_id = ? AND a.state <> 'discarded' ORDER BY a.created_at DESC LIMIT 1",
            [worktree_id],
            |r| r.get(0),
        )
        .optional();
    // The table is absent on old hosts.
    Ok(attempt.unwrap_or(None))
}

/// The one door of every automatic removal: the system's Trash, or Topics' own
/// where there is none. It never deletes instead.
pub fn folder_trash(db: Option<Db>, env: impl Fn(&str) -> Option<String> + Send + Sync + 'static) -> TrashDoor {
    Arc::new(move |path: &Path, origin: &FolderOrigin| {
        if uses_system_trash(&env) {
            return topics_server_files::move_to_trash(path).map(|()| None);
        }
        let mut origin = origin.clone();
        if origin.task.is_none() {
            // The card is a label, not a condition.
            if let (Some(db), Some(id)) = (&db, &origin.worktree_id) {
                origin.task = db.read_blocking(|c| task_of_worktree(c, id)).unwrap_or(None);
            }
        }
        move_to_topics_trash(path, &origin, &MoveDeps::real(topics_trash_dir(&env))).map(|moved| Some(moved.bytes))
    })
}

/// [`folder_trash`] with the variables of this process.
pub fn process_folder_trash(db: Option<Db>) -> TrashDoor {
    folder_trash(db, process_env)
}
