//! Topics' own Trash (WORKTREE-09), for the systems that have none (Windows, a
//! headless Linux): without it a finished folder would stay there for ever.
//!
//!   removed-folders/{ms}-{rand}/entry.json   where it came from, repository, branch, commit, card, when
//!   removed-folders/{ms}-{rand}/folder       the folder, minus what can be rebuilt (`slim.rs`)
//!   removed-folders/{ms}-{rand}.deleting     an entry on its way out, no longer one
//!
//! What a deleted chat leaves goes in one entry of its own (`own_trash_chat.rs`).
//! A folder goes in by rename only, never a copy: one on another disk stays where it is.
//! Out back where it was (`own_trash_restore.rs`), or for good after 7
//! days; sooner, the oldest first and never before Topics was on for 24 hours, while
//! free disk is under the floor. Never for good while `why_entry_stays` has a reason,
//! nor while the clock holds (`own_trash_clock.rs`). What only the folder holds is
//! looked for as it goes in, whatever road brings it, and what came after that as it is
//! about to be deleted: that entry waits for a person.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{js, Db};

use super::disk::{names_in, parse_date, topics_home, Env, DAY_MS};
use super::own_trash_chat::HeldPath;
use super::own_trash_clock::OwnTrashClock;
use super::own_trash_restore::given_back;
use super::process_cwds::refuses_to_move;
use super::salvage::ARCHIVE_REF_PREFIX;
use super::saved::{file_only_in_folder, nested_repository_inside, unpublished_commit, SavedMemo};
use super::slim::{directory_size_bytes, goes_by_name, slim_by_name};
use crate::api::git;
use crate::lifecycle::random;

pub(super) const KEEP_MS: i64 = 7 * DAY_MS;
const SHORT_DISK_KEEP_MS: i64 = DAY_MS;
pub(super) const CARD_VERSION: u8 = 1;
const LEAVING: &str = ".deleting";
/// How long a folder is searched: for repositories as it goes in, for later files afterwards.
const SEARCH_TIME: Duration = Duration::from_secs(60);

/// What is written beside a folder, and what the command that puts it back reads.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OwnTrashEntry {
    pub(super) version: u8,
    pub id: String,
    pub from: String,
    pub name: String,
    pub repo: Option<String>,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub task: Option<String>,
    /// The title of its card, else the name of its chat, as it went in.
    pub title: Option<String>,
    /// An evidence folder (screenshots and test files), not a working copy.
    #[serde(default)]
    pub files: bool,
    /// The id of a deleted chat: the entry holds its files, and `contents` says where each was.
    #[serde(default)]
    pub chat: Option<String>,
    #[serde(default)]
    pub contents: Vec<HeldPath>,
    /// What only this folder holds, or why nobody could tell: no round deletes it then.
    /// A card that is silent about it was written by somebody who did not look.
    #[serde(default = "nobody_looked")]
    pub only_here: Option<String>,
    /// When its files were looked at, by the clock of this computer, and how many there were:
    /// a newer one, or one more, came later.
    #[serde(default)]
    pub(super) looked_ms: Option<i64>,
    #[serde(default)]
    pub(super) held_files: Option<u64>,
    pub at: String,
    pub bytes: u64,
}

fn nobody_looked() -> Option<String> {
    Some("nessuno ha guardato che cosa c'è solo lì".into())
}

/// What the server knows of a folder as it goes in: afterwards the tie is gone.
#[derive(Debug, Clone, Default)]
pub struct OwnTrashLabel {
    /// The card it served, which keeps the entry while it is open.
    pub task: Option<String>,
    pub title: Option<String>,
    pub files: bool,
}

pub fn own_trash_dir(env: Env) -> PathBuf {
    topics_home(env).join("removed-folders")
}

/// A round that deletes an entry and a restore that takes it out never meet: a deletion
/// goes on inside a folder that was renamed under it.
pub(super) fn own_trash_turn() -> MutexGuard<'static, ()> {
    static TURN: Mutex<()> = Mutex::new(());
    TURN.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The commit of an entry is held while the entry lives: its branch may be deleted right after.
pub(super) fn trash_ref(id: &str) -> String {
    format!("{ARCHIVE_REF_PREFIX}trash/{id}")
}

/// Never a link, which would lead out of here.
pub(super) fn real_directory(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|found| found.is_dir())
}

