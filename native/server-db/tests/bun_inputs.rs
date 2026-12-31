//! Rows a real file can hold, where the crate has to do what `scripts/lib/db/db.ts`
//! does. Every expected value was read from Bun 1.4.5 on the same file.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};

use topics_server_db::rusqlite::types::Value;
use topics_server_db::rusqlite::Connection;
use topics_server_db::{embedded_migrations, run_migrations, Env, MigrationSource};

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
        let path = std::env::temp_dir().join(format!("server-db-in-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&path).unwrap();
        Folder(path)
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A database holding the migrations that come before the one whose name ends
/// with `next`, with foreign keys off so a test can write any row.
fn before(next: &str) -> (Folder, Connection) {
    let mut files = embedded_migrations().to_vec();
    files.sort_by_key(|(name, _)| {
        let number: u64 = name.split('-').next().unwrap().parse().unwrap();
        (number, *name)
    });
    let stop = files.iter().position(|(n, _)| n.ends_with(next)).unwrap();
    let folder = Folder::new();
    let dir = folder.0.join("migrations");
    std::fs::create_dir_all(&dir).unwrap();
    for (name, sql) in &files[..stop] {
        std::fs::write(dir.join(name), sql).unwrap();
    }
    let db = Connection::open(folder.0.join("db.sqlite")).unwrap();
    db.execute_batch("PRAGMA foreign_keys = OFF; PRAGMA synchronous = OFF;")
        .unwrap();
    run_migrations(&db, &MigrationSource::Dir(dir), &Quiet).unwrap();
    (folder, db)
}

/// The rest of the chain, as the server runs it.
fn upgrade(db: &Connection) -> Result<(), String> {
    db.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
    run_migrations(db, &MigrationSource::Embedded, &Quiet).map_err(|e| e.to_string())
}

fn one(db: &Connection, sql: &str) -> Value {
    db.query_row(sql, [], |r| r.get(0)).unwrap()
}

fn text(s: &str) -> Value {
    Value::Text(s.into())
}

fn message(db: &Connection, id: &str, session_key: &str, order: i64) {
    db.execute_batch(&format!(
        "INSERT INTO messages (id, session_key, role, content, timestamp, sort_order)
         VALUES ({id}, {session_key}, 'user', '', '2020', {order})"
    ))
    .unwrap();
}

/// Bun decodes `61 ff` as `a\u{FFFD}`, which then matches no row: no chaining.
#[test]
fn a_session_key_that_is_not_utf8_does_not_stop_the_upgrade() {
    let (_folder, db) = before("005-message-branching.sql");
    message(&db, "'m1'", "CAST(X'61ff' AS TEXT)", 1);
    message(&db, "'m2'", "CAST(X'61ff' AS TEXT)", 2);
    assert_eq!(upgrade(&db), Ok(()));
    assert_eq!(
        one(&db, "SELECT COUNT(*) FROM messages WHERE parent_id IS NULL"),
        Value::Integer(2)
    );
}

/// The replaced id is written as a parent, and the foreign key refuses it.
#[test]
fn a_message_id_that_is_not_utf8_fails_as_in_bun() {
    let (_folder, db) = before("005-message-branching.sql");
    message(&db, "CAST(X'62ff' AS TEXT)", "'k'", 1);
    message(&db, "'m3'", "'k'", 2);
    assert_eq!(upgrade(&db), Err("FOREIGN KEY constraint failed".into()));
}

fn repriced(db: &Connection, tool_calls: &str) {
    db.execute_batch(&format!(
        "INSERT INTO messages (id, session_key, role, content, timestamp, sort_order,
           cost_cents, cost_cents_before_reprice, tool_calls)
         VALUES ('r', 'r', 'assistant', '', '2020', 1, 3, 9, {tool_calls})"
    ))
    .unwrap();
}

#[test]
fn tool_calls_that_are_not_utf8_are_repriced_with_the_bad_byte_replaced() {
    let (_folder, db) = before("reprice-tool-costs-truncate.sql");
    // [{"costCents":9,"a":"<ff>"}]
    repriced(
        &db,
        "CAST(X'5B7B22636F737443656E7473223A392C2261223A22FF227D5D' AS TEXT)",
    );
    assert_eq!(upgrade(&db), Ok(()));
    assert_eq!(
        one(&db, "SELECT tool_calls FROM messages WHERE id = 'r'"),
        text("[{\"costCents\":3,\"a\":\"\u{FFFD}\"}]")
    );
}

/// `JSON.parse` in Bun has no nesting limit a tool call can hit.
#[test]
fn deeply_nested_tool_calls_are_repriced() {
    let (_folder, db) = before("reprice-tool-costs-truncate.sql");
    for depth in [600, 20_000] {
        let nest = format!("{}{}", "[".repeat(depth), "]".repeat(depth));
        db.execute_batch("DELETE FROM messages").unwrap();
        repriced(&db, &format!("'[{{\"costCents\":9,\"a\":{nest}}}]'"));
        db.execute_batch(
            "DELETE FROM schema_migrations WHERE name LIKE '%reprice-tool-costs-truncate.sql'",
        )
        .unwrap();
        assert_eq!(upgrade(&db), Ok(()));
        assert_eq!(
            one(&db, "SELECT tool_calls FROM messages WHERE id = 'r'"),
            text(&format!("[{{\"costCents\":3,\"a\":{nest}}}]")),
            "{depth}"
        );
    }
}

#[test]
fn a_project_path_that_is_not_utf8_gets_the_board_bun_gives_it() {
    let (_folder, db) = before("board-kickoff-rules.sql");
    db.execute_batch(
        "INSERT INTO projects (id, slug, name, path, created_at, updated_at)
         VALUES ('p', 'topics-app', 'n', CAST(X'2F612FFF' AS TEXT), 1, 1)",
    )
    .unwrap();
    assert_eq!(upgrade(&db), Ok(()));
    // projectIdForPath("/a/\u{FFFD}")
    assert_eq!(
        one(
            &db,
            "SELECT project_id FROM board_settings WHERE kickoff_rules IS NOT NULL"
        ),
        text("\u{FFFD}-xg00")
    );
}

#[test]
fn a_device_name_that_is_not_utf8_is_still_narrowed() {
    let (_folder, db) = before("node-devices-by-traces.sql");
    db.execute_batch(
        "INSERT INTO devices (id, name, token_hash, created_at)
         VALUES ('d', CAST(X'6eff' AS TEXT), 'h', 1)",
    )
    .unwrap();
    assert_eq!(upgrade(&db), Ok(()));
    assert_eq!(one(&db, "SELECT device_id FROM node_devices"), text("d"));
}

#[test]
fn a_registry_name_that_is_not_utf8_is_left_alone() {
    let (_folder, db) = before("chat-tool-limits.sql");
    db.execute_batch("INSERT INTO schema_migrations VALUES (1, CAST(X'ff' AS TEXT), '2020')")
        .unwrap();
    assert_eq!(upgrade(&db), Ok(()));
}

/// A REAL written as text keeps the precision of Bun's SQLite (3.54): the
/// migration keeps a bare number of `tool_calls` through `json(value)`.
#[test]
fn a_real_turned_into_text_by_a_migration_reads_as_in_bun() {
    let (_folder, db) = before("reprice-5-5-history.sql");
    db.execute_batch(
        "INSERT INTO messages (id, session_key, role, content, timestamp, sort_order,
           model, cost_cents, usage_prompt_tokens, usage_completion_tokens,
           cache_read_tokens, tool_calls)
         VALUES ('f', 'f', 'assistant', '', '2020', 1, 'claude-opus-5-5', 5, 10000, 0, 0,
           '[{\"costCents\":5},0.30000000000000004]')",
    )
    .unwrap();
    assert_eq!(upgrade(&db), Ok(()));
    assert_eq!(
        one(&db, "SELECT tool_calls FROM messages WHERE id = 'f'"),
        text("[{\"costCents\":4},0.30000000000000004]")
    );
}

