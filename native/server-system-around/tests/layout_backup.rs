//! The copy of the saved layout on disk, the only way back after a bad write.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_system_around::housekeeping::ui_state::{snapshot, RETENTION};

fn home(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("topics-layout-backup-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn database() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT, payload_version INTEGER, server_seq INTEGER, updated_at TEXT);
         INSERT INTO ui_state VALUES ('pane-store-v2', '{\"openChatTopicIds\":[\"a\"]}', 2, 99, '2026-01-01 00:00:00'), ('settings', '{}', NULL, NULL, 'x');",
    )
    .unwrap();
    db
}

fn names(home: &Path) -> Vec<String> {
    let mut all: Vec<String> = std::fs::read_dir(home.join("ui-state-backups")).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    all.sort();
    all
}

/// @covers RUNTIME-14
#[test]
fn layout_copy_holds_every_row_and_only_its_owner_reads_it() {
    let home = home("whole");
    let path = snapshot(&database(), &home, 1_767_323_045_007).unwrap();

    // One file, and no half-written one beside it.
    assert_eq!(names(&home), ["2026-01-02T03-04-05-007Z.json"]);
    let copy: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(
        copy,
        json!({ "at": "2026-01-02T03:04:05.007Z", "rows": [
            { "key": "pane-store-v2", "value": "{\"openChatTopicIds\":[\"a\"]}", "payload_version": 2, "server_seq": 99, "updated_at": "2026-01-01 00:00:00" },
            { "key": "settings", "value": "{}", "payload_version": null, "server_seq": null, "updated_at": "x" },
        ] })
    );
    #[cfg(unix)]
    assert_eq!(std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(&path).unwrap().permissions()) & 0o777, 0o600);
    std::fs::remove_dir_all(home).unwrap();
}

/// @covers RUNTIME-14
#[test]
fn layout_copies_kept_are_the_newest_ones() {
    let home = home("kept");
    let dir = home.join("ui-state-backups");
    std::fs::create_dir_all(&dir).unwrap();
    // `copy-00` is the newest: the age is the file's, not its name's.
    for age in 0..RETENTION + 2 {
        let file = std::fs::File::create(dir.join(format!("copy-{age:02}.json"))).unwrap();
        file.set_modified(SystemTime::now() - Duration::from_secs(60 * (age as u64 + 1))).unwrap();
    }
    let db = database();

    let written = snapshot(&db, &home, 1_767_323_045_007).unwrap();

    let mut expected: Vec<String> = (0..RETENTION - 1).map(|age| format!("copy-{age:02}.json")).collect();
    expected.push(written.file_name().unwrap().to_str().unwrap().to_string());
    expected.sort();
    assert_eq!(names(&home), expected);
    assert_eq!(RETENTION, 24);

    // A layout that cannot be read costs no copy.
    db.execute_batch("DROP TABLE ui_state").unwrap();
    assert!(snapshot(&db, &home, 1_767_323_045_008).is_err());
    assert_eq!(names(&home), expected);
    std::fs::remove_dir_all(home).unwrap();
}
