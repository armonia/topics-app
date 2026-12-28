//! The boundary of the home files, the moves that never overwrite, and every
//! operation on the disk (`home-files-path.ts`, `-disk.ts`, `-list.ts`,
//! `rename-exclusive.ts`). All blocking: a read of a folder macOS guards waits
//! for the person, so the caller runs these off its runtime.

use std::collections::VecDeque;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde_json::{json, Map, Value};

use super::secret::{self, base_name, SECRET_SCAN_MAX};
use super::{copies, save, HomeError, Result};
use crate::paths;

const TEXT_MAX: u64 = 2 * 1024 * 1024;
/// What the page can hold at once: past this the file manager shows it better.
const RAW_MAX: u64 = 50 * 1024 * 1024;
/// Past this the date and the size of every entry cost more than the first drawing can wait.
const ROUGH_FROM: usize = 1_500;
const WALK_LIMIT: Duration = Duration::from_millis(1_500);
pub const FOUND_MAX: usize = 200;

fn fail(code: &'static str) -> HomeError {
    HomeError::new(code)
}

// ---- what the system says of a file ----

#[cfg(unix)]
pub(super) fn identity(meta: &Metadata, _path: &Path) -> (u64, u64) {
    use std::os::unix::fs::MetadataExt;
    (meta.dev(), meta.ino())
}

/// No stable file number here: the path stands for it.
#[cfg(not(unix))]
pub(super) fn identity(_meta: &Metadata, path: &Path) -> (u64, u64) {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    path.hash(&mut hasher);
    (0, hasher.finish())
}

pub(super) fn ms(time: std::io::Result<std::time::SystemTime>) -> f64 {
    // The sum of `changed_ms`: `as_secs_f64() * 1000.0` rounds elsewhere, and one time in
    // eight the same instant read as earlier than itself.
    time.ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0.0, |d| d.as_secs() as f64 * 1000.0 + f64::from(d.subsec_nanos()) / 1e6)
}

pub(super) fn mtime_ms(meta: &Metadata) -> f64 {
    ms(meta.modified())
}

pub(super) fn born_ms(meta: &Metadata) -> f64 {
    ms(meta.created())
}

#[cfg(unix)]
pub(super) fn changed_ms(meta: &Metadata) -> f64 {
    use std::os::unix::fs::MetadataExt;
    meta.ctime() as f64 * 1000.0 + meta.ctime_nsec() as f64 / 1e6
}

#[cfg(not(unix))]
pub(super) fn changed_ms(meta: &Metadata) -> f64 {
    born_ms(meta)
}

/// What a text read carries back to be saved over that very version.
pub(super) fn version_of(meta: &Metadata, path: &Path) -> String {
    format!("{}-{}-{}", identity(meta, path).1, mtime_ms(meta), meta.len())
}

#[cfg(unix)]
pub(super) fn links(meta: &Metadata) -> u64 {
    std::os::unix::fs::MetadataExt::nlink(meta)
}

#[cfg(not(unix))]
pub(super) fn links(_meta: &Metadata) -> u64 {
    2
}

#[cfg(unix)]
pub(super) fn same_owner(a: &Metadata, b: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    a.uid() == b.uid() && a.gid() == b.gid() && a.mode() == b.mode()
}

#[cfg(not(unix))]
pub(super) fn same_owner(_a: &Metadata, _b: &Metadata) -> bool {
    false
}

#[cfg(unix)]
pub(super) fn restrict(options: &mut OpenOptions, mode: u32) {
    std::os::unix::fs::OpenOptionsExt::mode(options, mode);
}

#[cfg(not(unix))]
pub(super) fn restrict(_options: &mut OpenOptions, _mode: u32) {}

/// A link is not followed, and a pipe with nobody writing does not hold the open for ever.
#[cfg(unix)]
pub(super) fn no_follow(options: &mut OpenOptions) {
    std::os::unix::fs::OpenOptionsExt::custom_flags(options, libc::O_NOFOLLOW | libc::O_NONBLOCK);
}

