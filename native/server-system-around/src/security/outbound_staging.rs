//! `lib/outbound-staging.ts`: the bytes a person saw, frozen away from the file
//! the agent keeps editing, and checked again before they leave.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use sha2::{Digest, Sha256};

use super::js;

const MAX_TOTAL_BYTES: u64 = 25 * 1024 * 1024;
const CHUNK_BYTES: usize = 256 * 1024;
const STAGING_TTL_MS: u128 = 6 * 60 * 60 * 1000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrozenAttachment {
    pub path: PathBuf,
    pub name: String,
    pub bytes: u64,
    pub sha256: String,
    pub short_sha: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FrozenAttachments {
    /// Empty when nothing was attached.
    pub dir: PathBuf,
    pub files: Vec<FrozenAttachment>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StagingError(pub String);

impl std::fmt::Display for StagingError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for StagingError {}

/// The staging root `<topics home>/outbound-attachments` and the directories in flight.
pub struct Staging {
    root: PathBuf,
    by_content: Mutex<HashMap<String, PathBuf>>,
}

fn unreadable(name: &str, why: impl std::fmt::Display) -> StagingError {
    StagingError(format!("attachment \"{name}\" could not be read to be frozen: {why}"))
}

fn over_ceiling() -> String {
    format!("attachments exceed {} MB in total, which is more than a mailbox accepts", MAX_TOTAL_BYTES / (1024 * 1024))
}

/// Refuses what is not a plain file and what is too big, before reading a byte.
fn open_for_freeze(path: &Path, name: &str, budget: u64, over_budget: &str) -> Result<File, StagingError> {
    let seen = fs::metadata(path).map_err(|e| unreadable(name, js::fs_error(&e, "stat", path)))?;
    if !seen.is_file() {
        return Err(StagingError(format!("attachment \"{name}\" is not a regular file: a pipe, a socket or a device is not something a message can carry")));
    }
    if seen.len() > budget {
        return Err(StagingError(over_budget.into()));
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = options.open(path).map_err(|e| unreadable(name, js::fs_error(&e, "open", path)))?;
    if !file.metadata().map_err(|e| unreadable(name, e))?.is_file() {
        return Err(StagingError(format!("attachment \"{name}\" stopped being a regular file while it was being frozen")));
    }
    Ok(file)
}

/// Hashes in chunks, copying into `sink` when there is one; `budget` holds during the read too.
fn stream_file(path: &Path, name: &str, budget: u64, mut sink: Option<&mut File>, over_budget: &str) -> Result<(u64, String), StagingError> {
    let mut file = open_for_freeze(path, name, budget, over_budget)?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0u8; CHUNK_BYTES];
    let mut bytes = 0u64;
    loop {
        let read = file.read(&mut buffer).map_err(|e| unreadable(name, e))?;
        if read == 0 {
            break;
        }
        bytes += read as u64;
        if bytes > budget {
            return Err(StagingError(over_budget.into()));
        }
        hash.update(&buffer[..read]);
        if let Some(sink) = sink.as_deref_mut() {
            sink.write_all(&buffer[..read]).map_err(|e| unreadable(name, e))?;
        }
    }
    Ok((bytes, js::hex(&hash.finalize())))
}

fn frozen_of(dir: &Path, index: usize, name: &str, bytes: u64, sha256: &str) -> FrozenAttachment {
    FrozenAttachment {
        path: dir.join(index.to_string()).join(name),
        name: name.into(),
        bytes,
        sha256: sha256.into(),
        short_sha: sha256.chars().take(8).collect(),
    }
}

/// Asked after the yes and before the spawn: the copies are the ones confirmed.
pub fn verify_frozen(frozen: &FrozenAttachments) -> Result<(), StagingError> {
    for file in &frozen.files {
        let changed = format!("the frozen copy of \"{}\" is not the one that was confirmed: it changed after the question", file.name);
        let (bytes, sha256) = stream_file(&file.path, &file.name, file.bytes, None, &changed)?;
        if bytes != file.bytes || sha256 != file.sha256 {
            return Err(StagingError(changed));
        }
    }
    Ok(())
}

fn private_dir(path: &Path, recursive: bool) -> std::io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(recursive);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)
}

fn chmod_private(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
    }
    #[cfg(not(unix))]
    let _ = path;
}

