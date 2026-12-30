//! Moving the primary to another computer, the data half (`primary-switch.ts`
//! and `primary-precopy.ts`). Nothing here swaps a DB under a running server:
//! the receiver stages, and the next boot restores before the DB is opened.

use std::collections::HashSet;
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use topics_server_core::js;
use topics_server_core::rusqlite::{Connection, OpenFlags};

use super::fence::Refusal;
use super::fsx::{self, remove_all, set_mode};
use super::markers::{read_retired, write_restore_status, write_retired, RetiredPhase, RetiredState, RETIRED_FILE};
use super::replica::{lsof_holders, refuse_if_held, replica_watching, run_replica_command, ReplicaCommands, REPLICA_START_ENV, REPLICA_STOP_ENV};
use super::switch_files::working_set_media_relative_paths;
use crate::ports::primary::{InstanceEntry, InstanceFiles};

pub const SWITCH_TABLES: [&str; 3] = ["tasks", "messages", "topics"];
pub const INCOMING_DIR: &str = "primary-incoming";
pub const OUTGOING_DIR: &str = "primary-outgoing";
pub const PRECOPY_DIR: &str = "primary-precopy";
pub const MANIFEST_FILE: &str = "manifest.json";
pub const PRIMARY_STATE_FILE: &str = "primary-state.json";
pub const MOVED_CODE: &str = "primary_moved";
/// `LIVE_DB_NAME` and `RETIRED_DB_NAME` of `data-dir.ts`.
pub const DB_NAME: &str = "topics.db";
pub use topics_server_shared::server::data_dir::RETIRED_DB_NAME;
pub const SPACE_MARGIN_BYTES: u64 = 256 * 1024 * 1024;

const SECRET_FILE_MODE: u32 = 0o600;
const SECRET_DIR_MODE: u32 = 0o700;
const ATTACHMENT_KINDS: [&str; 5] = ["media", "uploads", "context-files", "views", "kept-transcripts"];
const APPEND_ONLY_KINDS: [&str; 2] = ["transcripts", "kept-transcripts"];
const DB_SIDE_FILES: [&str; 3] = ["", "-wal", "-shm"];
/// One path segment of a transcript folder: never `.`, `..` or a hidden file.
const SEGMENT: &str = "[A-Za-z0-9_@+-][A-Za-z0-9._@+-]{0,200}";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct RowCounts {
    pub tasks: i64,
    pub messages: i64,
    pub topics: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BundleSource {
    pub name: String,
    pub source: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BundleTarget {
    /// `db`, `transcripts` or an instance kind.
    pub kind: String,
    /// Empty only for the database.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub path: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestFile {
    pub name: String,
    pub size: u64,
    pub sha256: String,
    #[serde(default)]
    pub mtime_ms: Option<f64>,
}

/// The folders the files of an instance live under.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchDirs {
    pub state_dir: PathBuf,
    pub secrets_dir: PathBuf,
    pub app_data_dir: PathBuf,
    pub data_dir: PathBuf,
}

/// What the receiver checks on its own disk before it agrees.
pub struct ReceiveChecks {
    pub secrets_dir: PathBuf,
    pub app_data_dir: PathBuf,
    pub db_path: PathBuf,
    pub projects_dir: PathBuf,
    pub replica: ReplicaCommands,
    pub holders_of: Box<dyn Fn(&Path) -> Vec<i64> + Send + Sync>,
    pub now: Box<dyn Fn() -> String + Send + Sync>,
}

impl ReceiveChecks {
    pub fn new(secrets_dir: PathBuf, app_data_dir: PathBuf, db_path: PathBuf, projects_dir: PathBuf, replica: ReplicaCommands) -> Self {
        Self { secrets_dir, app_data_dir, db_path, projects_dir, replica, holders_of: Box::new(lsof_holders), now: Box::new(fsx::now_iso) }
    }
}

pub struct CommitLocal<'a> {
    pub hostname: &'a str,
    pub epoch: i64,
    /// Free bytes on the volume of a folder; `None` when the system does not say.
    pub free_bytes: &'a dyn Fn(&Path) -> Option<u64>,
    pub receive: Option<&'a ReceiveChecks>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum CommitVerdict {
    Committed(RowCounts),
    Refused { code: &'static str, error: String },
}

pub struct PendingChange {
    pub state_dir: PathBuf,
    pub secrets_dir: PathBuf,
    pub db_path: PathBuf,
    pub app_data_dir: PathBuf,
    pub projects_dir: PathBuf,
    pub replica: ReplicaCommands,
    pub holders_of: Box<dyn Fn(&Path) -> Vec<i64> + Send + Sync>,
    pub now: Box<dyn Fn() -> String + Send + Sync>,
    pub log: Box<dyn Fn(&str) + Send + Sync>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Applied {
    Restored,
    SetAside,
}

fn said(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn refused(code: &'static str, error: impl Into<String>) -> CommitVerdict {
    CommitVerdict::Refused { code, error: error.into() }
}

fn ensure_private_dir(dir: &Path) -> io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, SECRET_DIR_MODE);
    builder.create(dir)?;
    set_mode(dir, SECRET_DIR_MODE)
}

/// An owner-only copy; `root` itself is never touched (it can be a checkout).
fn copy_private(from: &Path, to: &Path, root: &Path, tighten_folders: bool) -> io::Result<()> {
    let parent = to.parent().unwrap_or(root);
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, SECRET_DIR_MODE);
    builder.create(parent)?;
    if tighten_folders {
        let mut dir = parent;
        while dir != root && dir.starts_with(root) {
            set_mode(dir, SECRET_DIR_MODE)?;
            let Some(up) = dir.parent() else { break };
            dir = up;
        }
    }
    std::fs::copy(from, to)?;
    set_mode(to, SECRET_FILE_MODE)
}