/// No migration calls these yet: one that does runs in Bun, and must not stop
/// this server at boot (`.cargo/config.toml` builds them into SQLite).
#[test]
fn a_migration_may_use_the_functions_bun_has() {
    let folder = Folder::new();
    std::fs::write(
        folder.0.join("001-x.sql"),
        // `messages` is read by the backfill that follows a chain without 005, in Bun too.
        "CREATE TABLE messages (id, session_key, parent_id, sort_order);
         CREATE TABLE t AS SELECT floor(1.5) AS a, pow(2, 3) AS b, median(1) AS c;",
    )
    .unwrap();
    let db = Connection::open(folder.0.join("db.sqlite")).unwrap();
    let source = MigrationSource::Dir(folder.0.clone());
    run_migrations(&db, &source, &Quiet).unwrap();
    // As Bun 1.4.5 answers.
    assert_eq!(one(&db, "SELECT a || ' ' || b || ' ' || c FROM t"), text("1.0 8.0 1.0"));
}

/// Open difference, on purpose: past some tens of thousands of levels
/// `JSON.stringify` overflows in Bun and the migration fails, while the crate
/// goes on. The exact depth depends on Bun's stack, so it is not copied.
#[test]
#[ignore = "red: Bun fails here and the crate does not"]
fn a_nesting_that_overflows_bun_fails_here_too() {
    let (_folder, db) = before("reprice-tool-costs-truncate.sql");
    let nest = format!("{}{}", "[".repeat(40_000), "]".repeat(40_000));
    repriced(&db, &format!("'[{{\"costCents\":9,\"a\":{nest}}}]'"));
    assert_eq!(
        upgrade(&db),
        Err("Maximum call stack size exceeded.".into())
    );
}
