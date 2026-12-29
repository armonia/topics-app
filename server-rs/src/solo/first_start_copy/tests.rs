use super::*;

fn folder(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("first-start-copy-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("folder");
    dir
}

fn rows(path: &Path) -> i64 {
    Connection::open(path).expect("open").query_row("SELECT COUNT(*) FROM t", [], |r| r.get(0)).expect("count")
}

/// @covers RUSTSRV-13
#[test]
fn the_database_is_copied_once_with_what_is_still_in_its_log() {
    let dir = folder("once");
    let database = dir.join("topics.db");
    let held = Connection::open(&database).expect("open");
    held.execute_batch("PRAGMA journal_mode = WAL; CREATE TABLE t(a); INSERT INTO t VALUES (1), (2);").expect("write");

    let copy = keep(&database).expect("copy").expect("a copy");
    let name = copy.file_name().expect("name").to_string_lossy().into_owned();
    assert!(name.starts_with("topics.db.before-rust-2") && !name.contains(':'), "{name}");
    assert_eq!(rows(&copy), 2);

    held.execute("INSERT INTO t VALUES (3)", []).expect("write");
    assert_eq!(keep(&database).expect("again"), None);
    assert_eq!(rows(&copy), 2);
    let _ = std::fs::remove_dir_all(dir);
}

/// @covers RUSTSRV-13
#[test]
fn a_new_copy_takes_the_place_of_the_older_one() {
    let dir = folder("one");
    let database = dir.join("topics.db");
    Connection::open(&database).expect("open").execute_batch("CREATE TABLE t(a)").expect("write");
    let older = dir.join("topics.db.before-rust-2026-01-01T00-00-00.000Z");
    std::fs::write(&older, "older").expect("older");
    let other = dir.join("topics.db.backup");
    std::fs::write(&other, "not ours").expect("other");

    let copy = keep(&database).expect("copy").expect("a copy");
    assert!(copy.exists() && !older.exists() && other.exists() && database.exists());
    let _ = std::fs::remove_dir_all(dir);
}

/// @covers RUSTSRV-13
#[test]
fn a_new_install_has_nothing_to_copy_and_never_copies_later() {
    let dir = folder("new");
    let database = dir.join("data").join("topics.db");
    assert_eq!(keep(&database).expect("nothing"), None);
    Connection::open(&database).expect("open").execute_batch("CREATE TABLE t(a)").expect("write");
    assert_eq!(keep(&database).expect("still nothing"), None);
    let _ = std::fs::remove_dir_all(dir);
}

/// @covers RUSTSRV-13
#[test]
fn a_copy_that_fails_is_tried_again() {
    let dir = folder("broken");
    let database = dir.join("topics.db");
    std::fs::write(&database, "not a database, and long enough to be read as a header ".repeat(20)).expect("write");
    assert!(keep(&database).is_err());
    assert!(!dir.join(MARKER).exists());
    let _ = std::fs::remove_dir_all(dir);
}