pub fn precopy_path(state_dir: &Path, name: &str) -> PathBuf {
    let mut out = state_dir.join(PRECOPY_DIR);
    out.extend(name.split('/'));
    out
}

pub fn staged_path(state_dir: &Path, name: &str) -> PathBuf {
    let mut out = state_dir.join(INCOMING_DIR);
    out.extend(name.split('/'));
    out
}

fn is_regular_file_of_size(path: &Path, size: u64) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && m.len() == size)
}

/// A hard link when the volume allows it, else a copy.
fn link_or_copy(from: &Path, to: &Path) -> io::Result<()> {
    std::fs::hard_link(from, to).or_else(|_| std::fs::copy(from, to).map(drop))
}

pub fn sha256_file(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hash = Sha256::new();
    let mut chunk = vec![0u8; 1 << 16];
    loop {
        let read = file.read(&mut chunk)?;
        if read == 0 {
            return Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect());
        }
        hash.update(&chunk[..read]);
    }
}

pub fn count_rows(db: &Connection) -> Result<RowCounts, String> {
    let count = |table: &str| db.query_row(&format!("SELECT COUNT(*) AS n FROM {table}"), [], |r| r.get::<_, i64>(0)).map_err(said);
    Ok(RowCounts { tasks: count("tasks")?, messages: count("messages")?, topics: count("topics")? })
}

/// Opens a DB file read-only, errors unless `integrity_check` says ok.
pub fn verify_database_file(path: &Path) -> Result<RowCounts, String> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(said)?;
    let rows: Vec<String> =
        db.prepare("PRAGMA integrity_check").map_err(said)?.query_map([], |r| r.get(0)).and_then(Iterator::collect).map_err(said)?;
    if rows.len() != 1 || rows[0] != "ok" {
        let first = rows.iter().take(3).cloned().collect::<Vec<_>>().join("; ");
        return Err(format!("integrity_check failed on {}: {first}", path.display()));
    }
    count_rows(&db)
}

/// A consistent single-file copy of a live DB, verified and owner-only. The
/// folder is owner-only before the file exists (no process-wide umask here).
pub fn snapshot_database(db: &Connection, dest: &Path) -> Result<RowCounts, String> {
    if let Some(dir) = dest.parent() {
        ensure_private_dir(dir).map_err(said)?;
    }
    remove_all(dest).map_err(said)?;
    db.execute("VACUUM INTO ?1", [dest.to_string_lossy()]).map_err(said)?;
    set_mode(dest, SECRET_FILE_MODE).map_err(said)?;
    verify_database_file(dest)
}

/// Every regular file under `root`, in name order; links never followed.
fn walk_files(root: &Path) -> io::Result<Vec<PathBuf>> {
    let Ok(meta) = std::fs::metadata(root) else { return Ok(Vec::new()) };
    if meta.is_file() {
        return Ok(vec![root.to_path_buf()]);
    }
    let mut entries = std::fs::read_dir(root)?.collect::<io::Result<Vec<_>>>()?;
    entries.sort_by_key(std::fs::DirEntry::file_name);
    let mut out = Vec::new();
    for entry in entries {
        let kind = entry.file_type()?;
        if kind.is_dir() {
            out.extend(walk_files(&entry.path())?);
        } else if kind.is_file() {
            out.push(entry.path());
        }
    }
    Ok(out)
}

fn bundle_path(source: &Path, base: &Path) -> String {
    source.strip_prefix(base).unwrap_or(source).components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/")
}

/// `join`, where an empty part adds nothing.
fn under(base: &Path, part: &str) -> PathBuf {
    if part.is_empty() {
        base.to_path_buf()
    } else {
        base.join(part)
    }
}

fn root_dir(dirs: &SwitchDirs, root: &str) -> Option<PathBuf> {
    let dir = match root {
        "state" => &dirs.state_dir,
        "secrets" => &dirs.secrets_dir,
        "app-data" => &dirs.app_data_dir,
        "data" => &dirs.data_dir,
        _ => return None,
    };
    Some(dir.clone())
}

/// `instanceBaseDir`.
fn base_dir(dirs: &SwitchDirs, root: &str, base: &str) -> Option<PathBuf> {
    root_dir(dirs, root).map(|r| under(&r, base))
}

fn entry_roots(entry: &InstanceEntry) -> impl Iterator<Item = &str> {
    std::iter::once(entry.root.as_str()).chain(entry.fallback_root.as_deref())
}

