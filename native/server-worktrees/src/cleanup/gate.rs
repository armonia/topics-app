//! `server/services/cleanup-gate.ts`: the gate of every timed road that removes
//! folders. Each asks [`CleanupGate::unsaved`] right before a folder goes; the
//! gate reads the mode again at every question, applies the one rule
//! (`saved.rs`) and leaves the trace a removed folder can be rebuilt from.
//!
//! The gate also does the removal, so that the last look at the files sits right
//! before it. The folder goes to the Trash, whole: a mistake can be taken back,
//! and that space is counted apart, never as freed. With no Trash it stays.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::ser::SerializeMap;
use serde::{Serialize, Serializer};
use serde_json::json;
use topics_server_core::{js, Db};

use super::disk::exists;
use super::gc_mode::GcMode;
use super::process_cwds::{refuses_to_move, ProcessRead};
use super::salvage::{hidden_file_reason, ARCHIVE_REF_PREFIX};
use super::saved::{file_only_in_folder, nested_checkout, nested_checkout_under, not_fully_saved, CleanupFolder, SavedMemo, SavedSources};
use super::slim::directory_size_bytes;
use crate::api::git;
use crate::branches::worktree_has_uncommitted;
use crate::lifecycle::read_lock_off_disk;
use crate::ports::OwnIgnored;

/// The door to the Trash. It never deletes instead: an `Err` leaves the folder.
pub type TrashDoor = Arc<dyn Fn(&Path) -> Result<(), String> + Send + Sync>;