#[cfg(not(unix))]
pub(super) fn no_follow(_options: &mut OpenOptions) {}

#[cfg(unix)]
pub(super) fn set_mode(path: &Path, mode: u32) -> Result<()> {
    Ok(fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(mode))?)
}

#[cfg(not(unix))]
pub(super) fn set_mode(_path: &Path, _mode: u32) -> Result<()> {
    Ok(())
}

/// A folder only this account enters. `parents`: made with what is above it, and fine if there.
pub(super) fn private_dir(path: &Path, parents: bool) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(parents);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    Ok(builder.create(path)?)
}

pub(super) fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    restrict(&mut options, 0o600);
    Ok(options.open(path)?.write_all(bytes)?)
}

pub(super) fn random_hex(bytes: usize) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let mut out = String::new();
    // Names nobody else has, not secrets: the process's random hash keys, a counter and the clock.
    while out.len() < bytes * 2 {
        use std::hash::{BuildHasher, Hasher, RandomState};
        let mut hasher = RandomState::new().build_hasher();
        hasher.write_u64(NEXT.fetch_add(1, Ordering::Relaxed));
        hasher.write_u128(std::time::SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos()));
        out.push_str(&format!("{:016x}", hasher.finish()));
    }
    out.truncate(bytes * 2);
    out
}

// ---- the three things only the kernel does in one step ----

#[cfg(unix)]
fn c_path(path: &Path) -> Option<std::ffi::CString> {
    std::ffi::CString::new(std::os::unix::ffi::OsStrExt::as_bytes(path.as_os_str())).ok()
}

/// True when it was renamed. False when the name is taken, or this disk cannot do it.
#[cfg(target_os = "linux")]
fn rename_exclusive(from: &Path, to: &Path) -> bool {
    let (Some(from), Some(to)) = (c_path(from), c_path(to)) else { return false };
    // SAFETY: two NUL-terminated paths that outlive the call.
    let done = unsafe { libc::syscall(libc::SYS_renameat2, libc::AT_FDCWD, from.as_ptr(), libc::AT_FDCWD, to.as_ptr(), libc::RENAME_NOREPLACE) };
    done == 0
}

#[cfg(target_os = "macos")]
fn renamex(from: &Path, to: &Path, how: libc::c_uint) -> bool {
    let (Some(from), Some(to)) = (c_path(from), c_path(to)) else { return false };
    // SAFETY: two NUL-terminated paths that outlive the call.
    unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), how) == 0 }
}

#[cfg(target_os = "macos")]
fn rename_exclusive(from: &Path, to: &Path) -> bool {
    renamex(from, to, libc::RENAME_EXCL)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn rename_exclusive(_from: &Path, _to: &Path) -> bool {
    false
}

/// Two files change places. False where this cannot be done: neither has moved.
pub(super) fn exchange_names(one: &Path, other: &Path) -> bool {
    #[cfg(target_os = "macos")]
    return renamex(one, other, libc::RENAME_SWAP);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (one, other);
        false
    }
}

/// A copy with the tags, the permissions and the dates. False where a disk has no clones.
pub(super) fn clone_file(from: &Path, to: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        // `CLONE_NOFOLLOW` and `CLONE_ACL`: without the second the clone loses who may read it.
        let (Some(from), Some(to)) = (c_path(from), c_path(to)) else { return false };
        // SAFETY: two NUL-terminated paths that outlive the call.
        unsafe { libc::clonefile(from.as_ptr(), to.as_ptr(), 0x1 | 0x4) == 0 }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (from, to);
        false
    }
}

// ---- the home and its boundary ----

/// The home folder these files are, and where the server keeps its own secrets.
#[derive(Clone, Debug)]
pub struct Home {
    pub root: PathBuf,
    pub secrets_dir: PathBuf,
}

