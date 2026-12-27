//! A card moved to another board never loosens the permissions of its chats
//! (`writeKeepingPolicies` around the topics update of `moveToProject`).

use topics_server_core::rusqlite::Connection;

use crate::fake::FakePorts;
use crate::TaskService;

const T0: &str = "2026-12-23T10:00:00.000Z";

/// The server's own schema, from its migrations.
pub(crate) fn database() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../server/db/migrations");
    let mut files: Vec<_> = std::fs::read_dir(dir).unwrap().map(|f| f.unwrap().path()).filter(|p| p.extension().is_some_and(|e| e == "sql")).collect();
    files.sort();
    for file in files {
        db.execute_batch(&std::fs::read_to_string(&file).unwrap()).unwrap_or_else(|e| panic!("{}: {e}", file.display()));
    }
    db.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
    db
}

#[test]
fn moving_a_card_to_a_looser_board_keeps_the_policy_of_its_chats() {
    let db = database();
    db.execute_batch(&format!(
        "INSERT INTO projects (id, name, slug, path, permission_policy, created_at, updated_at) VALUES
           ('strict', 'strict', 'strict', '/w/strict', 'ask', '{T0}', '{T0}'), ('loose', 'loose', 'loose', '/w/loose', 'yolo', '{T0}', '{T0}');
         INSERT INTO topics (id, name, slug, session_key, project_path, autonomy_level, created_at, updated_at) VALUES
           ('chat', 'chat', 'chat', 'k', '/w/strict', 'ask', '{T0}', '{T0}'), ('pinned', 'pinned', 'pinned', 'k2', '/w/strict', 'ask', '{T0}', '{T0}');
         UPDATE topics SET permission_policy = 'review', autonomy_level = 'auto-apply' WHERE id = 'pinned';
         INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES
           ('root', 'strict', 'root', 'review', 'chat', '{T0}', '{T0}'), ('child', 'strict', 'child', 'review', 'pinned', '{T0}', '{T0}');
         UPDATE tasks SET parent_task_id = 'root' WHERE id = 'child';"
    ))
    .unwrap();

    TaskService::new(&db, &FakePorts::at(T0)).move_to_project("root", "loose", None).unwrap();

    let chat = |id: &str| -> (String, Option<String>, String) {
        db.query_row("SELECT project_path, permission_policy, autonomy_level FROM topics WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap()
    };
    // It followed the board's «ask»: pinned there, though the new board says «yolo».
    assert_eq!(chat("chat"), ("/w/loose".into(), Some("ask".into()), "ask".into()));
    // A chat with its own policy is not widened by the move, so nothing rewrites it.
    assert_eq!(chat("pinned"), ("/w/loose".into(), Some("review".into()), "auto-apply".into()));
}