/// Into the Trash, never a deletion instead: one the Trash refuses stays where it
/// is, and this is why.
pub(crate) fn to_trash(trash: &TrashDoor, repo: &Path, path: &str) -> Option<String> {
    match trash(Path::new(path)) {
        Err(error) => return Some(format!("Cestino: {error}")),
        Ok(()) if exists(path) => return Some("Cestino: la cartella è ancora lì".into()),
        Ok(()) => {}
    }
    // Only this registration: `prune` would also drop those of other folders that are merely missing.
    git(repo, &["worktree", "remove", path]);
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum CleanupRoad {
    Gc,
    SessionEnd,
    NativeChat,
    Nightly,
    CardClose,
}

impl CleanupRoad {
    fn as_str(self) -> &'static str {
        match self {
            CleanupRoad::Gc => "gc",
            CleanupRoad::SessionEnd => "session-end",
            CleanupRoad::NativeChat => "native-chat",
            CleanupRoad::Nightly => "nightly",
            CleanupRoad::CardClose => "card-close",
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ArchiveRef {
    pub sha: String,
    #[serde(rename = "ref")]
    pub reference: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RemovedFolder {
    pub bytes: u64,
    pub to: String,
    pub ignored: Vec<String>,
    pub path: String,
    pub repo: String,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub at: String,
    /// What only the folder reached.
    pub archive_refs: Vec<ArchiveRef>,
    /// The command that puts the folder back.
    pub restore: String,
}

/// Reasons and how often, in the order first met.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Reasons(pub Vec<(String, usize)>);

impl Serialize for Reasons {
    fn serialize<S: Serializer>(&self, out: S) -> Result<S::Ok, S::Error> {
        let mut map = out.serialize_map(Some(self.0.len()))?;
        for (reason, n) in &self.0 {
            map.serialize_entry(reason, n)?;
        }
        map.end()
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct KeptFolder {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Kept {
    pub reasons: Reasons,
    pub folders: Vec<KeptFolder>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CleanupReport {
    pub version: u32,
    pub road: CleanupRoad,
    pub mode: &'static str,
    pub started_at: String,
    pub finished_at: String,
    pub free_bytes_before: Option<u64>,
    pub free_bytes_after: Option<u64>,
    /// Why the round only listed although nobody chose `list`.
    pub held: Option<String>,
    pub trash: &'static str,
    /// Moved, not freed: the space comes back when a person empties the Trash.
    pub in_trash_bytes: u64,
    pub removed: Vec<RemovedFolder>,
    pub kept: Kept,
}

/// What a gate is built from. `held` says why the mode is held at `list`.
pub struct GateOptions {
    pub road: CleanupRoad,
    pub mode: Box<dyn Fn() -> GcMode + Send + Sync>,
    pub held: Box<dyn Fn() -> Option<String> + Send + Sync>,
    /// Cards, agents and chats; `None`: every folder stays in `saved`.
    pub db: Option<Db>,
    /// `None`: this system has no Trash, and every folder stays.
    pub trash: Option<TrashDoor>,
    /// Why a folder stays because a person has just taken it back from Topics' own Trash.
    pub given_back: Box<dyn Fn(&Path) -> Option<String> + Send + Sync>,
    /// Who holds what, open files included.
    pub read_processes: Box<dyn Fn() -> ProcessRead + Send + Sync>,
    pub own_ignored: Box<dyn Fn(&Path, &Path) -> OwnIgnored + Send + Sync>,
    pub clock: fn() -> i64,
    /// Where the trace goes; `None`: nothing is written.
    pub report_dir: Option<PathBuf>,
}

/// Processes read for a preview are good for this long: it judges many folders
/// and removes none.
const PREVIEW_PROCESSES_MS: i64 = 60_000;
/// A folder cleared longer ago than this and gone since was not removed by the
/// round that closes now.
const CLEARED_TTL_MS: i64 = 60 * 60_000;
const NO_TRASH: &str = "nessun Cestino su questo sistema: la cartella resta";

#[derive(Debug, Clone)]
struct Cleared {
    folder: CleanupFolder,
    head: Option<String>,
    at: i64,
}

struct Taken {
    bytes: u64,
    ignored: Vec<String>,
}

#[derive(Default)]
struct State {
    /// In the order cleared, as Bun's map.
    cleared: Vec<Cleared>,
    taken: HashMap<String, Taken>,
    /// In the order refused.
    refused: Vec<KeptFolder>,
    started: Option<(i64, Option<u64>)>,
    recent: Option<(i64, ProcessRead)>,
}

impl State {
    fn refuse(&mut self, path: &str, reason: &str) {
        match self.refused.iter_mut().find(|k| k.path == path) {
            Some(kept) => kept.reason = reason.to_owned(),
            None => self.refused.push(KeptFolder { path: path.to_owned(), reason: reason.to_owned() }),
        }
        self.cleared.retain(|c| c.folder.path != path);
    }
}

pub struct CleanupGate {
    o: GateOptions,
    memo: SavedMemo,
    state: Mutex<State>,
}

#[cfg(unix)]
fn free_bytes(dir: &Path) -> Option<u64> {
    let at = std::ffi::CString::new(std::os::unix::ffi::OsStrExt::as_bytes(dir.as_os_str())).ok()?;
    let mut out = std::mem::MaybeUninit::<libc::statvfs>::zeroed();
    // SAFETY: a valid C string and a buffer of the right type.
    if unsafe { libc::statvfs(at.as_ptr(), out.as_mut_ptr()) } != 0 {
        return None;
    }
    // SAFETY: statvfs answered 0, so it filled the buffer.
    let out = unsafe { out.assume_init() };
    #[allow(clippy::unnecessary_cast)]
    Some(out.f_bavail as u64 * out.f_frsize as u64)
}

#[cfg(not(unix))]
fn free_bytes(_: &Path) -> Option<u64> {
    None
}

fn quoted(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// The register of what went. One writer at a time: a line may have to come out again.
fn registered<T>(dir: &Path, act: impl FnOnce(&Path) -> std::io::Result<T>) -> std::io::Result<T> {
    static REGISTER: Mutex<()> = Mutex::new(());
    let _turn = REGISTER.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    std::fs::create_dir_all(dir)?;
    act(&dir.join("removals.jsonl"))
}

fn append(file: &Path, text: &str) -> std::io::Result<()> {
    std::fs::OpenOptions::new().create(true).append(true).open(file)?.write_all(text.as_bytes())
}

/// Takes the last `line` out. The file is replaced whole: a crash leaves one of the
/// two. With nothing else in it, it goes.
fn strike(file: &Path, line: &str) -> std::io::Result<()> {
    let mut text = std::fs::read(file)?;
    let Some(at) = text.windows(line.len()).rposition(|part| part == line.as_bytes()) else { return Ok(()) };
    text.drain(at..at + line.len());
    if text.is_empty() {
        return std::fs::remove_file(file);
    }
    let draft = file.with_extension(format!("jsonl.{}.tmp", std::process::id()));
    std::fs::write(&draft, text)?;
    std::fs::rename(&draft, file)
}

impl CleanupGate {
    pub fn new(o: GateOptions) -> Self {
        CleanupGate { o, memo: SavedMemo::default(), state: Mutex::default() }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn mode(&self) -> GcMode {
        (self.o.mode)()
    }

    pub fn list_only(&self) -> bool {
        self.mode() == GcMode::List
    }

    /// `saved`: kept folders are left whole too, not even slimmed.
    pub fn saved_only(&self) -> bool {
        self.mode() == GcMode::Saved
    }

    fn free(&self) -> Option<u64> {
        let home = topics_server_files::exec::home_dir();
        free_bytes(self.o.report_dir.as_deref().filter(|d| d.exists()).unwrap_or(&home))
    }

    /// Marks the start of a round (free disk).
    pub fn begin(&self) {
        let started = ((self.o.clock)(), self.free());
        self.state().started = Some(started);
    }

    fn own_ignored_reason(&self, path: &Path, repo: &Path) -> Option<String> {
        (self.o.own_ignored)(path, repo).reason()
    }

    fn not_saved(&self, f: &CleanupFolder, preview: bool) -> Option<String> {
        let read = || {
            if !preview {
                return (self.o.read_processes)();
            }
            let now = (self.o.clock)();
            if let Some((at, read)) = &self.state().recent {
                if now - at <= PREVIEW_PROCESSES_MS {
                    return read.clone();
                }
            }
            let read = (self.o.read_processes)();
            self.state().recent = Some((now, read.clone()));
            read
        };
        let sources = SavedSources { db: self.o.db.as_ref(), read_processes: &read, now_ms: (self.o.clock)(), memo: &self.memo };
        not_fully_saved(f, &sources, &|path, repo| self.own_ignored_reason(path, repo))
    }

    /// Why the register would take no line: asked before anything is stopped for a
    /// folder that could not go.
    fn register_closed(&self) -> Option<String> {
        let dir = self.o.report_dir.as_ref()?;
        let writable = |file: &Path| {
            let there = file.exists();
            append(file, "")?;
            if there { Ok(()) } else { std::fs::remove_file(file) }
        };
        registered(dir, writable).err().map(|error| format!("rapporto non scrivibile: {error}"))
    }

    /// `take` with the line that names the folder already on disk: a crash in
    /// between must not lose it. A folder that stays takes its line back, so the
    /// register only holds what went.
    fn traced(&self, f: &CleanupFolder, take: impl FnOnce() -> Option<String>) -> Option<String> {
        // No repository: a folder that is no checkout has no commit either.
        let out = (!f.repo.is_empty()).then(|| git(Path::new(&f.path), &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]));
        let head = out.filter(|out| out.ok()).map(|out| out.stdout.trim().to_owned());
        let at = (self.o.clock)();
        let written = self.o.report_dir.as_ref().map(|dir| {
            let mut line = serde_json::Map::new();
            if let Some(id) = &f.id {
                line.insert("id".into(), json!(id));
            }
            for (key, value) in [
                ("path", json!(f.path)),
                ("repo", json!(f.repo)),
                ("branch", json!(f.branch)),
                ("head", json!(head)),
                ("at", json!(js::iso_time(at))),
                ("road", json!(self.o.road.as_str())),
                ("mode", json!(self.mode().as_str())),
            ] {
                line.insert(key.into(), value);
            }
            (dir, format!("{}\n", js::stringify(&line.into())))
        });
        if let Some((dir, line)) = &written {
            if let Err(error) = registered(dir, |file| append(file, line)) {
                return Some(format!("rapporto non scrivibile: {error}"));
            }
        }
        if let Some(why) = take() {
            // Gone all the same, in part or to an unknown place: its line is what is left of it.
            let stayed = written.filter(|_| exists(&f.path));
            if let Some(Err(error)) = stayed.map(|(dir, line)| registered(dir, |file| strike(file, &line))) {
                eprintln!("[cleanup] {}: still there, but its line stays in the register: {error}", f.path);
            }
            return Some(why);
        }
        let mut state = self.state();
        state.cleared.retain(|c| c.folder.path != f.path);
        state.cleared.push(Cleared { folder: f.clone(), head, at });
        None
    }

    /// A folder a road keeps for a reason of its own, for the report.
    pub(super) fn keep(&self, path: &str, why: &str) {
        self.state().refuse(path, why);
    }

    /// Why this folder stays, or `None` when it may go. `preview` leaves no trace
    /// and may reuse a recent process list.
    pub fn unsaved(&self, f: &CleanupFolder, preview: bool) -> Option<String> {
        if self.state().started.is_none() {
            self.begin();
        }
        let mode = self.mode();
        let mut why = if mode == GcMode::List && !preview {
            // A preview is only asked for the `saved` rule, also while a round may not remove yet.
            Some("solo elenco".to_owned())
        } else if self.o.trash.is_none() {
            // Said here too: nothing is written or stopped for a folder that cannot go.
            Some(NO_TRASH.to_owned())
        } else if let Some(back) = (self.o.given_back)(Path::new(&f.path)) {
            // Before anything is stopped, run or renamed for a folder somebody wanted back.
            Some(back)
        } else {
            nested_checkout(f).or_else(|| (mode != GcMode::Remove || preview).then(|| self.not_saved(f, preview)).flatten())
        };
        if why.is_none() && !preview {
            why = refuses_to_move(Path::new(&f.path)).or_else(|| self.register_closed());
        }
        match &why {
            Some(why) => self.state().refuse(&f.path, why),
            None => self.state().refused.retain(|k| k.path != f.path),
        }
        why
    }

    /// The files, asked after everything else. In `remove` the older rule holds:
    /// tool leftovers and regenerable names may go.
    fn last_look(&self, f: &CleanupFolder) -> Result<Vec<String>, String> {
        let (path, repo) = (Path::new(&f.path), Path::new(&f.repo));
        let mode = self.mode();
        if mode == GcMode::List {
            return Err("solo elenco".into());
        }
        if read_lock_off_disk(path).is_none_or(|lock| lock.locked) {
            return Err("lucchetto sulla cartella".into());
        }
        if let Some(nested) = nested_checkout(f) {
            return Err(nested);
        }
        if mode == GcMode::Saved {
            return file_only_in_folder(path, repo).map_or_else(|| Ok(Vec::new()), Err);
        }
        if let Some(own) = self.own_ignored_reason(path, repo).or_else(|| hidden_file_reason(path)) {
            return Err(own);
        }
        // It also answers for a folder whose registration git has lost, which `status` alone never would.
        if worktree_has_uncommitted(path, f.branch.as_deref().map(|b| (repo, b))) != Some(false) {
            return Err("file non salvati".into());
        }
        let status = git(path, &["--no-optional-locks", "status", "--porcelain=v1", "--ignored"]);
        Ok(status.stdout.split('\n').filter_map(|l| l.strip_prefix("!! ")).take(50).map(str::to_owned).collect())
    }

    /// Takes the folder away after one last look at its files. `None` when it is
    /// gone, else why it stayed.
    pub fn remove(&self, f: &CleanupFolder) -> Option<String> {
        let refuse = |why: String| {
            self.state().refuse(&f.path, &why);
            Some(why)
        };
        let Some(trash) = &self.o.trash else { return refuse(NO_TRASH.to_owned()) };
        let bytes = directory_size_bytes(Path::new(&f.path));
        // Measuring takes seconds. The close of a card comes while people are still at
        // work, unlike the timed rounds: everything is asked again, processes included.
        if let Some(why) = (self.o.road == CleanupRoad::CardClose).then(|| self.not_saved(f, false)).flatten() {
            return refuse(why);
        }
        let ignored = match self.last_look(f) {
            Ok(ignored) => ignored,
            Err(why) => return refuse(why),
        };
        if let Some(why) = self.traced(f, || to_trash(trash, Path::new(&f.repo), &f.path)) {
            return refuse(why);
        }
        self.state().taken.insert(f.path.clone(), Taken { bytes, ignored });
        None
    }

    /// A folder that is no checkout: mode, Trash, registered copies and the
    /// register line, then `take` removes it. `None` when it is gone.
    pub fn remove_plain(&self, path: &Path, take: &dyn Fn() -> Option<String>) -> Option<String> {
        if self.state().started.is_none() {
            self.begin();
        }
        let name = path.to_string_lossy().into_owned();
        let mut bytes = 0;
        let why = if self.mode() == GcMode::List {
            Some("solo elenco".to_owned())
        } else if self.o.trash.is_none() {
            Some(NO_TRASH.to_owned())
        } else {
            nested_checkout_under(path).unwrap_or_else(|error| Some(format!("lettura fallita: {error}"))).or_else(|| {
                bytes = directory_size_bytes(path);
                self.traced(&CleanupFolder { path: name.clone(), repo: String::new(), branch: None, id: None, closed_card: None }, take)
            })
        };
        let mut state = self.state();
        match &why {
            Some(why) => state.refuse(&name, why),
            None => {
                state.refused.retain(|k| k.path != name);
                state.taken.insert(name, Taken { bytes, ignored: Vec::new() });
            }
        }
        why
    }

    fn archive_refs(&self, c: &Cleared) -> Vec<ArchiveRef> {
        if c.folder.repo.is_empty() {
            return Vec::new();
        }
        let out = git(Path::new(&c.folder.repo), &["for-each-ref", "--format=%(objectname) %(refname)", ARCHIVE_REF_PREFIX]);
        if !out.ok() {
            return Vec::new();
        }
        let name = Path::new(&c.folder.path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let mut short = String::new();
        for ch in name.chars() {
            if ch.is_ascii_alphanumeric() {
                short.push(ch);
            } else if !short.ends_with('-') {
                short.push('-');
            }
        }
        let ids: Vec<&str> = [c.folder.id.as_deref(), Some(short.as_str())].into_iter().flatten().filter(|id| !id.is_empty()).collect();
        out.stdout
            .split('\n')
            .filter_map(|line| line.split_once(' '))
            .filter(|(sha, reference)| {
                Some(*sha) == c.head.as_deref()
                    || ids.iter().any(|id| reference.starts_with(&format!("{ARCHIVE_REF_PREFIX}salvage/{id}/")) || *reference == format!("{ARCHIVE_REF_PREFIX}wt-{id}"))
            })
            .map(|(sha, reference)| ArchiveRef { sha: sha.to_owned(), reference: reference.to_owned() })
            .collect()
    }

    fn write(&self, report: &CleanupReport) -> std::io::Result<()> {
        let Some(dir) = &self.o.report_dir else { return Ok(()) };
        std::fs::create_dir_all(dir)?;
        let name = format!("cleanup-last-{}.json", self.o.road.as_str());
        let draft = dir.join(format!("{name}.{}.tmp", std::process::id()));
        std::fs::write(&draft, format!("{}\n", serde_json::to_string_pretty(report)?))?;
        std::fs::rename(&draft, dir.join(name))?;
        let mut line = serde_json::to_value(report)?;
        line["kept"] = json!({ "reasons": report.kept.reasons });
        let mut history = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("cleanup-history.jsonl"))?;
        history.write_all(format!("{}\n", js::stringify(&line)).as_bytes())
    }

    /// Closes the round: what this gate let go and is gone, plus the road's own
    /// reasons for the rest.
    pub fn report(&self, reasons: &[(String, usize)], folders: &[KeptFolder]) -> CleanupReport {
        let now = (self.o.clock)();
        let started = self.state().started.take();
        let (at, free_before) = started.unwrap_or_else(|| (now, self.free()));
        let mut gone = Vec::new();
        {
            let mut state = self.state();
            let (mut stay, cleared) = (Vec::new(), std::mem::take(&mut state.cleared));
            for c in cleared {
                if exists(&c.folder.path) {
                    if now - c.at <= CLEARED_TTL_MS {
                        stay.push(c);
                    }
                    continue;
                }
                let how = state.taken.remove(&c.folder.path);
                gone.push((c, how));
            }
            state.cleared = stay;
        }
        let removed: Vec<RemovedFolder> = gone
            .into_iter()
            .map(|(c, how)| {
                let to = if how.is_some() { "trash" } else { "unknown" };
                let how = how.unwrap_or(Taken { bytes: 0, ignored: Vec::new() });
                let back = match &c.folder.branch {
                    Some(branch) => quoted(branch),
                    None => format!("--detach {}", c.head.as_deref().unwrap_or("null")),
                };
                RemovedFolder {
                    bytes: how.bytes,
                    to: to.to_owned(),
                    ignored: how.ignored,
                    archive_refs: self.archive_refs(&c),
                    restore: match c.folder.repo.as_str() {
                        "" => "dal Cestino".to_owned(),
                        repo => format!("git -C {} worktree add {} {back}", quoted(repo), quoted(&c.folder.path)),
                    },
                    at: js::iso_time(c.at),
                    path: c.folder.path,
                    repo: c.folder.repo,
                    branch: c.folder.branch,
                    head: c.head,
                }
            })
            .collect();
        let mut kept: Vec<KeptFolder> = folders.to_vec();
        for refused in std::mem::take(&mut self.state().refused) {
            match kept.iter_mut().find(|k| k.path == refused.path) {
                Some(known) => known.reason = refused.reason,
                None => kept.push(refused),
            }
        }
        let report = CleanupReport {
            version: 1,
            road: self.o.road,
            mode: self.mode().as_str(),
            started_at: js::iso_time(at),
            finished_at: js::iso_time((self.o.clock)()),
            free_bytes_before: free_before,
            free_bytes_after: self.free(),
            held: (self.o.held)(),
            trash: if self.o.trash.is_some() { "used" } else { "absent" },
            in_trash_bytes: removed.iter().map(|r| r.bytes).sum(),
            removed,
            kept: Kept { reasons: Reasons(reasons.to_vec()), folders: kept },
        };
        if let Err(error) = self.write(&report) {
            eprintln!("[cleanup] report not written {error}");
        }
        report
    }
}
