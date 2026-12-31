//! The write fence of a primary switch (`setDatabaseReadOnly` of `scripts/lib/db/db.ts`).
//!
//! Bun has one handle and sets `query_only` on it. This server writes through
//! many connections, some opened on the spot, so the refusal sits in SQLite
//! itself: every connection opened after [`arm`] gets a commit hook that rolls
//! back a write to a fenced FILE. Reads are untouched, and so is every other file.

use std::collections::HashSet;
use std::ffi::{c_char, c_int, c_void, CStr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, Once};

use rusqlite::ffi;

static ANY: AtomicBool = AtomicBool::new(false);
static FENCED: Mutex<Option<HashSet<PathBuf>>> = Mutex::new(None);

fn fenced() -> MutexGuard<'static, Option<HashSet<PathBuf>>> {
    FENCED.lock().unwrap_or_else(|p| p.into_inner())
}

fn same_file(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// Called before the first connection of the process is opened; calling again
/// does nothing.
pub fn arm() {
    static ARMED: Once = Once::new();
    // SAFETY: `on_open` has the signature SQLite calls and lives for the process.
    ARMED.call_once(|| unsafe {
        if let Err(error) = rusqlite::auto_extension::register_auto_extension(on_open) {
            eprintln!("[primary] the write fence could not be armed: {error}");
        }
    });
}

/// Fences or frees the database file.
pub fn set(path: &Path, on: bool) {
    let mut files = fenced();
    let files = files.get_or_insert_with(HashSet::new);
    if on {
        files.insert(same_file(path));
    } else {
        files.remove(&same_file(path));
    }
    ANY.store(!files.is_empty(), Ordering::SeqCst);
}

/// Whether `error` is a commit the fence refused.
pub fn refused(error: &rusqlite::Error) -> bool {
    matches!(error, rusqlite::Error::SqliteFailure(e, _) if e.extended_code.get() == ffi::SQLITE_CONSTRAINT_COMMITHOOK)
}

unsafe extern "C" fn on_open(db: *mut ffi::sqlite3, _error: *mut *mut c_char, _api: *const ffi::sqlite3_api_routines) -> c_int {
    // SAFETY: `db` is the connection being opened; the hook gets it back and only reads its name.
    unsafe { ffi::sqlite3_commit_hook(db, Some(on_commit), db.cast()) };
    ffi::SQLITE_OK
}

/// Non-zero turns the commit into a rollback.
unsafe extern "C" fn on_commit(db: *mut c_void) -> c_int {
    if !ANY.load(Ordering::SeqCst) {
        return 0;
    }
    // SAFETY: `db` is the live connection that is committing; the name it returns lives as long.
    let name = unsafe {
        let name = ffi::sqlite3_db_filename(db.cast(), c"main".as_ptr());
        if name.is_null() {
            return 0;
        }
        CStr::from_ptr(name).to_string_lossy().into_owned()
    };
    if name.is_empty() {
        return 0;
    }
    let file = same_file(Path::new(&name));
    c_int::from(fenced().as_ref().is_some_and(|files| files.contains(&file)))
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;

    use super::*;

    /// @covers RUSTSRV-18
    #[test]
    fn a_fenced_file_refuses_a_commit_of_a_connection_already_open_and_no_other_file() {
        arm();
        let dir = std::env::temp_dir().join(format!("write-fence-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let [fenced, other] = ["a.db", "b.db"].map(|name| {
            let db = Connection::open(dir.join(name)).unwrap();
            db.execute_batch("PRAGMA journal_mode = WAL; DROP TABLE IF EXISTS t; CREATE TABLE t (v INTEGER)").unwrap();
            db
        });
        let write = |db: &Connection| db.execute("INSERT INTO t VALUES (1)", []);

        set(&dir.join("a.db"), true);
        assert!(refused(&write(&fenced).unwrap_err()));
        write(&other).unwrap();
        // Reading and the copy a switch ships still work.
        let rows: i64 = fenced.query_row("SELECT COUNT(*) FROM t", [], |r| r.get(0)).unwrap();
        assert_eq!(rows, 0);
        fenced.execute("VACUUM INTO ?1", [dir.join("copy.db").to_string_lossy()]).unwrap();

        set(&dir.join("a.db"), false);
        write(&fenced).unwrap();
        // Windows does not remove a file a connection still holds open.
        drop([fenced, other]);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
