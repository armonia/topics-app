//! The marks a land, a conflict or a review leaves on a card (`step-owners.ts`
//! and `conflict-step.ts`, KANBAN-RECON-04, 07). The reads are in
//! `server-core::step_owners`; a person's own choices are not written here.

use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};
use topics_server_core::step_owners::has_tables;

use crate::rows;

/// One line of `card_step_log`, signed by the server.
pub fn write(db: &Connection, card_id: &str, step: &str, quote: Option<&str>, owner: Option<&str>, at: &str) -> rusqlite::Result<()> {
    db.execute("INSERT INTO card_step_log (card_id, step, owner, actor, quote, at) VALUES (?, ?, ?, 'system', ?, ?)", params![card_id, step, owner, quote, at])?;
    Ok(())
}

/// A line about one delivered commit, written once; `false` when it was there.
fn mark_commit(db: &Connection, card_id: &str, step: &str, commit: Option<&str>, at: &str) -> rusqlite::Result<bool> {
    let Some(commit) = commit.filter(|c| !c.is_empty()) else { return Ok(false) };
    if !has_tables(db)? {
        return Ok(false);
    }
    let known = "SELECT 1 FROM card_step_log WHERE card_id = ? AND step = ? AND quote = ?";
    if db.query_row(known, [card_id, step, commit], |_| Ok(())).optional()?.is_some() {
        return Ok(false);
    }
    write(db, card_id, step, Some(commit), Some("person"), at)?;
    rows::touch(db, card_id, at)?;
    Ok(true)
}

/// `conflict = person`: this delivered commit does not merge, and it is theirs.
pub fn mark_conflict_for_person(db: &Connection, card_id: &str, commit: Option<&str>, at: &str) -> rusqlite::Result<bool> {
    mark_commit(db, card_id, "conflict_waiting", commit, at)
}

/// The automatic land leaves this delivered commit to a person.
pub fn mark_person_look(db: &Connection, card_id: &str, commit: Option<&str>, at: &str) -> rusqlite::Result<bool> {
    mark_commit(db, card_id, "person_look", commit, at)
}

/// `conflict = ai_ask`: the AI resolves it, and a person is asked before the land.
pub fn mark_conflict_resolved_by_ai(db: &Connection, card_id: &str, at: &str) -> rusqlite::Result<()> {
    write(db, card_id, "conflict_by_ai", None, Some("ai_ask"), at)
}

pub fn set_review_ok(db: &Connection, card_id: &str, commit: &str, at: &str) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO card_review_oks (card_id, commit_sha, at) VALUES (?, ?, ?) ON CONFLICT(card_id) DO UPDATE SET commit_sha = excluded.commit_sha, at = excluded.at",
        [card_id, commit, at],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_commit_is_marked_once_and_a_yes_moves_to_the_new_commit() {
        let db = Connection::open_in_memory().unwrap();
        assert!(!mark_person_look(&db, "a", Some("c1"), "t1").unwrap(), "a reduced schema has no marks");
        db.execute_batch(
            "CREATE TABLE tasks (id TEXT, updated_at TEXT); INSERT INTO tasks VALUES ('a', 't0');
             CREATE TABLE card_holds (card_id TEXT);
             CREATE TABLE card_step_log (card_id TEXT, step TEXT, owner TEXT, actor TEXT, quote TEXT, at TEXT);
             CREATE TABLE card_review_oks (card_id TEXT PRIMARY KEY, commit_sha TEXT, at TEXT);",
        )
        .unwrap();
        assert!(mark_conflict_for_person(&db, "a", Some("c1"), "t1").unwrap());
        assert!(!mark_conflict_for_person(&db, "a", Some("c1"), "t2").unwrap());
        assert!(!mark_conflict_for_person(&db, "a", None, "t2").unwrap());
        assert!(mark_person_look(&db, "a", Some("c1"), "t3").unwrap());
        let at: String = db.query_row("SELECT updated_at FROM tasks", [], |r| r.get(0)).unwrap();
        assert_eq!(at, "t3");
        for commit in ["c1", "c2"] {
            set_review_ok(&db, "a", commit, "t4").unwrap();
        }
        let ok: String = db.query_row("SELECT commit_sha FROM card_review_oks", [], |r| r.get(0)).unwrap();
        assert_eq!(ok, "c2");
    }
}
