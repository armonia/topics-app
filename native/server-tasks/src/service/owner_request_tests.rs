//! The owner's words gate an archive (KANBAN-OWNER-ARCHIVE-01): a note that does not
//! quote them is refused before any effect, a note that quotes them passes, and a
//! card nobody asked for passes without a note. Twin of the archive tests in
//! `server/routes/tasks.owner-request-archive.test.ts`.

use topics_server_core::rusqlite::Connection;

use super::core::parked_children_in;
use super::owner_request::{check_archive_owner_quote, owner_words_of};

const T0: &str = "2026-12-23T10:00:00.000Z";
const OWNER_SENTENCE: &str = "Attiva il banner di benvenuto sulla pagina home";

/// The server's own schema, from its migrations.
fn database() -> Connection {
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

/// A card with no delivery, written by `created_by`, its text `text`.
fn card(db: &Connection, id: &str, created_by: &str, text: &str) {
    db.execute(
        "INSERT INTO tasks (id, project_id, text, status, created_by, created_at, updated_at) VALUES (?1, 'p', ?2, 'todo', ?3, ?4, ?4)",
        [id, text, created_by, T0],
    )
    .unwrap();
}

fn with_project() -> Connection {
    let db = database();
    db.execute(
        "INSERT INTO projects (id, name, slug, path, permission_policy, created_at, updated_at) VALUES ('p', 'p', 'p', '/w/p', 'ask', ?1, ?1)",
        [T0],
    )
    .unwrap();
    db
}

#[test]
fn an_archive_that_does_not_quote_the_owner_is_refused() {
    let db = with_project();
    card(&db, "asked", "human", OWNER_SENTENCE);
    let err = check_archive_owner_quote(&db, "asked", false, "tab superata").unwrap_err();
    assert_eq!(err.code, "archive_needs_owner_quote");
    assert!(err.message.contains("asked"));
}

#[test]
fn an_archive_that_quotes_four_words_of_the_owner_passes() {
    let db = with_project();
    card(&db, "asked", "human", OWNER_SENTENCE);
    assert!(check_archive_owner_quote(&db, "asked", false, "archivio perché «il banner di benvenuto» è già sul sito").is_ok());
}

#[test]
fn a_card_nobody_asked_for_passes_without_a_note() {
    let db = with_project();
    card(&db, "agent-made", "agent", "an idea an agent wrote down");
    assert!(owner_words_of(&db, "agent-made").unwrap().is_empty());
    assert!(check_archive_owner_quote(&db, "agent-made", false, "").is_ok());
}

#[test]
fn the_triage_sees_a_card_the_owner_asked_for() {
    let db = with_project();
    card(&db, "asked", "human", OWNER_SENTENCE);
    assert!(!owner_words_of(&db, "asked").unwrap().is_empty());
}

#[test]
fn a_parked_child_the_owner_asked_for_is_refused_without_a_quote() {
    let db = with_project();
    card(&db, "parent", "agent", "a parent an agent split up");
    card(&db, "asked", "human", OWNER_SENTENCE);
    db.execute("UPDATE tasks SET parent_task_id = 'parent' WHERE id = 'asked'", []).unwrap();
    let parked = parked_children_in(&db, "parent").unwrap();
    assert_eq!(parked.len(), 1);
    let err = check_archive_owner_quote(&db, &parked[0].id, true, "").unwrap_err();
    assert_eq!(err.code, "archive_needs_owner_quote");
}
