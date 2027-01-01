//! @covers RUNTIME-27
//! Real databases on disk, shaped as WebKit's, with a WAL left uncheckpointed.

use super::*;
use std::io::{BufRead, Write};

const LIMIT: u64 = 256 * 1024;

struct Fixture(PathBuf);

impl Fixture {
    /// 40 keys rewritten 20 times each: little data, a long log.
    fn new(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!("webview-wal-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("origin/origin/LocalStorage")).unwrap();
        let fixture = Fixture(root);
        let conn = Connection::open(fixture.db()).unwrap();
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
             CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB NOT NULL ON CONFLICT FAIL);",
        )
        .unwrap();
        for round in 0..20u8 {
            for key in 0..40 {
                conn.execute("INSERT INTO ItemTable VALUES (?1, ?2)", (format!("key-{key}"), vec![round; 3000]))
                    .unwrap();
            }
        }
        fixture
    }

    fn db(&self) -> PathBuf {
        self.0.join("origin/origin/LocalStorage").join(DATABASE_NAME)
    }

    fn wal_len(&self) -> u64 {
        std::fs::metadata(sibling(&self.db(), "-wal")).map(|m| m.len()).unwrap_or(0)
    }

    /// The bytes that carry data: the database and its log.
    fn bytes(&self) -> (Vec<u8>, Vec<u8>) {
        (std::fs::read(self.db()).unwrap(), std::fs::read(sibling(&self.db(), "-wal")).unwrap())
    }

    fn leftovers(&self) -> Vec<String> {
        let names = std::fs::read_dir(self.db().parent().unwrap()).unwrap();
        names
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| !["", "-wal", "-shm"].iter().any(|s| *n == format!("{DATABASE_NAME}{s}")))
            .collect()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn read_back(db: &Path) -> (Vec<(String, rusqlite::types::Value)>, String) {
    let conn = Connection::open(db).unwrap();
    let verdict = conn.query_row("PRAGMA integrity_check", [], |r| r.get(0)).unwrap();
    (items(&conn).unwrap(), verdict)
}

#[test]
fn a_log_over_the_limit_is_emptied_and_every_item_stays() {
    let f = Fixture::new("over");
    assert!(f.wal_len() > LIMIT, "fixture log is only {} bytes", f.wal_len());
    // Read from a clone, so reading does not checkpoint the fixture.
    let twin = f.0.join("twin");
    std::fs::create_dir(&twin).unwrap();
    for suffix in ["", "-wal"] {
        clone_file(&sibling(&f.db(), suffix), &twin.join(format!("{DATABASE_NAME}{suffix}"))).unwrap();
    }
    let (before, _) = read_back(&twin.join(DATABASE_NAME));
    assert_eq!(before.len(), 40);

    assert_eq!(find_databases(&f.0).into_iter().filter(|p| !p.starts_with(&twin)).collect::<Vec<_>>(), [f.db()]);
    let wal_bytes = f.wal_len();
    assert_eq!(guard_database(&f.db(), LIMIT), Outcome::Truncated { wal_bytes });

    assert_eq!(f.wal_len(), 0);
    assert_eq!(f.leftovers(), Vec::<String>::new());
    assert_eq!(read_back(&f.db()), (before, "ok".to_string()));
}

#[test]
fn a_log_within_the_limit_is_not_touched() {
    let f = Fixture::new("under");
    let before = f.bytes();
    assert_eq!(guard_database(&f.db(), f.wal_len()), Outcome::UnderLimit);
    assert!(f.bytes() == before);
    assert_eq!(f.leftovers(), Vec::<String>::new());
}

#[test]
fn a_file_that_is_no_database_stays_as_it_was() {
    let f = Fixture::new("garbage");
    std::fs::write(f.db(), vec![0x5a; 8192]).unwrap();
    std::fs::write(sibling(&f.db(), "-wal"), vec![0xa5; LIMIT as usize + 1]).unwrap();
    let before = f.bytes();
    let outcome = guard_database(&f.db(), LIMIT);
    assert!(matches!(outcome, Outcome::LeftAsBefore(_)), "{outcome:?}");
    assert!(f.bytes() == before);
    assert_eq!(f.leftovers(), Vec::<String>::new());
}

/// Damage that only shows AFTER the checkpoint has rewritten the database: the
/// case where putting the files back is what saves them.
#[test]
fn a_damaged_database_gets_its_original_files_back() {
    let f = Fixture::new("damaged");
    {
        let conn = Connection::open(f.db()).unwrap();
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true).unwrap();
        conn.execute_batch(
            "PRAGMA wal_autocheckpoint=0; CREATE TABLE other (x BLOB);
             INSERT INTO other VALUES (zeroblob(40000)); PRAGMA wal_checkpoint(TRUNCATE);",
        )
        .unwrap();
        // A page of `other` that lives only in the database file, then a long log
        // that never rewrites it.
        let root: i64 = conn.query_row("SELECT rootpage FROM sqlite_master WHERE name='other'", [], |r| r.get(0)).unwrap();
        for round in 0..200u8 {
            conn.execute("INSERT INTO ItemTable VALUES ('key-0', ?1)", [vec![round; 3000]]).unwrap();
        }
        drop(conn);
        let mut bytes = std::fs::read(f.db()).unwrap();
        let start = (root as usize - 1) * 4096;
        bytes[start..start + 4096].fill(0x5a);
        std::fs::write(f.db(), bytes).unwrap();
    }
    assert!(f.wal_len() > LIMIT);
    let before = f.bytes();

    let outcome = guard_database(&f.db(), LIMIT);

    assert!(matches!(outcome, Outcome::LeftAsBefore(_)), "{outcome:?}");
    assert!(f.bytes() == before, "the files are not the ones it had");
    assert_eq!(f.leftovers(), Vec::<String>::new());
}

/// Another instance, played by a real second process holding the database open.
#[test]
fn a_database_another_process_has_open_is_not_touched() {
    let f = Fixture::new("in-use");
    let mut other = std::process::Command::new("/usr/bin/sqlite3")
        .arg(f.db())
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = other.stdin.take().unwrap();
    writeln!(input, "SELECT count(*) FROM ItemTable;").unwrap();
    let mut answer = String::new();
    std::io::BufReader::new(other.stdout.take().unwrap()).read_line(&mut answer).unwrap();
    assert_eq!(answer.trim(), "40");
    let before = f.bytes();

    let outcome = guard_database(&f.db(), LIMIT);
    let after = f.bytes();
    let leftovers = f.leftovers();
    other.kill().unwrap();
    other.wait().unwrap();

    assert_eq!(outcome, Outcome::InUse);
    assert!(after == before);
    assert_eq!(leftovers, Vec::<String>::new());
}