fn lexical(input: &str) -> Result<PathBuf> {
    if input.contains('\0') || !Path::new(input).is_absolute() {
        return Err(fail("outside_home"));
    }
    Ok(paths::resolve(input))
}

fn present(path: &Path) -> Option<Metadata> {
    fs::symlink_metadata(path).ok()
}

impl Home {
    fn real_root(&self) -> Result<PathBuf> {
        Ok(paths::real(&self.root)?)
    }

    /// The real path of something that exists, inside the home. Links are followed, then judged.
    fn real_in_home(&self, input: &str) -> Result<PathBuf> {
        let wanted = lexical(input)?;
        let root = self.real_root()?;
        let Some(real) = paths::real_for_new_entry(&wanted) else {
            // A link that leads nowhere: say so, but only for a place inside.
            if !paths::is_inside(&wanted, &root) && !paths::is_inside(&wanted, &self.root) {
                return Err(fail("outside_home"));
            }
            paths::real(&wanted)?;
            return Err(fail("not_found"));
        };
        if !paths::is_inside(&real, &root) {
            return Err(fail("outside_home"));
        }
        fs::metadata(&real)?;
        Ok(real)
    }

    /// The place of an entry, for what acts on the entry itself: the folder is
    /// resolved, the name is not. The home folder is not an entry of itself.
    fn entry_in_home(&self, input: &str) -> Result<PathBuf> {
        let wanted = lexical(input)?;
        let root = self.real_root()?;
        let folder = wanted.parent().and_then(paths::real_for_new_entry).filter(|f| paths::is_inside(f, &root));
        let entry = match (folder, wanted.file_name()) {
            (Some(folder), Some(name)) => folder.join(name),
            _ => return Err(fail("outside_home")),
        };
        if entry == root || !paths::is_inside(&entry, &root) {
            return Err(fail("outside_home"));
        }
        Ok(entry)
    }

    /// Topics' credentials stay where they are: not copied, moved, thrown away or written from here.
    fn require_not_topics(&self, entries: &[&Path]) -> Result<()> {
        let root = self.real_root()?;
        let own = [root.join(".topics-server-env"), root.join(".topics").join("daemon-state.json"), root.join(".topics").join(".topics-secrets"), self.secrets_dir.clone()];
        for entry in entries {
            if secret::is_topics_credential(entry) || own.iter().any(|path| paths::is_inside(path, entry) && present(path).is_some()) {
                return Err(fail("topics_secret"));
            }
        }
        Ok(())
    }

    /// What Topics keeps for itself is not opened, listed, searched or shown: by the path asked and the real one.
    fn require_not_topics_place(&self, input: &str, real: &Path) -> Result<()> {
        match secret::is_topics_credential(&paths::resolve(input)) || secret::is_topics_credential(real) {
            true => Err(fail("topics_secret")),
            false => Ok(()),
        }
    }

    /// By the name asked for and by the file it really is: a link with an innocent name is no way in.
    fn require_no_secret(&self, input: &str, real: &Path, confirmed: bool) -> Result<()> {
        if secret::is_topics_credential(real) || secret::is_topics_credential(Path::new(input)) {
            return Err(fail("secret_file"));
        }
        if !confirmed && (secret::is_secret_file(&self.real_root()?, real) || secret::is_secret_file(&self.root, &paths::resolve(input))) {
            return Err(fail("secret_file"));
        }
        Ok(())
    }

    /// Opens the real file and checks, with it open, that the name asked for still leads to it.
    pub(super) fn open_checked(&self, input: &str, real: &Path, write: bool) -> Result<(File, Metadata)> {
        let mut options = OpenOptions::new();
        options.read(true).write(write);
        no_follow(&mut options);
        let file = options.open(real)?;
        let meta = file.metadata()?;
        if !meta.is_file() {
            return Err(fail("not_a_file"));
        }
        let now = self.real_in_home(input)?;
        if identity(&fs::metadata(&now)?, &now) != identity(&meta, real) {
            return Err(fail("changed_on_disk"));
        }
        Ok((file, meta))
    }

