//! The handle of `scripts/lib/db/db.ts`: opening, the write fence of a primary switch,
//! the writes owed before closing. The TypeScript module keeps one in a global;
//! here the caller owns it.

use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};

use crate::migrate::{run_migrations, run_statement, MigrationSource};
use crate::{Env, Error, Result};

/// The live DB file name: the one a backup or a replica watches.
pub const LIVE_DB_NAME: &str = "topics.db";
/// What a server that handed the primary over opens instead.
pub const RETIRED_DB_NAME: &str = "topics.retired.db";

/// The DB file under a data folder.
pub fn database_file_path(data_dir: &Path, retired: bool) -> PathBuf {
    data_dir.join(if retired {
        RETIRED_DB_NAME
    } else {
        LIVE_DB_NAME
    })
}

/// The data folder inside the state root. `data_dir_env` is `DATA_DIR`, which
/// wins when set and not empty.
pub fn resolve_data_dir(state_dir: &Path, data_dir_env: Option<&str>) -> PathBuf {
    match data_dir_env {
        Some(dir) if !dir.is_empty() => dir.into(),
        _ => state_dir.join("data"),
    }
}

#[derive(Debug, Clone, Default)]
pub struct OpenOptions {
    /// The resolved data folder ([`resolve_data_dir`]).
    pub data_dir: PathBuf,
    pub migrations: MigrationSource,
    /// Open the retired file name (the marker is read at boot).
    pub retired: bool,
    /// A write fence read from disk before the DB opened; it reaches the handle
    /// with [`Database::apply_fenced_read_only`].
    pub fenced: bool,
}

/// What [`Database::open`] found.
#[derive(Debug, Clone)]
pub struct Opened {
    pub path: PathBuf,
    pub is_new: bool,
}

/// Returned by [`Database::on_before_close`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Unregister(u64);

type Owed = Box<dyn FnOnce(&Connection) -> Result<()> + Send>;

pub struct Database {
    connection: Connection,
    opened: Opened,
    fenced: bool,
    before_close: Vec<(u64, Owed)>,
    next_owed: u64,
}

fn configure(db: &Connection, is_new: bool) -> Result<()> {
    db.busy_timeout(Duration::from_millis(10_000))?;
    // Only takes effect before the first table exists.
    if is_new {
        run_statement(db, "PRAGMA auto_vacuum = INCREMENTAL")?;
    }
    for pragma in [
        "PRAGMA journal_mode = WAL",
        "PRAGMA foreign_keys = ON",
        "PRAGMA synchronous = NORMAL",
        "PRAGMA cache_size = -64000",
    ] {
        run_statement(db, pragma)?;
    }
    Ok(())
}

impl Database {
    /// `initDatabase`: opens or creates the file and runs the pending
    /// migrations. On error nothing stays open and a retry runs them again.
    pub fn open(options: &OpenOptions, env: &dyn Env) -> Result<Database> {
        std::fs::create_dir_all(&options.data_dir)?;
        let path = database_file_path(&options.data_dir, options.retired);
        let is_new = !path.exists();
        // No URI flag: a path is a path.
        let connection = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_CREATE
                | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        configure(&connection, is_new)?;
        run_migrations(&connection, &options.migrations, env)?;
        env.log(&format!(
            "[DB] {} database at {}",
            if is_new {
                "Created new"
            } else {
                "Opened existing"
            },
            path.display()
        ));
        Ok(Database {
            connection,
            opened: Opened { path, is_new },
            fenced: options.fenced,
            before_close: Vec::new(),
            next_owed: 0,
        })
    }

    pub fn connection(&self) -> &Connection {
        &self.connection
    }

    pub fn opened(&self) -> &Opened {
        &self.opened
    }

    /// The write fence: with it on, no statement of this handle writes.
    pub fn set_read_only(&mut self, on: bool) -> Result<()> {
        self.fenced = on;
        run_statement(
            &self.connection,
            if on {
                "PRAGMA query_only = ON"
            } else {
                "PRAGMA query_only = OFF"
            },
        )
    }

    /// End of boot: a fence asked before the DB opened reaches the handle now.
    pub fn apply_fenced_read_only(&mut self) -> Result<()> {
        if self.fenced {
            self.set_read_only(true)?;
        }
        Ok(())
    }

    /// Whether `error` is a write refused by the fence.
    pub fn is_fenced_write_error(&self, error: &Error) -> bool {
        self.fenced
            && matches!(error, Error::Sqlite(rusqlite::Error::SqliteFailure(e, _))
                if e.extended_code.get() == rusqlite::ffi::SQLITE_READONLY)
    }

    /// A write that is only bookkeeping around a request: skipped under the
    /// fence, any other error still comes back.
    pub fn best_effort_write(&self, write: impl FnOnce(&Connection) -> Result<()>) -> Result<()> {
        match write(&self.connection) {
            Err(e) if !self.is_fenced_write_error(&e) => Err(e),
            _ => Ok(()),
        }
    }

    /// Planner statistics for `tasks`, and only for `tasks`.
    pub fn refresh_planner_stats(&self) -> Result<()> {
        // The bundled SQLite is built with STAT4, Bun's is not: a `sqlite_stat4`
        // born here would be a table Bun's file never has.
        let had_stat4: bool = self.connection.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE name = 'sqlite_stat4'",
            [],
            |r| r.get::<_, i64>(0).map(|n| n > 0),
        )?;
        run_statement(&self.connection, "ANALYZE tasks")?;
        if !had_stat4 {
            run_statement(&self.connection, "DROP TABLE IF EXISTS sqlite_stat4")?;
        }
        Ok(())
    }

    /// Registers a write the database is still owed: [`Database::close`] runs it
    /// on the open handle.
    pub fn on_before_close(
        &mut self,
        write: impl FnOnce(&Connection) -> Result<()> + Send + 'static,
    ) -> Unregister {
        self.next_owed += 1;
        self.before_close.push((self.next_owed, Box::new(write)));
        Unregister(self.next_owed)
    }

    pub fn unregister(&mut self, id: Unregister) {
        self.before_close.retain(|(n, _)| *n != id.0);
    }

    /// Runs the owed writes, then closes. One that fails does not stop the rest.
    pub fn close(self, env: &dyn Env) -> Result<()> {
        for (_, write) in self.before_close {
            if let Err(e) = write(&self.connection) {
                env.warn(&format!("[DB] A write owed before close failed: {e}"));
            }
        }
        self.connection.close().map_err(|(_, e)| Error::from(e))?;
        env.log("[DB] Database closed");
        Ok(())
    }
}
