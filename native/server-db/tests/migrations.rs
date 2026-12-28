//! The runner on its own: the whole chain, every starting version, and a
//! migration cut halfway. The comparison with Bun is `parity.test.ts`.

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use topics_server_db::rusqlite::Connection;
use topics_server_db::{embedded_migrations, run_migrations, unknown_migrations, Env, MigrationSource};

struct Quiet;

impl Env for Quiet {
    fn log(&self, _: &str) {}
    fn warn(&self, _: &str) {}
}

struct Folder(PathBuf);

impl Folder {
    fn new() -> Folder {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("server-db-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&path).unwrap();
        Folder(path)
    }

    fn migrations(&self, files: &[(&str, &str)]) -> MigrationSource {
        let dir = self.0.join("migrations");
        std::fs::create_dir_all(&dir).unwrap();
        for (name, sql) in files {
            std::fs::write(dir.join(name), sql).unwrap();
        }
        MigrationSource::Dir(dir)
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn open(path: &Path) -> Connection {
    let db = Connection::open(path).unwrap();
    db.execute_batch("PRAGMA foreign_keys = ON; PRAGMA synchronous = OFF;")
        .unwrap();
    db
}

/// The schema and the names in the registry.
fn state(db: &Connection) -> Vec<String> {
    let mut out = Vec::new();
    for sql in [
        "SELECT type || ' ' || name || ' ' || ifnull(sql, '') FROM sqlite_master ORDER BY 1",
        "SELECT version || ' ' || name FROM schema_migrations ORDER BY 1",
        "SELECT CAST(COUNT(*) AS TEXT) FROM t",
    ] {
        if let Ok(mut statement) = db.prepare(sql) {
            let rows = statement.query_map([], |r| r.get::<_, String>(0)).unwrap();
            out.extend(rows.map(Result::unwrap));
        }
    }
    out
}

#[test]
fn every_starting_version_reaches_the_same_schema() {
    let folder = Folder::new();
    let all = embedded_migrations();
    let mut files: Vec<_> = all.to_vec();
    files.sort_by_key(|(name, _)| {
        let number: u64 = name.split('-').next().unwrap().parse().unwrap();
        (number, *name)
    });

    let chain = folder.0.join("chain.db");
    let source = folder.migrations(&[]);
    let MigrationSource::Dir(dir) = &source else {
        unreachable!()
    };
    let mut snapshots = Vec::new();
    for (i, (name, sql)) in files.iter().enumerate() {
        std::fs::write(dir.join(name), sql).unwrap();
        run_migrations(&open(&chain), &source, &Quiet).unwrap();
        // Every eighth version and the last ones: the parity test takes all.
        if i % 8 == 0 || i + 8 > files.len() {
            let copy = folder.0.join(format!("v{i}.db"));
            std::fs::copy(&chain, &copy).unwrap();
            snapshots.push(copy);
        }
    }

    let fresh = open(&folder.0.join("fresh.db"));
    run_migrations(&fresh, &MigrationSource::Embedded, &Quiet).unwrap();
    let schema = |db: &Connection| {
        let mut s = state(db);
        s.retain(|line| !line.is_empty());
        s
    };
    assert_eq!(schema(&open(&chain)), schema(&fresh));
    for path in snapshots {
        let db = open(&path);
        run_migrations(&db, &MigrationSource::Embedded, &Quiet).unwrap();
        assert_eq!(schema(&db), schema(&fresh), "{}", path.display());
    }
}

const BASE: &str =
    "CREATE TABLE messages (id TEXT, session_key TEXT, sort_order INTEGER, parent_id TEXT);
CREATE TABLE t (n INTEGER PRIMARY KEY);
INSERT INTO t VALUES (1);";

fn pending(name: &str, sql: &str) -> (Folder, MigrationSource, PathBuf) {
    let folder = Folder::new();
    let source = folder.migrations(&[("001-base.sql", BASE)]);
    let path = folder.0.join("db.sqlite");
    run_migrations(&open(&path), &source, &Quiet).unwrap();
    folder.migrations(&[(name, sql)]);
    (folder, source, path)
}

#[test]
fn a_migration_that_fails_leaves_the_file_as_it_was() {
    for (name, sql) in [
        (
            "002-x.sql",
            "ALTER TABLE t ADD COLUMN a; DELETE FROM t; INSERT INTO nowhere VALUES (1);",
        ),
        (
            "002-x.sql",
            "DELETE FROM t; INSERT OR ROLLBACK INTO t VALUES (2), (2); CREATE TABLE later (x);",
        ),
        (
            "20261221180945-board-kickoff-rules.sql",
            "CREATE TABLE half (x);",
        ),
    ] {
        let (_folder, source, path) = pending(name, sql);
        let before = state(&open(&path));
        let db = open(&path);
        assert!(run_migrations(&db, &source, &Quiet).is_err(), "{sql}");
        assert!(db.is_autocommit());
        assert_eq!(state(&db), before, "{sql}");
    }
}

#[test]
fn a_full_disk_leaves_the_file_as_it_was() {
    let grow = "ALTER TABLE t ADD COLUMN a;
WITH RECURSIVE c(x) AS (SELECT 2 UNION ALL SELECT x + 1 FROM c WHERE x < 5000)
INSERT INTO t SELECT x, hex(zeroblob(500)) FROM c;";
    let (_folder, source, path) = pending("002-x.sql", grow);
    let db = open(&path);
    let before = state(&db);
    let pages: i64 = db.query_row("PRAGMA page_count", [], |r| r.get(0)).unwrap();
    db.query_row(
        &format!("PRAGMA max_page_count = {}", pages + 20),
        [],
        |_| Ok(()),
    )
    .unwrap();
    let error = run_migrations(&db, &source, &Quiet).unwrap_err();
    assert!(error.to_string().contains("full"), "{error}");
    assert_eq!(state(&db), before);
}

#[test]
fn a_killed_process_leaves_the_file_before_or_after() {
    let big = "ALTER TABLE t ADD COLUMN a;
WITH RECURSIVE c(x) AS (SELECT 2 UNION ALL SELECT x + 1 FROM c WHERE x < 400000)
INSERT INTO t SELECT x, hex(zeroblob(50)) FROM c;";
    let mut cut = 0;
    for delay in [0, 30, 120] {
        let (folder, source, path) = pending("002-x.sql", big);
        let before = state(&open(&path));
        let MigrationSource::Dir(dir) = &source else {
            unreachable!()
        };
        let mut child = Command::new(env!("CARGO_BIN_EXE_driver_db"))
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let ask = serde_json::json!({ "op": "migrate", "db": path, "dir": dir });
        let mut stdin = child.stdin.take().unwrap();
        writeln!(stdin, "{ask}").unwrap();
        let lines = BufReader::new(child.stderr.take().unwrap()).lines();
        assert!(lines
            .map_while(Result::ok)
            .any(|l| l.contains("Running migration 002")));
        std::thread::sleep(Duration::from_millis(delay));
        child.kill().unwrap();
        child.wait().unwrap();

        let db = open(&path);
        let left = state(&db);
        if !left.iter().any(|l| l == "2 002-x.sql") {
            cut += 1;
            assert_eq!(left, before);
            run_migrations(&db, &source, &Quiet).unwrap();
        }
        let rows: i64 = db
            .query_row("SELECT COUNT(*) FROM t", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, 400_000);
        drop(folder);
    }
    assert!(cut > 0, "no kill landed inside the migration");
}

#[test]
fn only_a_migration_the_binary_does_not_carry_is_unknown() {
    let dir = std::env::temp_dir().join(format!("unknown-migrations-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    assert!(unknown_migrations(&dir).unwrap().is_empty(), "no folder");
    std::fs::create_dir_all(&dir).unwrap();
    let known = embedded_migrations()[0].0;
    for name in [known, "99990101000000-b.sql", "99990101000000-a.sql", "notes.md"] {
        std::fs::write(dir.join(name), "").unwrap();
    }
    assert_eq!(unknown_migrations(&dir).unwrap(), ["99990101000000-a.sql", "99990101000000-b.sql"]);
    let _ = std::fs::remove_dir_all(&dir);
}

/// What a previous program finds after it takes over from a failed one (RUSTSRV-13).
#[test]
fn a_database_ahead_of_the_binary_is_opened_and_left_as_it_is() {
    let folder = Folder::new();
    let db = Connection::open(folder.0.join("topics.db")).unwrap();
    run_migrations(&db, &MigrationSource::Embedded, &Quiet).unwrap();
    let later = "99990101000000-from-a-later-program.sql";
    db.execute_batch(&format!(
        "CREATE TABLE later (id TEXT); ALTER TABLE topics ADD COLUMN later_column TEXT;
         INSERT INTO schema_migrations (version, name, applied_at) VALUES (99990101000000, '{later}', 'now');"
    ))
    .unwrap();
    let count = |sql: &str| db.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
    let applied = count("SELECT COUNT(*) FROM schema_migrations");
    run_migrations(&db, &MigrationSource::Embedded, &Quiet).unwrap();
    assert_eq!(count("SELECT COUNT(*) FROM schema_migrations"), applied);
    assert_eq!(count("SELECT COUNT(*) FROM later"), 0);
}