/// A directory with a random name nobody can compute.
fn make_leg(root: &Path) -> Result<PathBuf, StagingError> {
    let mut random = [0u8; 9];
    getrandom::getrandom(&mut random).map_err(|e| StagingError(e.to_string()))?;
    let dir = root.join(format!("leg-{}", js::hex(&random)));
    private_dir(&dir, false).map_err(|e| StagingError(e.to_string()))?;
    Ok(dir)
}

fn sweep(root: &Path, now_ms: u128) {
    let Ok(entries) = fs::read_dir(root) else { return };
    for entry in entries.flatten() {
        let old = fs::metadata(entry.path())
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .is_some_and(|at| now_ms.saturating_sub(at.as_millis()) > STAGING_TTL_MS);
        if old {
            // `rmSync` removes a plain file too.
            let _ = fs::remove_dir_all(entry.path()).or_else(|_| fs::remove_file(entry.path()));
        }
    }
}

impl Staging {
    pub fn new(root: PathBuf) -> Self {
        Self { root, by_content: Mutex::default() }
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, PathBuf>> {
        self.by_content.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// `sources` are `(path, name)` pairs already checked against the workspace.
    pub fn freeze(&self, session_key: &str, sources: &[(PathBuf, String)], now_ms: Option<u128>) -> Result<FrozenAttachments, StagingError> {
        if sources.is_empty() {
            return Ok(FrozenAttachments { dir: PathBuf::new(), files: vec![] });
        }
        let now = now_ms.unwrap_or_else(|| SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or(Duration::ZERO).as_millis());
        private_dir(&self.root, true).map_err(|e| StagingError(e.to_string()))?;
        chmod_private(&self.root);
        sweep(&self.root, now);

        let mut budget = MAX_TOTAL_BYTES;
        let mut scanned = Vec::new();
        for (path, name) in sources {
            // `basename`: nothing of a folder survives in the name.
            let name = Path::new(name).file_name().and_then(|n| n.to_str()).unwrap_or("").to_string();
            let (bytes, sha256) = stream_file(path, &name, budget, None, &over_ceiling())?;
            budget -= bytes;
            scanned.push((name, bytes, sha256));
        }
        let mut hash = Sha256::new();
        hash.update(session_key);
        hash.update([0u8]);
        hash.update(scanned.iter().map(|(n, _, s)| format!("{n}:{s}")).collect::<Vec<_>>().join("\0"));
        let key = js::hex(&hash.finalize());

        let known = self.lock().get(&key).cloned();
        if let Some(dir) = known {
            let files = scanned.iter().enumerate().map(|(i, (n, b, s))| frozen_of(&dir, i, n, *b, s)).collect();
            let frozen = FrozenAttachments { dir, files };
            if verify_frozen(&frozen).is_ok() {
                return Ok(frozen);
            }
            self.lock().remove(&key);
        }

        let dir = make_leg(&self.root)?;
        let copy = || -> Result<Vec<FrozenAttachment>, StagingError> {
            let mut files = Vec::new();
            for (index, (name, bytes, sha256)) in scanned.iter().enumerate() {
                let holder = dir.join(index.to_string());
                private_dir(&holder, false).map_err(|e| StagingError(e.to_string()))?;
                let mut options = OpenOptions::new();
                // `O_EXCL`: a file already there was planted.
                options.write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    options.mode(0o600);
                }
                let mut sink = options.open(holder.join(name)).map_err(|e| StagingError(e.to_string()))?;
                let moved = format!("attachment \"{name}\" changed while it was being frozen: nothing is sent on bytes that moved");
                let (copied, seen) = stream_file(&sources[index].0, name, *bytes, Some(&mut sink), &moved)?;
                if &seen != sha256 {
                    return Err(StagingError(moved));
                }
                files.push(frozen_of(&dir, index, name, copied, &seen));
            }
            Ok(files)
        };
        match copy() {
            Ok(files) => {
                self.lock().insert(key, dir.clone());
                Ok(FrozenAttachments { dir, files })
            }
            Err(error) => {
                let _ = fs::remove_dir_all(&dir);
                Err(error)
            }
        }
    }

    pub fn discard(&self, dir: &Path) {
        if dir.as_os_str().is_empty() {
            return;
        }
        self.lock().retain(|_, v| v != dir);
        let _ = fs::remove_dir_all(dir);
    }
}
