//! The removals of a deletion, and the rewrite of a file others share.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use super::TrashDoor;

/// A link whose target is gone is still a file of the folder.
pub fn exists(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// To the Trash, never `rm` instead of it; for good only with no door, which is for a secret.
/// A link goes, never its target.
pub fn discard(trash: Option<&TrashDoor>, path: &Path) -> Result<(), String> {
    let Ok(meta) = fs::symlink_metadata(path) else { return Ok(()) };
    if let Some(trash) = trash {
        // A link to nowhere cannot go to the Trash (its target may have just gone): it is left.
        return if meta.is_symlink() && !path.exists() { Ok(()) } else { trash(path) };
    }
    let gone = if meta.is_dir() { fs::remove_dir_all(path) } else { fs::remove_file(path) };
    match gone {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(format!("{}: {error}", path.display())),
        _ => Ok(()),
    }
}

/// Every one is tried: one that will not go does not keep the others. `keep` is
/// asked right before each; answers the ones it kept.
pub fn remove_files(
    trash: Option<&TrashDoor>,
    paths: &[PathBuf],
    mut keep: impl FnMut(&Path) -> Result<bool, String>,
) -> Result<Vec<PathBuf>, String> {
    let (mut kept, mut first) = (Vec::new(), None);
    for path in paths {
        match keep(path) {
            Ok(true) => kept.push(path.clone()),
            Ok(false) => first = first.or(discard(trash, path).err()),
            Err(why) => first = first.or(Some(why)),
        }
    }
    // `Path::exists` follows a link: one to nowhere is not something still there.
    match paths.iter().find(|p| !kept.contains(p) && p.exists()) {
        Some(left) => Err(format!("still on disk: {}", left.display())),
        None => first.map_or(Ok(kept), Err),
    }
}

/// Drops the folders a removal left empty, `dir` included.
pub fn remove_empty_folders(dir: &Path) -> Result<(), String> {
    let told = |e: std::io::Error| format!("{}: {e}", dir.display());
    if !exists(dir) {
        return Ok(());
    }
    for entry in fs::read_dir(dir).map_err(told)? {
        let entry = entry.map_err(told)?;
        if entry.file_type().map_err(told)?.is_dir() {
            remove_empty_folders(&entry.path())?;
        }
    }
    if fs::read_dir(dir).map_err(told)?.next().is_none() {
        fs::remove_dir(dir).map_err(told)?;
    }
    Ok(())
}

/// Written beside and renamed over, with the permissions the file had.
pub fn replace_file(file: &Path, content: &[u8]) -> Result<(), String> {
    let told = |e: std::io::Error| format!("{}: {e}", file.display());
    let mut beside = file.as_os_str().to_owned();
    beside.push(format!(".{}.tmp", std::process::id()));
    let beside = PathBuf::from(beside);
    fs::write(&beside, content).map_err(told)?;
    fs::set_permissions(&beside, fs::metadata(file).map_err(told)?.permissions()).map_err(told)?;
    fs::rename(&beside, file).map_err(told)
}