    fn read_whole(&self, input: &str, real: &Path, max: u64) -> Result<(Vec<u8>, String)> {
        let (mut file, meta) = self.open_checked(input, real, false)?;
        if meta.len() > max {
            return Err(fail("too_large"));
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        file.read_to_end(&mut bytes)?;
        Ok((bytes, version_of(&meta, real)))
    }
}

fn require_no_secret_inside(real: &Path, bytes: &[u8]) -> Result<()> {
    match secret::bytes_hold_secret(bytes, secret::is_code(real)) {
        true => Err(fail("secret_file")),
        false => Ok(()),
    }
}

/// Only what comes back identical when saved.
fn as_text(bytes: Vec<u8>) -> Result<String> {
    if bytes[..bytes.len().min(8192)].contains(&0) {
        return Err(fail("not_text"));
    }
    String::from_utf8(bytes).map_err(|_| fail("not_text"))
}

// ---- one folder, read once ----

fn kind_of(meta: &Metadata) -> &'static str {
    match () {
        () if meta.is_dir() => "folder",
        () if meta.is_file() => "file",
        () => "other",
    }
}

/// `HomeEntry` (`shared/home-files.ts`). Never what is inside a folder.
fn describe(root: &Path, folder: &Path, name: &str) -> Option<Map<String, Value>> {
    let path = folder.join(name);
    let meta = fs::symlink_metadata(&path).ok()?;
    let mut entry = Map::new();
    entry.insert("name".into(), name.into());
    entry.insert("size".into(), meta.len().into());
    entry.insert("mtime".into(), (mtime_ms(&meta).round() as i64).into());
    let mut kind = kind_of(&meta);
    let mut is_secret = false;
    if meta.file_type().is_symlink() {
        kind = "link";
        // Read as text first: following a link that leads outside could wake a disk that is not there.
        if let Ok(target) = fs::read_link(&path) {
            let inside = paths::is_inside(&paths::resolve(folder.join(&target)), root);
            match inside.then(|| paths::real(&path).ok()).flatten().filter(|real| paths::is_inside(real, root)) {
                None if !inside || paths::real(&path).is_ok() => drop(entry.insert("outside".into(), true.into())),
                // Broken: it stays a link.
                None => {}
                Some(real) => {
                    if let Ok(target) = fs::metadata(&real) {
                        kind = if target.is_dir() { "folder" } else { "file" };
                        entry.insert("linked".into(), true.into());
                        entry.insert("size".into(), target.len().into());
                        is_secret = secret::is_secret_file(root, &real);
                    }
                }
            }
        }
    }
    entry.insert("kind".into(), kind.into());
    // A folder is a place of keys by itself; a word in its name says nothing of the files in it.
    is_secret |= if kind == "folder" { secret::is_in_secret_folder(root, &path) } else { secret::is_secret_file(root, &path) };
    if is_secret {
        entry.insert("secret".into(), true.into());
    }
    Some(entry)
}

/// The names and kinds of a large folder, which the disk gives in one read. The size is -1 where not asked.
fn rough_folder(root: &Path, real: &Path) -> Result<Option<Vec<Value>>> {
    let items: Vec<_> = fs::read_dir(real)?.collect::<std::io::Result<_>>()?;
    if items.len() <= ROUGH_FROM {
        return Ok(None);
    }
    let all_secret = secret::is_in_secret_folder(root, real);
    let mut entries = Vec::new();
    for item in items {
        let name = item.file_name().to_string_lossy().into_owned();
        let Ok(kind) = item.file_type() else { continue };
        if kind.is_symlink() {
            entries.extend(describe(root, real, &name).map(Value::Object));
            continue;
        }
        let path = real.join(&name);
        let kind = if kind.is_dir() { "folder" } else if kind.is_file() { "file" } else { "other" };
        let mut entry = json!({ "name": name, "kind": kind, "size": -1, "mtime": 0 });
        if all_secret || (if kind == "folder" { secret::is_in_secret_folder(root, &path) } else { secret::is_secret_file(root, &path) }) {
            entry["secret"] = true.into();
        }
        entries.push(entry);
    }
    Ok(Some(entries))
}

