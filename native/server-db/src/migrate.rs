//! The migration runner of `server/db.ts`.
//!
//! The registry is keyed by FILE NAME; `version` (the leading number) only
//! orders. Each migration, its step and its registry row are one transaction.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

use rusqlite::types::{Value, ValueRef};
use rusqlite::{params, Connection, Row};

use crate::{js, split_sql, steps, Env, Result};

/// The text is part of the schema (`sqlite_master`): byte-identical to Bun's.
const REGISTRY_DDL: &str = "
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER NOT NULL,
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  ";

static EMBEDDED: &[(&str, &str)] = include!(concat!(env!("OUT_DIR"), "/migrations.rs"));

/// The migrations baked into the crate, as `(file name, SQL)`.
pub fn embedded_migrations() -> &'static [(&'static str, &'static str)] {
    EMBEDDED
}

/// The SQL of one baked migration, by file name: what a test builds its tables from.
///
/// # Panics
/// When the binary carries no migration of that name.
pub fn migration(name: &str) -> &'static str {
    EMBEDDED.iter().find(|(known, _)| *known == name).unwrap_or_else(|| panic!("no migration {name}")).1
}

/// The migrations of `dir` that this binary does not carry: a checkout ahead of
/// it. A folder that is not there holds none.
pub fn unknown_migrations(dir: &Path) -> std::io::Result<Vec<String>> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut unknown = Vec::new();
    for entry in entries {
        let Ok(name) = entry?.file_name().into_string() else { continue };
        if version_of(&name).is_some() && !EMBEDDED.iter().any(|(known, _)| *known == name) {
            unknown.push(name);
        }
    }
    unknown.sort();
    Ok(unknown)
}

/// Where the migrations are read from.
#[derive(Debug, Clone, Default)]
pub enum MigrationSource {
    /// The files baked into the binary.
    #[default]
    Embedded,
    /// A folder of `.sql` files; the embedded ones if it does not exist.
    Dir(PathBuf),
}

struct Migration {
    version: i64,
    name: String,
    /// `None`: read from disk only when about to run.
    sql: Option<&'static str>,
}

/// The leading number of a name matching `^\d+-.+\.sql$`.
fn version_of(name: &str) -> Option<i64> {
    let (number, rest) = name.split_once('-')?;
    let slug = rest.strip_suffix(".sql")?;
    if number.is_empty() || slug.is_empty() || !number.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    number.parse().ok()
}

fn resolve(source: &MigrationSource, env: &dyn Env) -> Result<Vec<Migration>> {
    let mut list = Vec::new();
    match source {
        MigrationSource::Dir(dir) if dir.exists() => {
            for entry in std::fs::read_dir(dir)? {
                let Ok(name) = entry?.file_name().into_string() else {
                    continue;
                };
                if let Some(version) = version_of(&name) {
                    list.push(Migration {
                        version,
                        name,
                        sql: None,
                    });
                }
            }
        }
        _ => {
            if let MigrationSource::Dir(dir) = source {
                env.log(&format!(
                    "[DB] Migrations dir absent ({}), using {} embedded migration(s)",
                    dir.display(),
                    EMBEDDED.len()
                ));
            }
            list.extend(EMBEDDED.iter().filter_map(|(name, sql)| {
                Some(Migration {
                    version: version_of(name)?,
                    name: (*name).to_owned(),
                    sql: Some(sql),
                })
            }));
        }
    }
    list.sort_by(|a, b| (a.version, &a.name).cmp(&(b.version, &b.name)));
    Ok(list)
}

/// `db.transaction(f)()`: nothing of `f` stays if it fails.
pub(crate) fn transaction<T>(db: &Connection, f: impl FnOnce() -> Result<T>) -> Result<T> {
    let nested = !db.is_autocommit();
    db.execute_batch(if nested {
        "SAVEPOINT topics_tx"
    } else {
        "BEGIN"
    })?;
    // Rolls back on an early return and on a panic too.
    struct Guard<'a>(&'a Connection, bool, bool);
    impl Drop for Guard<'_> {
        fn drop(&mut self) {
            if !self.2 {
                // SQLite may have rolled back on its own (disk full).
                let _ = self.0.execute_batch(if self.1 {
                    "ROLLBACK TO topics_tx; RELEASE topics_tx"
                } else {
                    "ROLLBACK"
                });
            }
        }
    }
    let mut guard = Guard(db, nested, false);
    let out = f()?;
    db.execute_batch(if nested {
        "RELEASE topics_tx"
    } else {
        "COMMIT"
    })?;
    guard.2 = true;
    Ok(out)
}