/// A DB file and its side files renamed to `<name>.prima-<epoch>`; what moved.
fn set_database_aside(db_path: &Path, epoch: i64) -> io::Result<Vec<PathBuf>> {
    let mut moved = Vec::new();
    for suffix in DB_SIDE_FILES {
        let path = with_suffix(db_path, suffix);
        if set_aside_if_present(&path, epoch)? {
            moved.push(path);
        }
    }
    Ok(moved)
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut out = path.as_os_str().to_os_string();
    out.push(suffix);
    PathBuf::from(out)
}

fn aside_of(path: &Path, epoch: i64) -> PathBuf {
    with_suffix(path, &format!(".prima-{epoch}"))
}

/// Renames a path aside once: a second run never overwrites the first copy.
fn set_aside_if_present(path: &Path, epoch: i64) -> io::Result<bool> {
    let aside = aside_of(path, epoch);
    if !path.exists() || aside.exists() {
        return Ok(false);
    }
    std::fs::rename(path, aside)?;
    Ok(true)
}

#[derive(PartialEq)]
enum Overlap {
    Same,
    IncomingIsPrefix,
    ExistingIsPrefix,
    Diverged,
}

/// Compares two files from the start in chunks.
fn compare_files(incoming: &Path, existing: &Path) -> io::Result<Overlap> {
    let size_in = std::fs::metadata(incoming)?.len();
    let size_ex = std::fs::metadata(existing)?.len();
    let mut left = size_in.min(size_ex);
    let (mut a, mut b) = (vec![0u8; 1 << 20], vec![0u8; 1 << 20]);
    let (mut file_in, mut file_ex) = (File::open(incoming)?, File::open(existing)?);
    while left > 0 {
        let length = left.min(a.len() as u64) as usize;
        file_in.read_exact(&mut a[..length])?;
        file_ex.read_exact(&mut b[..length])?;
        if a[..length] != b[..length] {
            return Ok(Overlap::Diverged);
        }
        left -= length as u64;
    }
    Ok(match size_in.cmp(&size_ex) {
        std::cmp::Ordering::Equal => Overlap::Same,
        std::cmp::Ordering::Less => Overlap::IncomingIsPrefix,
        std::cmp::Ordering::Greater => Overlap::ExistingIsPrefix,
    })
}

/// True when `to` would write outside `root` through a symbolic link.
fn escapes_root(to: &Path, root: &Path) -> bool {
    let link = to.exists() && std::fs::symlink_metadata(to).is_ok_and(|m| m.file_type().is_symlink());
    if link {
        return true;
    }
    let mut nearest = to.parent().unwrap_or(to);
    while !nearest.exists() {
        let Some(up) = nearest.parent() else { break };
        nearest = up;
    }
    if !root.exists() {
        return false;
    }
    match (nearest.canonicalize(), root.canonicalize()) {
        (Ok(nearest), Ok(root)) => !nearest.starts_with(root),
        _ => true,
    }
}

fn mtime_ms(path: &Path) -> io::Result<f64> {
    let modified = std::fs::metadata(path)?.modified()?;
    Ok(modified.duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64() * 1000.0))
}

/// Puts one shipped file where it belongs without losing what is there.
fn place_shipped(from: &Path, to: &Path, root: &Path, kind: &str, epoch: i64, shipped_mtime_ms: f64, tighten: bool) -> io::Result<()> {
    if !to.exists() {
        return copy_private(from, to, root, tighten);
    }
    let overlap = compare_files(from, to)?;
    if overlap == Overlap::Same {
        return Ok(());
    }
    // A CLI transcript only grows: the longer copy wins; two that diverged go to the more recent.
    if APPEND_ONLY_KINDS.contains(&kind) {
        if overlap == Overlap::IncomingIsPrefix {
            return Ok(());
        }
        if overlap == Overlap::Diverged && mtime_ms(to)? >= shipped_mtime_ms {
            let aside = aside_of(to, epoch);
            if !aside.exists() {
                copy_private(from, &aside, root, tighten)?;
            }
            return Ok(());
        }
    }
    set_aside_if_present(to, epoch)?;
    copy_private(from, to, root, tighten)
}

/// Writes and removes a probe file: the error when this server cannot write there.
fn unwritable(dir: &Path) -> Option<String> {
    let probe = dir.join(format!(".topics-write-probe-{}", std::process::id()));
    std::fs::create_dir_all(dir).and_then(|()| std::fs::write(&probe, "")).and_then(|()| remove_all(&probe)).err().map(|e| e.to_string())
}

/// Free bytes for an unprivileged writer on the volume holding `dir`.
#[cfg(unix)]
pub fn free_bytes_of(dir: &Path) -> Option<u64> {
    let path = std::ffi::CString::new(std::os::unix::ffi::OsStrExt::as_bytes(dir.as_os_str())).ok()?;
    // SAFETY: a zeroed statvfs is a valid out value and `path` is NUL terminated.
    let mut stats: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(path.as_ptr(), &mut stats) } != 0 {
        return None;
    }
    // The field widths differ between systems.
    #[allow(clippy::unnecessary_cast)]
    Some((stats.f_bavail as u64).saturating_mul(stats.f_frsize as u64))
}

#[cfg(windows)]
pub fn free_bytes_of(dir: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = dir.as_os_str().encode_wide().chain([0]).collect();
    let mut free = 0u64;
    // SAFETY: `wide` is NUL terminated and `free` a valid out pointer.
    let ok =
        unsafe { windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(wide.as_ptr(), &mut free, std::ptr::null_mut(), std::ptr::null_mut()) };
    (ok != 0).then_some(free)
}