/// A result of a search in a folder Topics keeps for itself, or a link into one.
fn leads_to_topics(path: &Path, entry: &Map<String, Value>) -> bool {
    secret::is_topics_secret_path(path) || (entry.contains_key("linked") && paths::real(path).map_or(true, |real| secret::is_topics_secret_path(&real)))
}

fn found_entry(mut entry: Map<String, Value>, folder: &Path) -> Value {
    entry.insert("folder".into(), paths::text(folder).into());
    Value::Object(entry)
}

// ---- the operations ----

const LINUX_FOLDERS: [(&str, &str); 6] = [
    ("XDG_DESKTOP_DIR", "desktop"),
    ("XDG_DOCUMENTS_DIR", "documents"),
    ("XDG_DOWNLOAD_DIR", "downloads"),
    ("XDG_PICTURES_DIR", "pictures"),
    ("XDG_MUSIC_DIR", "music"),
    ("XDG_VIDEOS_DIR", "videos"),
];

impl Home {
    /// `platform` as Node names it. Answers `{home, places}`.
    pub fn places(&self, platform: &str) -> Result<Value> {
        let root = self.real_root()?;
        let mut own = Vec::new();
        if platform == "linux" {
            // Linux keeps these folders under the names of the person's language, in one file.
            let listed = fs::read_to_string(root.join(".config").join("user-dirs.dirs")).unwrap_or_default();
            for line in listed.lines() {
                let Some((key, folder)) = line.split_once("=\"$HOME/") else { continue };
                let Some(folder) = folder.split_once('"').map(|(f, _)| f).filter(|f| !f.is_empty()) else { continue };
                if let Some((_, id)) = LINUX_FOLDERS.iter().find(|(k, _)| *k == key) {
                    own.push((*id, root.join(folder)));
                }
            }
        }
        if own.is_empty() {
            let videos = if platform == "darwin" { "Movies" } else { "Videos" };
            let named = [("desktop", "Desktop"), ("documents", "Documents"), ("downloads", "Downloads"), ("pictures", "Pictures"), ("music", "Music"), ("videos", videos)];
            own = named.into_iter().map(|(id, name)| (id, root.join(name))).collect();
        }
        own.insert(0, ("home", root.clone()));
        let places: Vec<Value> = own.into_iter().filter(|(id, path)| *id == "home" || path.exists()).map(|(id, path)| json!({ "id": id, "path": path })).collect();
        Ok(json!({ "home": root, "places": places }))
    }

    /// `quick`: a large folder may answer with names and kinds alone.
    pub fn list(&self, path: &str, quick: bool) -> Result<Value> {
        let real = self.real_in_home(path)?;
        self.require_not_topics_place(path, &real)?;
        if !fs::metadata(&real)?.is_dir() {
            return Err(fail("not_a_folder"));
        }
        let root = self.real_root()?;
        if quick {
            if let Some(entries) = rough_folder(&root, &real)? {
                return Ok(json!({ "path": real, "rough": true, "entries": entries }));
            }
        }
        let mut entries = Vec::new();
        for item in fs::read_dir(&real)? {
            let name = item?.file_name().to_string_lossy().into_owned();
            entries.extend(describe(&root, &real, &name).map(Value::Object));
        }
        Ok(json!({ "path": real, "entries": entries }))
    }