fn is_entry_name(name: &str) -> bool {
    name.split_once('-').is_some_and(|(at, tail)| {
        (at.len(), tail.len()) == (13, 6)
            && at.bytes().all(|b| b.is_ascii_digit())
            && tail.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

fn read_entry(dir: &Path, id: &str) -> Option<(i64, OwnTrashEntry)> {
    let (at, card) = (dir.join(id), dir.join(id).join("entry.json"));
    if !real_directory(&at) || !real_directory(&at.join("folder")) || !fs::symlink_metadata(&card).ok()?.is_file() {
        return None;
    }
    let entry: OwnTrashEntry = serde_json::from_slice(&fs::read(card).ok()?).ok()?;
    let since = parse_date(&entry.at)?;
    (entry.version == CARD_VERSION && entry.id == id).then_some((since, entry))
}

/// The entries Topics wrote and when, the oldest first. Anything else in there is
/// not listed: a link, a card that names another entry, somebody's folder.
pub fn own_trash_entries(dir: &Path) -> Vec<(i64, OwnTrashEntry)> {
    let names = real_directory(dir).then(|| names_in(dir)).flatten().unwrap_or_default();
    let mut found: Vec<_> = names.iter().filter(|name| is_entry_name(name)).filter_map(|id| read_entry(dir, id)).collect();
    found.sort_by_key(|(since, _)| *since);
    found
}

/// A rename goes no further than its disk. Asked first: by then the folder would
/// have lost what can be rebuilt.
pub(super) fn same_disk(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    let disk = |path: &Path| fs::metadata(path).map(|found| std::os::unix::fs::MetadataExt::dev(&found)).ok();
    #[cfg(not(unix))]
    let disk = |path: &Path| fs::canonicalize(path).ok()?.components().next().map(|disk| disk.as_os_str().to_owned());
    disk(a).is_some_and(|known| disk(b) == Some(known))
}

pub(super) fn private_dir(dir: &Path) -> std::io::Result<()> {
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = fs::DirBuilder::new();
    // A folder in here may hold the only copy of somebody's keys.
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.recursive(true).create(dir)
}

/// Repository, branch and commit of a linked worktree. A clone of its own carries
/// them with it, and any other folder has none.
fn checkout_facts(path: &Path) -> [Option<String>; 3] {
    if !path.join(".git").is_file() {
        return Default::default();
    }
    let ask = |args: &[&str]| Some(git(path, args)).filter(|out| out.ok()).map(|out| out.stdout.trim().to_owned());
    let common = ask(&["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    [
        common.map(|dir| dir.strip_suffix("/.git").unwrap_or(&dir).to_owned()),
        ask(&["symbolic-ref", "--short", "-q", "HEAD"]),
        ask(&["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]),
    ]
}

/// A repository inside the folder, whose commits may be published nowhere. A folder
/// that could not be read through counts as one.
fn repository_inside(path: &Path) -> Option<String> {
    nested_repository_inside(path, Instant::now() + SEARCH_TIME).unwrap_or_else(|error| Some(format!("lettura fallita: {error}")))
}

/// The folder goes in there, or stays whole where it is with the reason. `label`
/// is for whoever looks for it, not a condition of the move.
pub fn move_to_own_trash(path: &Path, dir: &Path, label: OwnTrashLabel, now_ms: i64) -> Result<(), String> {
    // Before a single file is touched: the rounds would take back what a person has just taken out.
    if let Some(why) = given_back(dir, path, now_ms) {
        return Err(format!("non spostata nel cestino di Topics: {why}"));
    }
    let id = format!("{now_ms:013}-{:06x}", random() & 0xff_ffff);
    let at = dir.join(&id);
    let [repo, branch, head] = checkout_facts(path);
    let held = || repo.as_deref().zip(head.as_deref());
    let moved = (|| {
        private_dir(dir).map_err(|error| error.to_string())?;
        if !real_directory(dir) {
            return Err(format!("{} non è una cartella vera", dir.display()));
        }
        if !same_disk(path, dir) {
            return Err("il cestino di Topics è su un altro disco".into());
        }
        if let Some(why) = refuses_to_move(path) {
            return Err(why);
        }
        // Before the slimming, which looks for none and would take the one under `node_modules`.
        let look = || (js::now_ms(), files_in(path, i64::MAX).ok().map(|(held, _)| held));
        let mut looked = look();
        let mut only_here = repository_inside(path);
        if let Some((repo, head)) = held() {
            if !git(Path::new(repo), &["update-ref", &trash_ref(&id), head]).ok() {
                return Err("il commit della cartella non è stato fissato".into());
            }
            // Both asked to git while the folder is still a checkout: afterwards nobody could say what
            // is ignored. What can be rebuilt goes first, or a `target` would keep every folder.
            if only_here.is_none() {
                slim_by_name(path);
                looked = look();
                only_here = file_only_in_folder(path, Path::new(repo));
            }
        }
        let card = OwnTrashEntry {
            version: CARD_VERSION,
            id: id.clone(),
            from: path.to_string_lossy().into_owned(),
            name: path.file_name().unwrap_or_default().to_string_lossy().into_owned(),
            repo: repo.clone(),
            branch: branch.clone(),
            head: head.clone(),
            task: label.task,
            title: label.title.filter(|title| !title.trim().is_empty()),
            files: label.files,
            chat: None,
            contents: Vec::new(),
            only_here,
            looked_ms: Some(looked.0),
            held_files: looked.1,
            at: js::iso_time(now_ms),
            bytes: directory_size_bytes(path),
        };
        let text = serde_json::to_string_pretty(&card).map_err(|error| error.to_string())?;
        // The card first: a folder in there that nobody can place would be worse than one that stays.
        let put = fs::create_dir(&at).and_then(|()| fs::write(at.join("entry.json"), text + "\n")).and_then(|()| fs::rename(path, at.join("folder")));
        put.map_err(|error| error.to_string())
    })();
    moved.map_err(|why| {
        let _ = fs::remove_file(at.join("entry.json"));
        // Not empty: left for a person.
        let _ = fs::remove_dir(&at);
        if let Some((repo, _)) = held() {
            git(Path::new(repo), &["update-ref", "-d", &trash_ref(&id)]);
        }
        format!("non spostata nel cestino di Topics: {why}")
    })
}

/// How many files a folder holds, and the first one written after `looked_ms`. What can be
/// rebuilt does not count. The date the system keeps (`ctime`) is not asked: it moves when
/// another link to the same file is made or removed, wherever that is.
fn files_in(folder: &Path, looked_ms: i64) -> std::io::Result<(u64, Option<String>)> {
    let (until, mut held) = (Instant::now() + SEARCH_TIME, 0);
    let mut left = vec![folder.to_path_buf()];
    while let Some(at) = left.pop() {
        for found in fs::read_dir(&at)? {
            if Instant::now() >= until {
                return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "la cartella non si è letta in tempo"));
            }
            let found = found?;
            let (path, meta) = (found.path(), found.metadata()?);
            if meta.is_dir() {
                if !goes_by_name(&path) {
                    left.push(path);
                }
                continue;
            }
            held += 1;
            let written = meta.modified().ok().and_then(|at| at.duration_since(UNIX_EPOCH).ok());
            if written.is_some_and(|since| since.as_millis() as i64 > looked_ms) {
                let name = path.strip_prefix(folder).unwrap_or(&path);
                return Ok((held, Some(name.to_string_lossy().into_owned())));
            }
        }
    }
    Ok((held, None))
}

/// What keeps an entry, as a code: whoever shows it says it in the person's language.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OwnTrashKeptBy {
    /// Its card is open, or cannot be read.
    Card,
    /// Its commit is not published, or nobody can tell.
    Work,
    /// It holds something git does not, and nothing else has it: a person decides.
    Files,
    /// The clock of the computer jumped.
    Clock,
    /// The cleanup is switched off.
    Off,
}

/// A hold: the code, and the whole sentence.
#[derive(Debug, Clone, PartialEq)]
pub struct OwnTrashHold {
    pub by: OwnTrashKeptBy,
    pub why: String,
}

/// A card at work again takes its folder back; one that is gone holds nothing.
fn card_open(db: &Db, task: &str) -> Option<String> {
    let open = "SELECT 1 FROM tasks WHERE id = ? AND status <> 'done' AND COALESCE(archived, 0) = 0";
    match db.read_blocking(|c| c.query_row(open, [task], |_| Ok(())).optional()) {
        Err(error) => Some(format!("la sua card non si legge: {error}")),
        Ok(found) => found.map(|()| "la sua card è aperta".into()),
    }
}

/// Why an entry stays however old it is or short the disk, `None` when nothing holds
/// it: its card first, then what its own card says of its files, last the remotes. The
/// ends of a card put in here folders whose commits are only in their repository.
pub fn why_entry_stays(db: &Db, dir: &Path, entry: &OwnTrashEntry, now_ms: i64, memo: &SavedMemo) -> Option<OwnTrashHold> {
    if let Some(why) = entry.task.as_deref().and_then(|task| card_open(db, task)) {
        return Some(OwnTrashHold { by: OwnTrashKeptBy::Card, why });
    }
    let looked_ms = entry.looked_ms.or_else(|| parse_date(&entry.at)).unwrap_or(0);
    // On Linux a folder is moved with whoever works in it, and they go on writing there.
    let later = || match files_in(&dir.join(&entry.id).join("folder"), looked_ms) {
        Ok((_, Some(name))) => Some(format!("un file arrivato dopo la cartella: {name}")),
        // One moved in, or copied with its date, is older than the folder.
        Ok((held, None)) => entry.held_files.filter(|then| held > *then).map(|then| format!("{} file in più di quando è entrata", held - then)),
        Err(error) => Some(format!("lettura fallita: {error}")),
    };
    if let Some(why) = entry.only_here.clone().or_else(later) {
        return Some(OwnTrashHold { by: OwnTrashKeptBy::Files, why });
    }
    let work = match (&entry.repo, &entry.head) {
        (Some(repo), Some(head)) => unpublished_commit(db, repo, head, now_ms, memo),
        // A `.git` and no commit to ask about: nobody can say what would be lost.
        _ => match fs::symlink_metadata(dir.join(&entry.id).join("folder/.git")) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            _ => Some("repository git senza un commit da chiedere ai remoti".into()),
        },
    };
    work.map(|why| OwnTrashHold { by: OwnTrashKeptBy::Work, why })
}

/// What a round cut short left behind: already out of the list, so no hold keeps it.
fn finish_deletions(dir: &Path) {
    let _turn = own_trash_turn();
    for name in names_in(dir).unwrap_or_default() {
        let at = dir.join(&name);
        if name.strip_suffix(LEAVING).is_some_and(is_entry_name) && real_directory(&at) {
            if let Err(error) = fs::remove_dir_all(&at) {
                eprintln!("[topics-trash] {name} could not be deleted: {error}");
            }
        }
    }
}

/// Out of the list in one step, then off the disk: a deletion cut short must not leave half a
/// folder listed as a whole one. Windows refuses the step while a file inside is open, and the
/// entry is then whole. `commit`: the ref that held its commit goes too.
pub(super) fn take_away(dir: &Path, entry: &OwnTrashEntry, commit: bool) -> std::io::Result<()> {
    let leaving = dir.join(format!("{}{LEAVING}", entry.id));
    fs::rename(dir.join(&entry.id), &leaving)?;
    if let (true, Some(repo), Some(_)) = (commit, &entry.repo, &entry.head) {
        git(Path::new(repo), &["update-ref", "-d", &trash_ref(&entry.id)]);
    }
    // A link inside is unlinked, never followed. What is left, the next round finishes.
    if let Err(error) = fs::remove_dir_all(&leaving) {
        eprintln!("[topics-trash] {} is not all deleted yet: {error}", entry.id);
    }
    Ok(())
}

/// Deletes for good the entries whose time is over and says how many went. A time
/// in the future (a clock set back) waits; a disk nobody can measure is not short.
/// `clock`: nothing goes while it holds. `kept`: why an entry stays all the same.
pub fn expire_own_trash(
    dir: &Path,
    clock: &OwnTrashClock,
    now_ms: i64,
    floor_gb: f64,
    free_gb: &dyn Fn() -> Option<f64>,
    kept: &dyn Fn(&OwnTrashEntry) -> Option<OwnTrashHold>,
) -> usize {
    // No folder of its own yet: nothing to delete, and nothing to write down in it.
    if !real_directory(dir) {
        return 0;
    }
    finish_deletions(dir);
    let entries = own_trash_entries(dir);
    if !clock.round(dir, now_ms, entries.iter().map(|(_, entry)| entry.id.as_str())) {
        return 0;
    }
    let short_disk = || free_gb().is_some_and(|free| free < floor_gb);
    let (mut gone, mut staying) = (0, 0);
    for (since, entry) in entries {
        let age = now_ms - since;
        // The clock may have been put forward by less than a hold notices: a day of Topics on too.
        let a_day = || age >= SHORT_DISK_KEEP_MS && clock.on_for(&entry.id) >= SHORT_DISK_KEEP_MS;
        if age < KEEP_MS && !(a_day() && short_disk()) {
            continue;
        }
        if kept(&entry).is_some() {
            staying += 1;
            continue;
        }
        let _turn = own_trash_turn();
        if let Err(error) = take_away(dir, &entry, true) {
            eprintln!("[topics-trash] {} could not be taken out to be deleted: {error}", entry.id);
            continue;
        }
        println!("[topics-trash] deleted {} ({}), there since {}", entry.from, entry.id, entry.at);
        gone += 1;
    }
    // One line, not one each: what waits for a person is there at every round. Its reason is in the list.
    if staying > 0 {
        println!("[topics-trash] {staying} folder(s) past their time stay");
    }
    gone
}