/// `restoreSpaceNeeded`: the DB is renamed into place, everything else is copied.
pub fn restore_space_needed(files: &[ManifestFile]) -> u64 {
    files.iter().filter(|f| f.name != DB_NAME).fold(SPACE_MARGIN_BYTES, |sum, f| sum.saturating_add(f.size))
}

/// The files of a manifest; an entry that is not one keeps its name (or
/// `undefined`, as Bun's message reads) so that it is refused by name.
fn manifest_files(manifest: &Value) -> Vec<ManifestFile> {
    manifest["files"]
        .as_array()
        .map(|files| {
            files
                .iter()
                .map(|f| ManifestFile {
                    name: f["name"].as_str().unwrap_or("undefined").to_string(),
                    size: f["size"].as_u64().unwrap_or(u64::MAX),
                    sha256: f["sha256"].as_str().unwrap_or_default().to_string(),
                    mtime_ms: f["mtimeMs"].as_f64(),
                })
                .collect()
        })
        .unwrap_or_default()
}

fn text_of<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("undefined")
}

pub struct Switch {
    instance: Arc<dyn InstanceFiles>,
    entries: Vec<InstanceEntry>,
    shapes: Vec<(String, Regex)>,
}

impl Switch {
    pub fn new(instance: Arc<dyn InstanceFiles>) -> Result<Self, String> {
        let entries = instance.entries();
        let id = instance.id_segment();
        // The CLOSED list of what a receiver writes.
        let mut shapes = Vec::new();
        for e in &entries {
            for accept in &e.accept {
                shapes.push((e.kind.clone(), Regex::new(&format!("^{}/({accept})$", e.prefix)).map_err(said)?));
            }
        }
        for tail in [format!("{SEGMENT}/{id}\\.jsonl"), format!("{SEGMENT}/{id}(?:/{SEGMENT})+")] {
            shapes.push(("transcripts".into(), Regex::new(&format!("^transcripts/({tail})$")).map_err(said)?));
        }
        Ok(Self { instance, entries, shapes })
    }

    pub fn bundle_target(&self, name: &str) -> Option<BundleTarget> {
        if name == DB_NAME {
            return Some(BundleTarget { kind: "db".into(), path: Vec::new() });
        }
        self.shapes.iter().find_map(|(kind, shape)| {
            let found = shape.captures(name)?.get(1)?.as_str();
            Some(BundleTarget { kind: kind.clone(), path: found.split('/').map(str::to_string).collect() })
        })
    }

    pub fn is_safe_bundle_name(&self, name: &str) -> bool {
        self.bundle_target(name).is_some()
    }

    fn accepted(&self, mut files: Vec<BundleSource>) -> Vec<BundleSource> {
        files.retain(|f| self.is_safe_bundle_name(&f.name));
        files
    }

    /// The instance files that are not attachments.
    pub fn collect_state_files(&self, dirs: &SwitchDirs) -> Result<Vec<BundleSource>, String> {
        let mut out = Vec::new();
        for entry in self.entries.iter().filter(|e| !ATTACHMENT_KINDS.contains(&e.kind.as_str())) {
            // A file lives in one place: the first root that has it wins.
            let base = entry_roots(entry).filter_map(|r| base_dir(dirs, r, &entry.base)).find(|b| under(b, &entry.path).exists());
            let Some(base) = base else { continue };
            for source in walk_files(&under(&base, &entry.path)).map_err(said)? {
                out.push(BundleSource { name: format!("{}/{}", entry.prefix, bundle_path(&source, &base)), source });
            }
        }
        Ok(self.accepted(out))
    }

    /// The CLI transcripts of every session bound to a topic.
    pub fn collect_transcripts(&self, db: &Connection, projects_dir: &Path) -> Result<Vec<BundleSource>, String> {
        let sql = "SELECT DISTINCT s.claude_session_id AS csid FROM claude_code_sessions s \
                   JOIN topics t ON t.session_key = s.session_key WHERE s.claude_session_id IS NOT NULL";
        let ids: Vec<String> = db.prepare(sql).map_err(said)?.query_map([], |r| r.get(0)).and_then(Iterator::collect).map_err(said)?;
        let mut out = Vec::new();
        for id in ids {
            let Some(file) = self.instance.find_cli_transcript(&id, projects_dir) else { continue };
            let session_dir = file.parent().unwrap_or(projects_dir).join(&id);
            let mut sources = vec![file];
            sources.extend(walk_files(&session_dir).map_err(said)?);
            for source in sources {
                out.push(BundleSource { name: format!("transcripts/{}", bundle_path(&source, projects_dir)), source });
            }
        }
        Ok(self.accepted(out))
    }