/// One statement, stepped to the end: `db.run` accepts one that returns rows.
pub(crate) fn run_statement(db: &Connection, sql: &str) -> Result<()> {
    let mut statement = db.prepare(sql)?;
    let mut rows = statement.raw_query();
    while rows.next()?.is_some() {}
    Ok(())
}

/// A cell as `bun:sqlite` hands it over: text that is not UTF-8 gets U+FFFD in
/// place of the bad bytes. `Row::get` panics on it.
pub(crate) fn cell(row: &Row, index: usize) -> rusqlite::Result<Value> {
    Ok(match row.get_ref(index)? {
        ValueRef::Text(t) => Value::Text(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => Value::Integer(i),
        ValueRef::Real(f) => Value::Real(f),
        ValueRef::Blob(b) => Value::Blob(b.to_vec()),
    })
}

fn column(db: &Connection, sql: &str) -> Result<Vec<Value>> {
    let mut statement = db.prepare(sql)?;
    let rows = statement.query_map([], |r| cell(r, 0))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// Turns a registry born with `version` as primary key into the one keyed by
/// name, translating the historical stems into file names first.
fn registry_by_name(db: &Connection, migrations: &[Migration], env: &dyn Env) -> Result<()> {
    let mut columns = db.prepare("PRAGMA table_info(schema_migrations)")?;
    let columns: Vec<(String, i64)> = columns
        .query_map([], |r| Ok((r.get("name")?, r.get("pk")?)))?
        .collect::<rusqlite::Result<_>>()?;
    if columns.is_empty() || columns.iter().any(|(n, pk)| *pk == 1 && n == "name") {
        return Ok(());
    }

    let mut file_of = BTreeMap::new();
    for m in migrations {
        file_of.entry(m.version).or_insert(m.name.as_str());
    }

    transaction(db, || {
        let mut statement = db.prepare("SELECT version, name FROM schema_migrations")?;
        let rows: Vec<(Value, Value)> = statement
            .query_map([], |r| Ok((cell(r, 0)?, cell(r, 1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        drop(statement);
        let mut normalized = 0;
        for (version, name) in &rows {
            let file = match version {
                Value::Integer(v) => file_of.get(v),
                Value::Real(r) if r.fract() == 0.0 => file_of.get(&(*r as i64)),
                _ => None,
            };
            let Some(file) = file else { continue };
            if matches!(name, Value::Text(n) if n == file) {
                continue;
            }
            db.execute(
                "UPDATE schema_migrations SET name = ? WHERE version = ?",
                params![file, version],
            )?;
            normalized += 1;
        }

        db.execute_batch("ALTER TABLE schema_migrations RENAME TO schema_migrations_old")?;
        run_statement(db, REGISTRY_DDL)?;
        db.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) \
             SELECT version, name, applied_at FROM schema_migrations_old ORDER BY version",
            [],
        )?;
        db.execute_batch("DROP TABLE schema_migrations_old")?;
        env.log(&format!(
            "[DB] Migration registry converted to the name key ({} row(s), {normalized} historical name(s) normalized)",
            rows.len()
        ));
        Ok(())
    })
}

const RECORD: &str =
    "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)";

fn now_iso(env: &dyn Env) -> String {
    js::iso_from_millis(env.now_ms()).unwrap_or_default()
}

/// Runs the pending migrations, in (number, name) order.
pub fn run_migrations(db: &Connection, source: &MigrationSource, env: &dyn Env) -> Result<()> {
    let migrations = resolve(source, env)?;
    if migrations.is_empty() {
        env.warn("[DB] No migrations found");
        return Ok(());
    }

    run_statement(db, REGISTRY_DDL)?;
    registry_by_name(db, &migrations, env)?;

    let mut applied: HashSet<String> = column(db, "SELECT name FROM schema_migrations")?
        .iter()
        .map(js::to_string)
        .collect();
    let mut applied_five = column(db, "SELECT version FROM schema_migrations")?
        .iter()
        .any(|v| matches!(v, Value::Integer(5)) || matches!(v, Value::Real(r) if *r == 5.0));

    // Tables but an empty registry: 001-008 ran before they were tracked.
    if applied.is_empty() {
        let backfill = || -> Result<()> {
            let tables = column(db, "SELECT name FROM sqlite_master WHERE type='table'")?;
            if tables.contains(&Value::Text("messages".into())) {
                for m in migrations.iter().take_while(|m| m.version <= 8) {
                    db.execute(RECORD, params![m.version, m.name, now_iso(env)])?;
                    applied.insert(m.name.clone());
                    applied_five |= m.version == 5;
                }
                env.log(&format!(
                    "[DB] Backfilled schema_migrations for {} previously-applied migration(s)",
                    applied.len()
                ));
            }
            Ok(())
        };
        if let Err(e) = { backfill }() {
            env.warn(&format!(
                "[DB] schema_migrations backfill failed, old migrations may be applied again: {e}"
            ));
        }
    }

    // A shared number is expected only for the 14-digit timestamp prefixes.
    let mut by_number: BTreeMap<i64, Vec<&str>> = BTreeMap::new();
    for m in &migrations {
        if m.name.find('-') != Some(14) {
            by_number.entry(m.version).or_default().push(&m.name);
        }
    }
    for (version, files) in by_number.iter().filter(|(_, f)| f.len() > 1) {
        env.warn(&format!(
            "[DB] Migration number {version} shared by {} files ({}), all applied in this order",
            files.len(),
            files.join(", ")
        ));
    }

    let dir = match source {
        MigrationSource::Dir(dir) => dir.as_path(),
        MigrationSource::Embedded => Path::new(""),
    };
    let mut ran = 0;
    for m in &migrations {
        if applied.contains(&m.name) {
            continue;
        }
        let sql = match m.sql {
            Some(sql) => sql.into(),
            None => String::from_utf8_lossy(&std::fs::read(dir.join(&m.name))?).into_owned(),
        };
        env.log(&format!("[DB] Running migration {}...", m.name));
        let result = transaction(db, || {
            for statement in split_sql(&sql) {
                run_statement(db, statement)?;
            }
            steps::run(&m.name, db, env)?;
            db.execute(
                "DELETE FROM schema_migrations WHERE version = ? AND name NOT LIKE '%.sql'",
                [m.version],
            )?;
            db.execute(RECORD, params![m.version, m.name, now_iso(env)])?;
            Ok(())
        });
        if let Err(e) = result {
            env.warn(&format!(
                "[DB] Migration {} failed; rolled back and not recorded. \
                 See docs/backup-pre-migration-policy.md before retrying: {e}",
                m.name
            ));
            return Err(e);
        }
        ran += 1;
        env.log(&format!("[DB] Migration {} applied successfully", m.name));
    }

    if ran == 0 {
        env.log("[DB] All migrations up to date");
        return Ok(());
    }
    env.log(&format!("[DB] Applied {ran} migration(s)"));
    if !applied_five {
        backfill_parent_ids(db, env)?;
    }
    Ok(())
}

/// Chains the messages of each session by `sort_order`, after migration 005.
fn backfill_parent_ids(db: &Connection, env: &dyn Env) -> Result<()> {
    let sessions = column(db, "SELECT DISTINCT session_key FROM messages")?;
    if sessions.is_empty() {
        return Ok(());
    }
    env.log(&format!(
        "[DB] Backfilling parent_id for {} session(s)...",
        sessions.len()
    ));
    transaction(db, || {
        let mut select =
            db.prepare("SELECT id FROM messages WHERE session_key = ? ORDER BY sort_order ASC")?;
        let mut update = db.prepare("UPDATE messages SET parent_id = ? WHERE id = ?")?;
        for session in &sessions {
            let ids: Vec<Value> = select
                .query_map([session], |r| cell(r, 0))?
                .collect::<rusqlite::Result<_>>()?;
            for pair in ids.windows(2) {
                update.execute(params![pair[0], pair[1]])?;
            }
        }
        Ok(())
    })?;
    env.log("[DB] Backfill complete");
    Ok(())
}
