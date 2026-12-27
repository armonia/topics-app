//! The folder a copy is made in, and how it goes away when the process making it
//! died (`server/lib/home-files-copies.ts`). Its name and number are written down
//! in Topics' own folder: at the next start only what is written there is
//! removed, and only if it is still that very folder.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::disk::{identity, private_dir, random_hex, write_private};
use super::Result;
use crate::paths;

const SECRET_FOLDER: &str = ".topics-secrets";

fn notes_folder(home: &Path) -> Result<PathBuf> {
    Ok(paths::real(home)?.join(".topics").join("unfinished-copies"))
}

fn number(path: &Path) -> Result<String> {
    let (dev, ino) = identity(&fs::symlink_metadata(path)?, path);
    Ok(format!("{dev}-{ino}"))
}

/// A folder of one copy alone: `aside` is where it grows, `remove` takes it away.
pub(super) struct CopyFolder {
    pub aside: PathBuf,
    own: PathBuf,
    note: PathBuf,
}

impl CopyFolder {
    pub fn remove(&self) {
        let _ = fs::remove_dir_all(&self.own);
        let _ = fs::remove_file(&self.note);
    }
}

pub(super) fn make_copy_folder(home: &Path, parent: &Path) -> Result<CopyFolder> {
    let name = format!(".topics-copy-{}", random_hex(8));
    let own = parent.join(&name);
    let notes = notes_folder(home)?;
    private_dir(&notes, true)?;
    let note = notes.join(format!("{}.json", &name[1..]));
    let write = |id: Option<String>| write_private(&note, json!({ "path": own, "pid": std::process::id(), "id": id }).to_string().as_bytes());
    write(None)?;
    let folder = CopyFolder { aside: own.join(SECRET_FOLDER), own: own.clone(), note: note.clone() };
    // Refused if it exists: from here on the folder is this call's own.
    if let Err(error) = private_dir(&own, false) {
        let _ = fs::remove_file(&note);
        return Err(error);
    }
    let made = number(&own).and_then(|id| write(Some(id))).and_then(|()| private_dir(&folder.aside, false));
    if let Err(error) = made {
        folder.remove();
        return Err(error);
    }
    Ok(folder)
}

#[cfg(unix)]
fn is_alive(pid: i64) -> bool {
    // In this process copies and this sweep run one after the other: none is going on.
    if pid == i64::from(std::process::id()) || pid <= 0 {
        return false;
    }
    let Ok(pid) = libc::pid_t::try_from(pid) else { return false };
    // SAFETY: signal 0 touches nothing.
    let answered = unsafe { libc::kill(pid, 0) };
    answered == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// Unknown here: what may still be going on is left where it is.
#[cfg(not(unix))]
fn is_alive(pid: i64) -> bool {
    pid != i64::from(std::process::id()) && pid > 0
}

/// Removes the folders of copies whose process died.
pub(super) fn sweep(home: &Path) {
    let Ok(notes) = notes_folder(home) else { return };
    let Ok(entries) = fs::read_dir(&notes) else { return };
    for entry in entries.flatten() {
        let file = entry.path();
        let Some(note) = fs::read(&file).ok().and_then(|raw| serde_json::from_slice::<Value>(&raw).ok()) else { continue };
        let Some(path) = note["path"].as_str().map(PathBuf::from) else { continue };
        let base = super::secret::base_name(&path);
        let ours = base.strip_prefix(".topics-copy-").is_some_and(|hex| hex.len() == 16 && hex.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
        if !ours || format!("{}.json", &base[1..]) != entry.file_name().to_string_lossy() || is_alive(note["pid"].as_i64().unwrap_or(0)) {
            continue;
        }
        if fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir()) {
            match note["id"].as_str() {
                // Died before its number was written: only an empty folder can be ours.
                None => drop(fs::remove_dir(&path)),
                Some(id) if number(&path).is_ok_and(|now| now == id) => drop(fs::remove_dir_all(&path)),
                Some(_) => {}
            }
        }
        let _ = fs::remove_file(&file);
    }
}
