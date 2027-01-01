//! Truncates the webview's localStorage write-ahead log at launch (RUNTIME-27).
//!
//! WebKit keeps `localstorage.sqlite3` in WAL mode and never checkpoints it while
//! a webview lives, and quitting does not do it either: the log was measured at
//! several GB for a few MB of data. This runs BEFORE any webview exists, so
//! nobody of ours has the database open yet.
//!
//! The rules, in order of importance:
//! - a database somebody else holds open is left alone (SQLite's own exclusive
//!   lock decides, so it covers any process);
//! - the three files are cloned first and put back if anything does not add up;
//! - no failure here ever stops the launch.
//!
//! No Tauri in this file: the launch wiring is in `webview_wal_boot.rs`.

use rusqlite::config::DbConfig;
use rusqlite::{Connection, ErrorCode, OpenFlags};
use std::ffi::{CString, OsString};
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

pub const DATABASE_NAME: &str = "localstorage.sqlite3";
const COPY_DIR: &str = "wal-guard-copy";
const UNRESTORED_DIR: &str = "wal-guard-unrestored";

#[derive(Debug, PartialEq)]
pub enum Outcome {
    /// The log is within the limit: nothing was opened.
    UnderLimit,
    /// Somebody else has the database open: nothing was touched.
    InUse,
    /// The log was emptied and the content verified.
    Truncated { wal_bytes: u64 },
    /// The database could not be handled; its files are the ones it had before.
    LeftAsBefore(String),
}

/// Every localStorage database below a WebKit `WebsiteData/Default` folder,
/// which nests them as `<origin>/<origin>/LocalStorage/`.
pub fn find_databases(root: &Path) -> Vec<PathBuf> {
    fn walk(dir: &Path, depth: u8, found: &mut Vec<PathBuf>) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() && depth > 0 {
                walk(&entry.path(), depth - 1, found);
            } else if kind.is_file() && entry.file_name() == DATABASE_NAME {
                found.push(entry.path());
            }
        }
    }
    let mut found = Vec::new();
    walk(root, 3, &mut found);
    found
}