    pub fn text(&self, path: &str, confirmed: bool) -> Result<Value> {
        let real = self.real_in_home(path)?;
        self.require_no_secret(path, &real, confirmed)?;
        save::refuse_unfinished(&self.root, &real)?;
        let (bytes, version) = self.read_whole(path, &real, TEXT_MAX)?;
        if !confirmed {
            require_no_secret_inside(&real, &bytes)?;
        }
        let mut answer = json!({ "path": real, "content": as_text(bytes)?, "version": version });
        if let Some(aside) = save::aside_of(&self.root, &real)? {
            answer["aside"] = aside;
        }
        Ok(answer)
    }

    pub fn bytes(&self, path: &str) -> Result<(PathBuf, Vec<u8>)> {
        let real = self.real_in_home(path)?;
        self.require_no_secret(path, &real, false)?;
        save::refuse_unfinished(&self.root, &real)?;
        let (bytes, _) = self.read_whole(path, &real, RAW_MAX)?;
        require_no_secret_inside(&real, &bytes)?;
        Ok((real, bytes))
    }

    /// The real file behind a name, when a picture of it may be made.
    pub fn drawable(&self, path: &str) -> Result<PathBuf> {
        let real = self.real_in_home(path)?;
        self.require_no_secret(path, &real, false)?;
        save::refuse_unfinished(&self.root, &real)?;
        let (file, _) = self.open_checked(path, &real, false)?;
        let mut head = Vec::new();
        file.take(SECRET_SCAN_MAX as u64).read_to_end(&mut head)?;
        require_no_secret_inside(&real, &head)?;
        Ok(real)
    }

    /// The folder a search starts from.
    pub fn searchable(&self, path: &str) -> Result<PathBuf> {
        let real = self.real_in_home(path)?;
        self.require_not_topics_place(path, &real)?;
        Ok(real)
    }

    /// What the file manager is asked to show, and whether it is certainly only a folder.
    pub fn showable(&self, path: &str) -> Result<(PathBuf, bool)> {
        let real = self.real_in_home(path)?;
        self.require_not_topics_place(path, &real)?;
        let name = base_name(&real);
        let plain = real.is_dir() && !name.chars().skip(1).any(|c| c == '.') && !["Contents", "desktop.ini", "AppRun"].iter().any(|marker| real.join(marker).exists());
        Ok((real, plain))
    }

    pub fn write(&self, path: &str, content: &str, version: &str) -> Result<Value> {
        let real = self.real_in_home(path)?;
        self.require_not_topics(&[Path::new(path), &real])?;
        let version = save::write_text(self, path, &real, content, version)?;
        let mut answer = json!({ "version": version });
        if let Some(aside) = save::aside_of(&self.root, &real)? {
            answer["aside"] = aside;
        }
        Ok(answer)
    }

    /// The texts of a save put aside. What they hold may be a secret the file no longer has.
    pub fn aside(&self, path: &str, id: &str, confirmed: bool) -> Result<Value> {
        let real = self.real_in_home(path)?;
        self.require_no_secret(path, &real, confirmed)?;
        let (before, after) = save::read_aside(&self.root, &real, id)?;
        if !confirmed {
            require_no_secret_inside(&real, &before)?;
            require_no_secret_inside(&real, &after)?;
        }
        Ok(json!({ "before": as_text(before)?, "after": as_text(after)? }))
    }

    pub fn drop_aside(&self, path: &str, id: &str) -> Result<()> {
        let real = self.real_in_home(path)?;
        self.require_not_topics(&[Path::new(path), &real])?;
        save::drop_aside(&self.root, &real, id)
    }

    /// Settles a save of this file that was cut in half.
    pub fn finish(&self, path: &str) -> Result<()> {
        let real = self.real_in_home(path)?;
        self.require_not_topics(&[Path::new(path), &real])?;
        save::finish_save(&self.root, &real)
    }