    /// Media (narrowed to its working set when a DB is given), uploads, context
    /// files, views and the kept transcripts not already shipped.
    pub fn collect_attachment_files(
        &self,
        dirs: &SwitchDirs,
        shipped: &[BundleSource],
        db: Option<&Connection>,
        home: &str,
    ) -> Result<Vec<BundleSource>, String> {
        let shipped_ids: HashSet<&str> =
            shipped.iter().filter(|f| f.name.starts_with("transcripts/")).filter_map(|f| f.name.rsplit('/').next()).collect();
        let decode = |blob: &[u8]| self.instance.decode_column(blob);
        let mut out = Vec::new();
        for kind in ATTACHMENT_KINDS {
            let Some(entry) = self.entries.iter().find(|e| e.kind == kind) else { continue };
            let Some(base) = base_dir(dirs, &entry.root, &entry.base) else { continue };
            let root = under(&base, &entry.path);
            let working: Option<HashSet<String>> = match db {
                Some(db) if kind == "media" => {
                    Some(working_set_media_relative_paths(db, &root, home, std::time::SystemTime::now(), &decode)?.into_iter().collect())
                }
                _ => None,
            };
            for source in walk_files(&root).map_err(said)? {
                let relative = bundle_path(&source, &root);
                if entry.prefix == "claude-transcripts" && shipped_ids.contains(relative.as_str()) {
                    continue;
                }
                if working.as_ref().is_some_and(|w| !w.contains(&relative)) {
                    continue;
                }
                out.push(BundleSource { name: format!("{}/{relative}", entry.prefix), source });
            }
        }
        Ok(self.accepted(out))
    }

    /// The folder each kind of bundle file is restored into.
    fn restore_root(&self, dirs: &SwitchDirs, projects_dir: &Path, kind: &str) -> Option<PathBuf> {
        if kind == "transcripts" {
            return Some(projects_dir.to_path_buf());
        }
        // The last entry of a kind wins, as `Object.fromEntries` does.
        let entry = self.entries.iter().rev().find(|e| e.kind == kind)?;
        base_dir(dirs, &entry.root, &entry.base)
    }

    /// A file this computer already holds with the declared size and hash.
    fn adoptable_source(&self, state_dir: &Path, f: &ManifestFile, receive: Option<&ReceiveChecks>) -> io::Result<Option<PathBuf>> {
        let Some(target) = self.bundle_target(&f.name) else { return Ok(None) };
        let mut candidates = vec![precopy_path(state_dir, &f.name)];
        if let Some(receive) = receive {
            if ATTACHMENT_KINDS.contains(&target.kind.as_str()) || target.kind == "transcripts" {
                let dirs = receive_dirs(state_dir, receive);
                if let Some(root) = self.restore_root(&dirs, &receive.projects_dir, &target.kind) {
                    let mut live = root.clone();
                    live.extend(&target.path);
                    if !escapes_root(&live, &root) {
                        candidates.push(live);
                    }
                }
            }
        }
        for path in candidates {
            if is_regular_file_of_size(&path, f.size) && sha256_file(&path)? == f.sha256 {
                return Ok(Some(path));
            }
        }
        Ok(None)
    }

    pub fn names_already_copied(&self, state_dir: &Path, files: &[ManifestFile], receive: Option<&ReceiveChecks>) -> Result<Vec<String>, String> {
        let mut out = Vec::new();
        for f in files {
            if self.adoptable_source(state_dir, f, receive).map_err(said)?.is_some() {
                out.push(f.name.clone());
            }
        }
        Ok(out)
    }

    /// `discardIncoming`.
    pub fn discard_incoming(state_dir: &Path) -> io::Result<()> {
        remove_all(&state_dir.join(INCOMING_DIR))
    }

    /// Appends one chunk of a staged file; the offset must equal what is there.
    pub fn write_incoming_chunk(&self, state_dir: &Path, name: &str, offset: u64, bytes: &[u8]) -> Result<u64, String> {
        if !self.is_safe_bundle_name(name) {
            return Err(format!("refused bundle name: {name}"));
        }
        // The DB is always the first file of a switch.
        if name == DB_NAME && offset == 0 {
            Self::discard_incoming(state_dir).map_err(said)?;
        }
        let path = staged_path(state_dir, name);
        ensure_private_dir(&state_dir.join(INCOMING_DIR)).map_err(said)?;
        ensure_private_dir(path.parent().unwrap_or(state_dir)).map_err(said)?;
        if offset == 0 {
            remove_all(&path).map_err(said)?;
        }
        let have = std::fs::metadata(&path).map_or(0, |m| m.len());
        if offset != have {
            return Err(format!("chunk at {offset} for {name}, but {have} bytes are staged"));
        }
        let mut options = std::fs::OpenOptions::new();
        options.append(true).create(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, SECRET_FILE_MODE);
        options.open(&path).and_then(|mut file| file.write_all(bytes)).map_err(said)?;
        Ok(have + bytes.len() as u64)
    }

