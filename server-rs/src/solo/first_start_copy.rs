//! One copy of the database, taken once, before the Rust server of the desktop
//! app opens it for the first time.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use topics_server_core::rusqlite::Connection;

/// Written beside the database once the question is settled.
const MARKER: &str = "rust-first-start";

fn beside(database: &Path, suffix: &str) -> PathBuf {
    let mut name: OsString = database.file_name().unwrap_or_default().to_os_string();
    name.push(suffix);
    database.with_file_name(name)
}

/// The copy made now, or `None`: already done, or no database to copy yet. An
/// error leaves no marker, so the next start tries again.
pub(super) fn keep(database: &Path) -> Result<Option<PathBuf>, String> {
    let marker = database.with_file_name(MARKER);
    if marker.exists() {
        return Ok(None);
    }
    let copy = database.exists().then(|| copy_of(database)).transpose()?;
    let note = copy.as_ref().map_or_else(|| "no database yet\n".to_string(), |path| format!("{}\n", path.display()));
    if let Some(folder) = marker.parent() {
        std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
    }
    std::fs::write(&marker, note).map_err(|e| e.to_string())?;
    if let Some(path) = &copy {
        println!("[solo] database copied to {} before the first start", path.display());
    }
    Ok(copy)
}

/// One copy stays: any other one of this database goes.
fn drop_older(database: &Path, kept: &Path) {
    let prefix = beside(database, ".before-rust-");
    let (Some(folder), Some(prefix)) = (database.parent(), prefix.file_name()) else { return };
    let Ok(entries) = std::fs::read_dir(folder) else { return };
    for path in entries.flatten().map(|entry| entry.path()) {
        let older = path != kept && path.file_name().is_some_and(|name| name.to_string_lossy().starts_with(&*prefix.to_string_lossy()));
        if older {
            if let Err(error) = std::fs::remove_file(&path) {
                eprintln!("[solo] the older copy {} stays: {error}", path.display());
            }
        }
    }
}

/// `VACUUM INTO` reads the write-ahead log too, which a copy of the file alone
/// would leave behind. Under its final name only once it is whole.
fn copy_of(database: &Path) -> Result<PathBuf, String> {
    // `2026-12-29T10:30:00.000Z`; a colon is not a file name on Windows.
    let now = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_err(|e| e.to_string())?;
    let millis = i64::try_from(now.as_millis()).unwrap_or_default();
    let when = topics_server_db::iso_from_millis(millis).ok_or("the clock is out of range")?.replace(':', "-");
    let copy = beside(database, &format!(".before-rust-{when}"));
    let partial = beside(database, ".before-rust.partial");
    let _ = std::fs::remove_file(&partial);
    let connection = Connection::open(database).map_err(|e| e.to_string())?;
    connection.execute("VACUUM INTO ?1", [partial.to_string_lossy().as_ref()]).map_err(|e| e.to_string())?;
    std::fs::rename(&partial, &copy).map_err(|e| e.to_string())?;
    drop_older(database, &copy);
    Ok(copy)
}

#[cfg(test)]
mod tests;