    /// A new empty file or folder; a taken name is refused by the disk.
    pub fn create(&self, path: &str, folder: bool) -> Result<Value> {
        let entry = self.entry_in_home(path)?;
        self.require_not_topics(&[&entry])?;
        match folder {
            true => fs::create_dir(&entry)?,
            false => drop(OpenOptions::new().write(true).create_new(true).open(&entry)?),
        }
        Ok(json!({ "path": entry }))
    }

    pub fn move_entry(&self, from: &str, to: &str) -> Result<Value> {
        let (a, b) = (self.entry_in_home(from)?, self.entry_in_home(to)?);
        self.require_not_topics(&[&a, &b])?;
        move_if_free(&a, &b)?;
        Ok(json!({ "path": b }))
    }

    pub fn copy(&self, from: &str, to: &str) -> Result<Value> {
        let (a, b) = (self.entry_in_home(from)?, self.entry_in_home(to)?);
        self.require_not_topics(&[&a, &b])?;
        self.copy_whole(&a, &b)?;
        Ok(json!({ "path": b }))
    }

    /// Whole or not at all: made in a folder nobody else has, then given its name only if still free.
    fn copy_whole(&self, from: &Path, to: &Path) -> Result<()> {
        if fs::symlink_metadata(from)?.is_dir() && paths::is_inside(to, from) {
            return Err(fail("into_itself"));
        }
        if present(to).is_some() {
            return Err(fail("exists"));
        }
        let folder = copies::make_copy_folder(&self.root, to.parent().ok_or_else(|| fail("outside_home"))?)?;
        let grown = folder.aside.join(to.file_name().ok_or_else(|| fail("bad_name"))?);
        let done = copy_into(from, &grown).and_then(|()| move_if_free(&grown, to));
        folder.remove();
        done
    }

    pub fn sweep_copies(&self) {
        copies::sweep(&self.root);
    }

    /// The entry the Trash will take: it must be there, and it is never the home folder.
    pub fn trashable(&self, path: &str) -> Result<PathBuf> {
        let entry = self.entry_in_home(path)?;
        fs::symlink_metadata(&entry)?;
        self.require_not_topics(&[&entry])?;
        Ok(entry)
    }

    pub fn restore(&self, trashed: &Path, original: &Path) -> Result<()> {
        move_if_free(trashed, &self.entry_in_home(&paths::text(original))?)?;
        // The desktops of Linux keep a card beside each item: left there, it names an item that is gone.
        if let (Some(files), Some(name)) = (trashed.parent().filter(|p| p.ends_with("files")), trashed.file_name()) {
            let mut card = name.to_os_string();
            card.push(".trashinfo");
            if let Some(trash) = files.parent() {
                let _ = fs::remove_file(trash.join("info").join(card));
            }
        }
        Ok(())
    }

    /// What the index answered, kept only where the boundary agrees and the entry is still there.
    pub fn found(&self, folder: &str, found: &[PathBuf]) -> Result<Vec<Value>> {
        let root = self.real_root()?;
        let within = self.real_in_home(folder)?;
        let mut out = Vec::new();
        for path in found.iter().filter(|p| paths::is_inside(p, &within)) {
            if out.len() >= FOUND_MAX {
                break;
            }
            let Ok(entry) = self.entry_in_home(&paths::text(path)) else { continue };
            let (Some(folder), name) = (entry.parent(), base_name(&entry)) else { continue };
            let Some(seen) = describe(&root, folder, &name) else { continue };
            if !leads_to_topics(&entry, &seen) {
                out.push(found_entry(seen, folder));
            }
        }
        Ok(out)
    }