    fn receiver_refusal(
        &self,
        state_dir: &Path,
        manifest: &Value,
        files: &[ManifestFile],
        r: &ReceiveChecks,
        free_bytes: &dyn Fn(&Path) -> Option<u64>,
    ) -> Option<CommitVerdict> {
        let hash = manifest["confirmSha256"].as_str().unwrap_or("");
        if hash.len() != 64 || !hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return Some(refused("invalid_manifest", "the manifest carries no confirmation hash"));
        }
        if let Some(watched) = replica_watching(&r.db_path, &r.holders_of) {
            if r.replica.stop.is_none() || r.replica.start.is_none() {
                return Some(refused(
                    "replica_unmanaged",
                    format!(
                    "{watched}, and {REPLICA_STOP_ENV} and {REPLICA_START_ENV} are not both set: replacing the DB under it would corrupt the replica"
                ),
                ));
            }
        }
        let dirs = receive_dirs(state_dir, r);
        let mut by_dir: Vec<(PathBuf, u64)> = vec![(dirs.data_dir.clone(), 0)];
        let mut add = |dir: PathBuf, bytes: u64| match by_dir.iter_mut().find(|(d, _)| *d == dir) {
            Some(found) => found.1 = found.1.saturating_add(bytes),
            None => by_dir.push((dir, bytes)),
        };
        add(r.app_data_dir.clone(), 0);
        for f in files {
            let Some(target) = self.bundle_target(&f.name).filter(|t| t.kind != "db") else { continue };
            if let Some(dir) = self.restore_root(&dirs, &r.projects_dir, &target.kind) {
                add(dir, f.size);
            }
        }
        for (dir, bytes) in by_dir {
            if let Some(why) = unwritable(&dir) {
                return Some(refused("not_writable", format!("the restore writes into {}, which this server cannot write: {why}", dir.display())));
            }
            if let Some(free) = free_bytes(&dir).filter(|free| *free < bytes.saturating_add(SPACE_MARGIN_BYTES)) {
                return Some(refused("no_space", format!("the restore writes {bytes} bytes into {}, whose volume has {free} free", dir.display())));
            }
        }
        None
    }

    /// The receiver's commit; only when everything matches is the manifest written.
    /// `Err` is what Bun throws (a disk error, a manifest without counts).
    pub fn commit_incoming(&self, state_dir: &Path, manifest: &Value, local: &CommitLocal) -> Result<CommitVerdict, String> {
        if manifest["version"].as_f64() != Some(1.0) || !manifest["files"].is_array() {
            return Ok(refused("invalid_manifest", "unreadable manifest"));
        }
        let hostname = text_of(manifest, "toHostname");
        if manifest["toHostname"].as_str() != Some(local.hostname) {
            return Ok(refused("wrong_machine", format!("the manifest is for {hostname}, this is {}", local.hostname)));
        }
        let Some(epoch) = fsx::integer(&manifest["epoch"]).filter(|e| *e > local.epoch) else {
            let shown = match &manifest["epoch"] {
                Value::String(s) => s.clone(),
                Value::Null if manifest.get("epoch").is_none() => "undefined".into(),
                other => js::stringify(other),
            };
            return Ok(refused("stale_epoch", format!("epoch {shown} is not above this server's {}", local.epoch)));
        };
        let files = manifest_files(manifest);
        if !files.iter().any(|f| f.name == DB_NAME) {
            return Ok(refused("invalid_manifest", "the manifest carries no DB"));
        }
        if let Some(f) = files.iter().find(|f| !self.is_safe_bundle_name(&f.name)) {
            return Ok(refused("invalid_manifest", format!("refused bundle name: {}", f.name)));
        }
        // Before the commit, so a refusal changes nothing.
        let needed = restore_space_needed(&files);
        if let Some(free) = (local.free_bytes)(state_dir).filter(|free| *free < needed) {
            return Ok(refused("no_space", format!("the restore needs {needed} free bytes, this computer has {free}")));
        }
        if let Some(receive) = local.receive {
            if let Some(refusal) = self.receiver_refusal(state_dir, manifest, &files, receive, local.free_bytes) {
                return Ok(refusal);
            }
        }
        for f in &files {
            let path = staged_path(state_dir, &f.name);
            // A file the sender did not ship is taken from the pre-copy.
            if !path.exists() {
                if let Some(source) = self.adoptable_source(state_dir, f, local.receive).map_err(said)? {
                    ensure_private_dir(&state_dir.join(INCOMING_DIR)).map_err(said)?;
                    ensure_private_dir(path.parent().unwrap_or(state_dir)).map_err(said)?;
                    remove_all(&path).map_err(said)?;
                    link_or_copy(&source, &path).map_err(said)?;
                }
            }
            if !std::fs::metadata(&path).is_ok_and(|m| m.len() == f.size) {
                return Ok(refused("incomplete", format!("{} is missing or short", f.name)));
            }
            if sha256_file(&path).map_err(said)? != f.sha256 {
                return Ok(refused("hash_mismatch", format!("{} does not match its hash", f.name)));
            }
        }
        let counts = match verify_database_file(&staged_path(state_dir, DB_NAME)) {
            Ok(counts) => counts,
            Err(error) => return Ok(refused("integrity", error)),
        };
        let declared = manifest["counts"].as_object().ok_or("the manifest declares no counts")?;
        let same = [("tasks", counts.tasks), ("messages", counts.messages), ("topics", counts.topics)]
            .iter()
            .all(|(t, n)| declared.get(*t).and_then(Value::as_f64) == Some(*n as f64));
        if !same {
            let ours = serde_json::to_value(counts).map_err(said)?;
            return Ok(refused(
                "count_mismatch",
                format!("counts {} differ from the declared {}", js::stringify(&ours), js::stringify(&manifest["counts"])),
            ));
        }
        fsx::write_atomic(&state_dir.join(INCOMING_DIR).join(MANIFEST_FILE), js::stringify(manifest).as_bytes()).map_err(said)?;
        if let Some(receive) = local.receive {
            let status = status_of(&[("epoch", json!(epoch)), ("confirmSha256", manifest["confirmSha256"].clone()), ("state", json!("committed"))]);
            write_restore_status(&receive.app_data_dir, status, &(receive.now)()).map_err(said)?;
        }
        Ok(CommitVerdict::Committed(counts))
    }

    /// The restore of one committed bundle: the replica stops first, the files
    /// go before the DB, the DB before the role file. The warning, if any.
    fn restore_bundle(&self, inputs: &PendingChange, manifest: &Value) -> Result<Option<String>, String> {
        let incoming = inputs.state_dir.join(INCOMING_DIR);
        let epoch = fsx::integer(&manifest["epoch"]).ok_or("the manifest carries no epoch")?;
        let files = manifest_files(manifest);
        if let Some(f) = files.iter().find(|f| !self.is_safe_bundle_name(&f.name)) {
            return Err(format!("refused bundle name in the manifest: {}", f.name));
        }
        let db_dir = inputs.db_path.parent().ok_or("the DB path has no folder")?.to_path_buf();
        std::fs::create_dir_all(&db_dir).map_err(said)?;
        let staged_db = staged_path(&inputs.state_dir, DB_NAME);
        let swapping = staged_db.exists();
        let (stop, start) = (inputs.replica.stop.as_deref(), inputs.replica.start.as_deref());
        let log = inputs.log.as_ref();
        let line = |text: &str| log(text);
        let holders = |path: &Path| (inputs.holders_of)(path);
        if swapping {
            if let Some(watched) = replica_watching(&inputs.db_path, &holders) {
                if stop.is_none() || start.is_none() {
                    return Err(format!("{watched} and the replica commands are not both set: the DB is not replaced under it"));
                }
            }
            if let Some(failed) = stop.and_then(|stop| run_replica_command("stop", stop, &line)) {
                return Err(format!("the replica did not stop ({failed}): the DB is not replaced under it"));
            }
        }
        let dirs = SwitchDirs {
            state_dir: inputs.state_dir.clone(),
            secrets_dir: inputs.secrets_dir.clone(),
            app_data_dir: inputs.app_data_dir.clone(),
            data_dir: db_dir.clone(),
        };
        let aside = aside_of(&inputs.db_path, epoch);
        let (mut transcripts, mut attachments) = (0, 0);
        let moved = (|| -> Result<(), String> {
            if swapping && stop.is_some() {
                refuse_if_held(&inputs.db_path, &holders, "after the replica stop command")?;
            }
            for f in &files {
                let Some(target) = self.bundle_target(&f.name).filter(|t| t.kind != "db") else { continue };
                let root = self.restore_root(&dirs, &inputs.projects_dir, &target.kind).ok_or("no folder for a bundle file")?;
                let from = staged_path(&inputs.state_dir, &f.name);
                let mut to = root.clone();
                to.extend(&target.path);
                if target.kind == "transcripts" {
                    transcripts += 1;
                }
                if ATTACHMENT_KINDS.contains(&target.kind.as_str()) {
                    if escapes_root(&to, &root) {
                        line(&format!("[primary] {} not restored: it would be written through a symbolic link", f.name));
                        continue;
                    }
                    attachments += 1;
                }
                if target.kind == "secrets" {
                    ensure_private_dir(&inputs.secrets_dir).map_err(said)?;
                }
                let shipped = match f.mtime_ms {
                    Some(ms) => ms,
                    None => mtime_ms(&from).map_err(said)?,
                };
                place_shipped(&from, &to, &root, &target.kind, epoch, shipped, target.kind == "state").map_err(said)?;
            }
            if swapping {
                if stop.is_some() {
                    refuse_if_held(&inputs.db_path, &holders, "right before the DB is replaced")?;
                }
                let moved = set_database_aside(&inputs.db_path, epoch).map_err(said)?;
                // Whoever opened the old file before the rename shows up on the copy set aside.
                if stop.is_some() {
                    let held = moved.iter().try_for_each(|p| refuse_if_held(&aside_of(p, epoch), &holders, "once the DB was set aside"));
                    if let Err(error) = held {
                        for path in &moved {
                            std::fs::rename(aside_of(path, epoch), path).map_err(said)?;
                        }
                        return Err(error);
                    }
                }
                set_database_aside(&db_dir.join(RETIRED_DB_NAME), epoch).map_err(said)?;
                std::fs::rename(&staged_db, &inputs.db_path).map_err(said)?;
            }
            Ok(())
        })();
        // The start runs whatever happened after the stop.
        let warning = start
            .filter(|_| swapping)
            .and_then(|start| run_replica_command("start", start, &line))
            .map(|failed| format!("the replica of the DB did not start again ({failed}): this primary runs without it until it is started by hand"));
        moved?;
        set_mode(&inputs.db_path, SECRET_FILE_MODE).map_err(said)?;
        let mut state = Map::new();
        if let Some(to) = manifest.get("toMachineId") {
            state.insert("primaryMachineId".into(), to.clone());
        }
        state.insert("epoch".into(), json!(epoch));
        state.insert("since".into(), json!((inputs.now)()));
        fsx::write_atomic(&inputs.app_data_dir.join(PRIMARY_STATE_FILE), js::stringify(&Value::Object(state)).as_bytes()).map_err(said)?;
        remove_all(&inputs.app_data_dir.join(RETIRED_FILE)).map_err(said)?;
        remove_all(&incoming).map_err(said)?;
        line(&format!(
            "[primary] restored the primary from {} at epoch {epoch}: {}, {transcripts} transcript files, {attachments} attachment and view files; the previous DB is {}",
            text_of(manifest, "fromMachineId"),
            js::stringify(&manifest["counts"]),
            aside.display()
        ));
        if let Some(warning) = &warning {
            line(&format!("[primary] {warning}"));
        }
        Ok(warning)
    }

    /// Runs at boot, BEFORE the DB is opened.
    pub fn apply_pending_primary_change(&self, inputs: &PendingChange) -> Result<Option<Applied>, String> {
        let incoming = inputs.state_dir.join(INCOMING_DIR);
        let manifest_path = incoming.join(MANIFEST_FILE);
        if manifest_path.exists() {
            let manifest: Value = serde_json::from_slice(&std::fs::read(&manifest_path).map_err(said)?).map_err(said)?;
            let status = manifest["confirmSha256"].as_str().filter(|h| !h.is_empty()).map(|hash| (manifest["epoch"].clone(), hash.to_string()));
            let write = |state: &str, extra: Option<(&str, &str)>| -> Result<(), String> {
                let Some((epoch, hash)) = &status else { return Ok(()) };
                let mut fields = status_of(&[("epoch", epoch.clone()), ("confirmSha256", json!(hash)), ("state", json!(state))]);
                if let Some((key, value)) = extra {
                    fields.insert(key.into(), json!(value));
                }
                write_restore_status(&inputs.app_data_dir, fields, &(inputs.now)()).map_err(said)
            };
            return match self.restore_bundle(inputs, &manifest) {
                Ok(warning) => {
                    write("restored", warning.as_deref().map(|w| ("warning", w)))?;
                    Ok(Some(Applied::Restored))
                }
                Err(error) => {
                    write("failed", Some(("error", &error)))?;
                    Err(error)
                }
            };
        }
        // Staged files no manifest completed, and a copy a switch left behind.
        if incoming.exists() {
            Self::discard_incoming(&inputs.state_dir).map_err(said)?;
        }
        remove_all(&inputs.state_dir.join(OUTGOING_DIR)).map_err(said)?;
        let Some(retired) = read_retired(&inputs.app_data_dir).filter(|r| r.phase == RetiredPhase::PendingSetAside) else { return Ok(None) };
        set_database_aside(&inputs.db_path, retired.epoch).map_err(said)?;
        let dirs = SwitchDirs {
            state_dir: inputs.state_dir.clone(),
            secrets_dir: inputs.secrets_dir.clone(),
            app_data_dir: inputs.app_data_dir.clone(),
            data_dir: inputs.db_path.parent().unwrap_or(&inputs.state_dir).to_path_buf(),
        };
        for entry in self.entries.iter().filter(|e| !ATTACHMENT_KINDS.contains(&e.kind.as_str())) {
            for base in entry_roots(entry).filter_map(|r| base_dir(&dirs, r, &entry.base)) {
                set_aside_if_present(&under(&base, &entry.path), retired.epoch).map_err(said)?;
            }
        }
        write_retired(&inputs.app_data_dir, &RetiredState { phase: RetiredPhase::SetAside, ..retired.clone() }).map_err(said)?;
        (inputs.log)(&format!(
            "[primary] handed over to {} at epoch {}: the DB is set aside as {} and this server refuses writes",
            retired.to_machine_id,
            retired.epoch,
            aside_of(&inputs.db_path, retired.epoch).display()
        ));
        Ok(Some(Applied::SetAside))
    }
}

