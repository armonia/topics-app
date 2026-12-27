//! The removals of a deletion, and the rewrite of a file others share.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

/// A link whose target is gone is still a file of the folder.
pub fn exists(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// `rmSync(path, { recursive: true, force: true })`: a link goes, never its target.
pub fn remove(path: &Path) -> Result<(), String> {
    let gone = match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(error) => Err(error),
    };
    match gone {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(format!("{}: {error}", path.display())),
        _ => Ok(()),
    }
}

/// Files only. Every one is tried: one that will not go does not keep the others.
pub fn remove_files(paths: &[PathBuf]) -> Result<(), String> {
    for path in paths {
        let _ = fs::remove_file(path);
    }
    match paths.iter().find(|p| exists(p)) {
        Some(left) => Err(format!("still on disk: {}", left.display())),
        None => Ok(()),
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
