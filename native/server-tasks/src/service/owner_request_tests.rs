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

/// The owner of the board is the seeded default person; the settings rename it to the name the cards may write.
fn owner_of_board(db: &Connection) {
    db.execute(
        "UPDATE people SET display_name = 'Attilio Cianci' WHERE id = (SELECT person_id FROM installation_owners WHERE is_default = 1)",
        [],
    )
    .unwrap();
}

#[test]
fn a_card_that_names_the_owner_is_protected_without_a_quote() {
    let db = with_project();
    owner_of_board(&db);
    card(&db, "named", "agent", "a card an agent wrote");
    db.execute("UPDATE tasks SET description = 'Attilio vuole il banner di benvenuto sulla pagina home' WHERE id = 'named'", []).unwrap();
    assert!(!owner_words_of(&db, "named").unwrap().is_empty());
    assert_eq!(check_archive_owner_quote(&db, "named", false, "").unwrap_err().code, "archive_needs_owner_quote");
    assert!(check_archive_owner_quote(&db, "named", false, "archivio perché «il banner di benvenuto» è già sul sito").is_ok());
}

/// Two quotes on one line cut the second window inside a guillemet: archiving or merging such a card answered 500.
#[test]
fn a_second_quote_on_the_same_line_does_not_break_the_archive() {
    let db = with_project();
    db.execute("UPDATE people SET display_name = 'Ann Example' WHERE id = (SELECT person_id FROM installation_owners WHERE is_default = 1)", []).unwrap();
    card(&db, "twice", "agent", "a card an agent wrote");
    db.execute(
        "UPDATE tasks SET description = 'Ann, 17/12: «attiva il banner di benvenuto» nella chat «Sito e pagina home»' WHERE id = 'twice'",
        [],
    )
    .unwrap();
    assert!(owner_words_of(&db, "twice").unwrap().contains(&"attiva il banner di benvenuto".to_string()));
    assert!(check_archive_owner_quote(&db, "twice", false, "archivio perché «il banner di benvenuto» è già sul sito").is_ok());
}

#[test]
fn a_name_that_is_not_the_owners_does_not_protect_the_card() {
    let db = with_project();
    owner_of_board(&db);
    card(&db, "other", "agent", "a card an agent wrote");
    db.execute("UPDATE tasks SET description = 'Marco vuole il banner di benvenuto sulla pagina home' WHERE id = 'other'", []).unwrap();
    assert!(owner_words_of(&db, "other").unwrap().is_empty());
    assert!(check_archive_owner_quote(&db, "other", false, "").is_ok());
}

#[test]
fn archiving_the_parked_children_checks_every_child_before_the_first_write() {
    use super::status::resolve_parked_children_quoted;
    use crate::fake::FakePorts;
    use crate::TaskService;

    let db = with_project();
    card(&db, "parent", "agent", "a parent an agent split up");
    db.execute("UPDATE tasks SET status = 'review' WHERE id = 'parent'", []).unwrap();
    card(&db, "plain", "agent", "an idea an agent wrote down");
    card(&db, "asked", "human", OWNER_SENTENCE);
    db.execute("UPDATE tasks SET parent_task_id = 'parent' WHERE id IN ('plain', 'asked')", []).unwrap();
    let archived = |id: &str| -> i64 { db.query_row("SELECT archived FROM tasks WHERE id = ?1", [id], |r| r.get(0)).unwrap() };

    let ports = FakePorts::at("2026-02-01T00:00:00.000Z");
    let svc = TaskService::new(&db, &ports);
    let refused = resolve_parked_children_quoted(&svc, "parent", "archive", Some("user"), Some("tab superata")).unwrap_err();
    assert_eq!(refused.code, "archive_needs_owner_quote");
    assert_eq!((archived("plain"), archived("asked")), (0, 0), "a refused archive takes no child down");

    let quoted = "archivio perché «il banner di benvenuto» è già sul sito";
    resolve_parked_children_quoted(&svc, "parent", "archive", Some("user"), Some(quoted)).unwrap();
    assert_eq!((archived("plain"), archived("asked")), (1, 1), "a quoted archive takes both down");
}