fn status_of(fields: &[(&str, Value)]) -> Map<String, Value> {
    fields.iter().map(|(k, v)| (k.to_string(), v.clone())).collect()
}

fn receive_dirs(state_dir: &Path, r: &ReceiveChecks) -> SwitchDirs {
    SwitchDirs {
        state_dir: state_dir.to_path_buf(),
        secrets_dir: r.secrets_dir.clone(),
        app_data_dir: r.app_data_dir.clone(),
        data_dir: r.db_path.parent().unwrap_or(state_dir).to_path_buf(),
    }
}

/// Which requests a fenced server refuses.
pub fn is_refused_when_retired(pathname: &str, method: &str, phase: RetiredPhase) -> bool {
    let m = method.to_uppercase();
    let ws = pathname == "/ws" || pathname.starts_with("/ws/");
    if matches!(m.as_str(), "GET" | "HEAD" | "OPTIONS") && !ws {
        return false;
    }
    if phase != RetiredPhase::SetAside {
        return true;
    }
    if !pathname.starts_with("/api/") && !ws {
        return false;
    }
    !pathname.starts_with("/api/nodes/") && !pathname.starts_with("/api/auth/")
}

pub fn moved_response(retired: &RetiredState) -> Refusal {
    Refusal::json(
        409,
        json!({
            "code": MOVED_CODE,
            "error": "This computer is no longer the primary: write to the new one",
            "epoch": retired.epoch,
            "primaryMachineId": retired.to_machine_id,
            "primaryName": retired.to_name,
        }),
    )
}