fn sibling(db: &Path, suffix: &str) -> PathBuf {
    let mut name: OsString = db.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

/// `clonefile(2)`: an instant copy that takes no space on APFS, and that opens no
/// descriptor. Closing a descriptor of the database would drop the POSIX locks
/// SQLite holds on it in this process, which `std::fs::copy` would do.
fn clone_file(from: &Path, to: &Path) -> io::Result<()> {
    let from = CString::new(from.as_os_str().as_bytes())?;
    let to = CString::new(to.as_os_str().as_bytes())?;
    // SAFETY: two NUL-terminated paths that outlive the call.
    match unsafe { libc::clonefile(from.as_ptr(), to.as_ptr(), 0) } {
        0 => Ok(()),
        _ => Err(io::Error::last_os_error()),
    }
}

struct SafetyCopy {
    dir: PathBuf,
    db: PathBuf,
}

/// The WAL goes back FIRST: replaying the old log over an already checkpointed
/// database gives the same content, so an interrupted restore loses nothing.
const RESTORE_ORDER: [&str; 3] = ["-wal", "", "-shm"];

impl SafetyCopy {
    fn take(db: &Path) -> io::Result<Self> {
        let dir = db.with_file_name(COPY_DIR);
        // A leftover is from a launch killed mid-checkpoint, which SQLite survives:
        // the originals are good. A failed RESTORE is renamed away, never reused.
        if dir.exists() {
            std::fs::remove_dir_all(&dir)?;
        }
        std::fs::create_dir(&dir)?;
        let copy = SafetyCopy { dir, db: db.to_path_buf() };
        for suffix in RESTORE_ORDER {
            let original = sibling(db, suffix);
            if original.exists() {
                clone_file(&original, &copy.dir.join(format!("{DATABASE_NAME}{suffix}")))?;
            }
        }
        Ok(copy)
    }

    fn restore(&self) -> io::Result<()> {
        for suffix in RESTORE_ORDER {
            let saved = self.dir.join(format!("{DATABASE_NAME}{suffix}"));
            if !saved.exists() {
                continue;
            }
            // Clone beside, then rename: each file is replaced in one step and the
            // copy stays whole until all of them are back.
            let staged = sibling(&self.db, &format!("{suffix}.restoring"));
            let _ = std::fs::remove_file(&staged);
            clone_file(&saved, &staged)?;
            std::fs::rename(&staged, sibling(&self.db, suffix))?;
        }
        Ok(())
    }

    fn discard(self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }

    /// Restoring failed: the copy is now the only good one, so it is kept aside.
    fn keep(self) -> PathBuf {
        let mut aside = self.db.with_file_name(UNRESTORED_DIR);
        let mut n = 1;
        while aside.exists() {
            n += 1;
            aside = self.db.with_file_name(format!("{UNRESTORED_DIR}-{n}"));
        }
        match std::fs::rename(&self.dir, &aside) {
            Ok(()) => aside,
            Err(_) => self.dir,
        }
    }
}

/// Opens the database and takes SQLite's exclusive lock, which any other open
/// connection of any process refuses. Closing never checkpoints on its own.
fn open_alone(db: &Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
    conn.busy_timeout(std::time::Duration::ZERO)?;
    conn.pragma_update(None, "locking_mode", "EXCLUSIVE")?;
    conn.query_row("SELECT count(*) FROM sqlite_master", [], |r| r.get::<_, i64>(0))?;
    Ok(conn)
}

/// Every key with its value, as WebKit stores them.
fn items(conn: &Connection) -> rusqlite::Result<Vec<(String, rusqlite::types::Value)>> {
    let mut statement = conn.prepare("SELECT key, value FROM ItemTable ORDER BY key")?;
    let rows = statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
    rows.collect()
}

fn checkpoint_and_verify(conn: &Connection) -> Result<(), String> {
    let text = |e: rusqlite::Error| e.to_string();
    let before = items(conn).map_err(text)?;
    let busy: i64 = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0)).map_err(text)?;
    if busy != 0 {
        return Err("the checkpoint did not complete".into());
    }
    let verdict: String = conn.query_row("PRAGMA integrity_check", [], |r| r.get(0)).map_err(text)?;
    if verdict != "ok" {
        return Err(format!("integrity check: {verdict}"));
    }
    if items(conn).map_err(text)? != before {
        return Err("the stored items changed".into());
    }
    Ok(())
}

/// Empties the WAL of `db` when it is larger than `limit_bytes`.
pub fn guard_database(db: &Path, limit_bytes: u64) -> Outcome {
    let wal = sibling(db, "-wal");
    let wal_bytes = std::fs::metadata(&wal).map(|m| m.len()).unwrap_or(0);
    if wal_bytes <= limit_bytes {
        return Outcome::UnderLimit;
    }
    let conn = match open_alone(db) {
        Ok(conn) => conn,
        Err(rusqlite::Error::SqliteFailure(e, _))
            if matches!(e.code, ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) =>
        {
            return Outcome::InUse
        }
        Err(e) => return Outcome::LeftAsBefore(format!("cannot open: {e}")),
    };
    // Cloned with the lock held, so no writer can change a file halfway.
    let copy = match SafetyCopy::take(db) {
        Ok(copy) => copy,
        Err(e) => return Outcome::LeftAsBefore(format!("no safety copy: {e}")),
    };
    let verdict = checkpoint_and_verify(&conn);
    // Closed before any restore: the connection must not write over the old files.
    drop(conn);
    match verdict {
        Ok(()) => {
            copy.discard();
            Outcome::Truncated { wal_bytes }
        }
        Err(reason) => match copy.restore() {
            Ok(()) => {
                copy.discard();
                Outcome::LeftAsBefore(reason)
            }
            Err(e) => {
                let kept = copy.keep();
                Outcome::LeftAsBefore(format!("{reason}; restore failed ({e}), copy kept in {}", kept.display()))
            }
        },
    }
}

#[cfg(test)]
#[path = "webview_wal_tests.rs"]
mod tests;
