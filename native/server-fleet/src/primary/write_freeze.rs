//! The write lock a server holds while its database must not change: what
//! `PRAGMA query_only` does in Bun, whose one handle is the only writer. Here
//! many connections write, so the lock of the file itself is taken: while it is
//! held no connection of any process commits, and readers go on.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use topics_server_core::rusqlite::{Connection, OpenFlags};

/// How long a write under way has to finish before the freeze gives up.
const WAIT: Duration = Duration::from_secs(30);

#[derive(Default)]
pub struct WriteFreeze {
    held: Mutex<Option<(PathBuf, Connection)>>,
}

impl WriteFreeze {
    fn lock(&self) -> MutexGuard<'_, Option<(PathBuf, Connection)>> {
        self.held.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Takes the write lock of `database` and keeps it. Held already: nothing to do.
    pub fn hold(&self, database: &Path) -> Result<(), String> {
        let mut held = self.lock();
        if held.as_ref().is_some_and(|(path, _)| path == database) {
            return Ok(());
        }
        let db = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX)
            .and_then(|db| {
                db.busy_timeout(WAIT)?;
                db.execute_batch("BEGIN IMMEDIATE")?;
                Ok(db)
            })
            .map_err(|e| format!("the database could not be made read-only: {e}"))?;
        *held = Some((database.to_path_buf(), db));
        Ok(())
    }

    /// Closing the connection rolls its empty transaction back.
    pub fn release(&self) {
        *self.lock() = None;
    }

    pub fn is_held(&self) -> bool {
        self.lock().is_some()
    }
}