    /// Names that contain `q`, nearest folders first, for the systems without an
    /// index. Never on macOS: a walk raises a permission request per folder.
    pub fn walk(&self, folder: &str, q: &str, skip: &[&str]) -> Result<Vec<Value>> {
        let root = self.real_root()?;
        let wanted = q.to_lowercase();
        let until = Instant::now() + WALK_LIMIT;
        let mut found = Vec::new();
        let mut queue = VecDeque::from([self.real_in_home(folder)?]);
        while let Some(next) = queue.pop_front() {
            if found.len() >= FOUND_MAX || Instant::now() >= until {
                break;
            }
            let Ok(items) = fs::read_dir(&next) else { continue };
            for item in items.flatten() {
                let name = item.file_name().to_string_lossy().into_owned();
                if name.to_lowercase().contains(&wanted) && found.len() < FOUND_MAX {
                    if let Some(entry) = describe(&root, &next, &name) {
                        if !leads_to_topics(&next.join(&name), &entry) {
                            found.push(found_entry(entry, &next));
                        }
                    }
                }
                if item.file_type().is_ok_and(|t| t.is_dir()) && !skip.contains(&name.as_str()) && !secret::is_topics_secret_path(Path::new(&name)) {
                    queue.push_back(next.join(&name));
                }
            }
        }
        Ok(found)
    }
}

/// The same entry under another spelling on a disk that ignores case.
fn is_respelling(from: &Path, to: &Path) -> bool {
    if from == to || from.parent() != to.parent() || base_name(from).to_lowercase() != base_name(to).to_lowercase() {
        return false;
    }
    matches!((present(from), present(to)), (Some(a), Some(b)) if identity(&a, from) == identity(&b, to))
}

/// Moves without ever covering what is there: the kernel refuses a taken name in
/// the same step. Where it cannot, the free name is taken first with an empty
/// entry only this call can have made, and the rename lands on that.
fn move_if_free(from: &Path, to: &Path) -> Result<()> {
    let source = fs::symlink_metadata(from)?;
    if from == to {
        return Err(fail("exists"));
    }
    if source.is_dir() && paths::is_inside(to, from) {
        return Err(fail("into_itself"));
    }
    if is_respelling(from, to) {
        return Ok(fs::rename(from, to)?);
    }
    if rename_exclusive(from, to) {
        return Ok(());
    }
    if present(to).is_some() {
        return Err(fail("exists"));
    }
    // Windows refuses by itself to rename a folder onto anything that exists.
    if source.is_dir() && cfg!(windows) {
        return Ok(fs::rename(from, to)?);
    }
    match source.is_dir() {
        true => fs::create_dir(to)?,
        false => drop(OpenOptions::new().write(true).create_new(true).open(to)?),
    }
    let ours = present(to).map(|m| identity(&m, to));
    if let Err(error) = fs::rename(from, to) {
        // `remove_dir` refuses a folder with something in it; a file is looked at first.
        match present(to) {
            Some(now) if now.is_dir() => drop(fs::remove_dir(to)),
            Some(now) if Some(identity(&now, to)) == ours && now.len() == 0 => drop(fs::remove_file(to)),
            _ => {}
        }
        return Err(error.into());
    }
    Ok(())
}

#[cfg(unix)]
fn link(target: &Path, at: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, at)
}

#[cfg(windows)]
fn link(target: &Path, at: &Path) -> std::io::Result<()> {
    std::os::windows::fs::symlink_file(target, at)
}

/// Links stay links; a pipe, a socket or a device is not a file to copy.
fn copy_into(from: &Path, to: &Path) -> Result<()> {
    if secret::is_topics_credential(from) {
        return Err(fail("topics_secret"));
    }
    let source = fs::symlink_metadata(from)?;
    if source.file_type().is_symlink() {
        return Ok(link(&fs::read_link(from)?, to)?);
    }
    if source.is_dir() {
        fs::create_dir(to)?;
        for item in fs::read_dir(from)? {
            let name = item?.file_name();
            copy_into(&from.join(&name), &to.join(&name))?;
        }
        return Ok(());
    }
    if !source.is_file() {
        return Err(HomeError { code: "special_file", detail: Some(base_name(from)) });
    }
    fs::copy(from, to)?;
    Ok(())
}
