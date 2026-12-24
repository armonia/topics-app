//! `20261223204500-review-permission-policy` and
//! `20261223224431-person-stats-covering-indexes`, on a database that already
//! holds chats.

use topics_server_db::rusqlite::Connection;
use topics_server_db::{embedded_migrations, run_migrations, Env, MigrationSource};

struct Quiet;

impl Env for Quiet {
    fn log(&self, _: &str) {}
    fn warn(&self, _: &str) {}
}

#[test]
fn chats_keep_a_choice_and_the_rest_follows_the_new_default() {
    let dir = std::env::temp_dir().join(format!("server-db-permpol-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    for (name, sql) in embedded_migrations().iter().filter(|(name, _)| *name < "20261223204500") {
        std::fs::write(dir.join(name), sql).unwrap();
    }
    let db = Connection::open_in_memory().unwrap();
    run_migrations(&db, &MigrationSource::Dir(dir.clone()), &Quiet).unwrap();
    for (id, level) in [("asks", "ask"), ("free", "yolo"), ("card", "yolo"), ("plain", "auto-apply")] {
        db.execute(
            "INSERT INTO topics (id, name, slug, session_key, autonomy_level, system_prompt, created_at, updated_at) VALUES (?1, ?1, ?1, ?1, ?2, 'keep me', 'x', 'x')",
            [id, level],
        )
        .unwrap();
    }
    db.execute_batch("INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES ('c', 'p', 'x', 'done', 'card', 'x', 'x')").unwrap();

    run_migrations(&db, &MigrationSource::Embedded, &Quiet).unwrap();
    let _ = std::fs::remove_dir_all(&dir);

    let policy = |id: &str| -> (Option<String>, String) {
        db.query_row("SELECT permission_policy, system_prompt FROM topics WHERE id = ?", [id], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
    };
    for (id, expected) in [("asks", Some("ask")), ("free", Some("yolo")), ("card", None), ("plain", None)] {
        assert_eq!(policy(id), (expected.map(str::to_string), "keep me".into()), "{id}");
    }
    let last: String = db.query_row("SELECT name FROM pragma_table_info('topics') ORDER BY cid DESC LIMIT 1", [], |r| r.get(0)).unwrap();
    assert_eq!(last, "system_prompt");
    let indexes: i64 = db
        .query_row("SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name IN ('idx_messages_person_prompts', 'idx_messages_reply_usage')", [], |r| r.get(0))
        .unwrap();
    assert_eq!(indexes, 2);
}
