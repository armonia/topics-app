//! What a person writes about who does each step of a card
//! (`server/services/step-owners.ts`, KANBAN-RECON-03, 04). The reads every gate
//! asks are in `topics_server_core::step_owners`.

use serde_json::{Map, Value};
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};
use topics_server_core::step_owners::has_tables;

use crate::rows;

/// Who made a choice, and the words they said in a chat.
#[derive(Clone, Copy)]
pub struct Signature<'a> {
    pub actor: &'a str,
    pub quote: Option<&'a str>,
}

/// `approval` of a card is its `auto_merge_intent`.
fn approval_of_intent(intent: Option<&str>) -> Option<&'static str> {
    match intent {
        Some("yes") => Some("ai"),
        Some("no") => Some("person"),
        Some("ai_ask") => Some("ai_ask"),
        _ => None,
    }
}

fn intent_of_approval(owner: Option<&str>) -> &'static str {
    match owner {
        Some("ai") => "yes",
        Some("person") => "no",
        Some("ai_ask") => "ai_ask",
        _ => "board",
    }
}

pub fn board_choices(db: &Connection, project_id: &str) -> rusqlite::Result<Map<String, Value>> {
    if !has_tables(db)? {
        return Ok(Map::new());
    }
    let mut query = db.prepare("SELECT step, owner FROM board_step_owners WHERE project_id = ?")?;
    let rows = query.query_map([project_id], |r| Ok((r.get(0)?, Value::String(r.get(1)?))))?;
    rows.collect()
}

/// `None` = back to the built-in default. For `approval` only `ai_ask` is stored:
/// ai/person is the board's merge switch.
pub fn set_board_choice(db: &Connection, project_id: &str, step: &str, owner: Option<&str>) -> rusqlite::Result<()> {
    match owner.filter(|o| step != "approval" || *o == "ai_ask") {
        None => db.execute("DELETE FROM board_step_owners WHERE project_id = ? AND step = ?", [project_id, step])?,
        Some(owner) => db.execute(
            "INSERT INTO board_step_owners (project_id, step, owner, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT(project_id, step) DO UPDATE SET owner = excluded.owner, updated_at = excluded.updated_at",
            params![project_id, step, owner, iso_time(now_ms())],
        )?,
    };
    Ok(())
}

/// The card's stored choice for a step (`None` = follows the board).
pub fn card_choice(db: &Connection, card_id: &str, step: &str) -> rusqlite::Result<Option<String>> {
    if step == "approval" {
        let intent: Option<Option<String>> = db.query_row("SELECT auto_merge_intent FROM tasks WHERE id = ?", [card_id], |r| r.get(0)).optional()?;
        return Ok(approval_of_intent(intent.flatten().as_deref()).map(str::to_string));
    }
    if !has_tables(db)? {
        return Ok(None);
    }
    db.query_row("SELECT owner FROM card_step_owners WHERE card_id = ? AND step = ?", [card_id, step], |r| r.get(0)).optional()
}

fn log(db: &Connection, card_id: &str, step: &str, owner: Option<&str>, who: Signature, at: &str) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO card_step_log (card_id, step, owner, actor, quote, at) VALUES (?, ?, ?, ?, ?, ?)",
        params![card_id, step, owner, who.actor, who.quote, at],
    )?;
    Ok(())
}

/// The card's choice for one step; `None` = follow the board again. Touches
/// nothing else of the card.
pub fn set_card_choice(db: &Connection, card_id: &str, step: &str, owner: Option<&str>, who: Signature) -> rusqlite::Result<()> {
    let at = iso_time(now_ms());
    let change = db.unchecked_transaction()?;
    match owner {
        _ if step == "approval" => {
            rows::set_auto_merge_intent(db, card_id, intent_of_approval(owner))?;
        }
        None => {
            db.execute("DELETE FROM card_step_owners WHERE card_id = ? AND step = ?", [card_id, step])?;
        }
        Some(owner) => {
            db.execute(
                "INSERT INTO card_step_owners (card_id, step, owner) VALUES (?, ?, ?) ON CONFLICT(card_id, step) DO UPDATE SET owner = excluded.owner",
                [card_id, step, owner],
            )?;
        }
    }
    rows::touch(db, card_id, &at)?;
    log(db, card_id, step, owner, who, &at)?;
    change.commit()
}

/// `false`: somebody already holds the card, and nothing is written.
pub fn take_card(db: &Connection, card_id: &str, who: Signature) -> rusqlite::Result<bool> {
    let at = iso_time(now_ms());
    let change = db.unchecked_transaction()?;
    let taken = db.execute(
        "INSERT INTO card_holds (card_id, held_by, quote, held_at) VALUES (?, ?, ?, ?) ON CONFLICT(card_id) DO NOTHING",
        params![card_id, who.actor, who.quote, at],
    )?;
    if taken == 0 {
        return Ok(false);
    }
    rows::touch(db, card_id, &at)?;
    log(db, card_id, "take", Some("person"), who, &at)?;
    change.commit()?;
    Ok(true)
}

/// Since when a person holds the card.
pub fn held_since(db: &Connection, card_id: &str) -> rusqlite::Result<Option<String>> {
    if !has_tables(db)? {
        return Ok(None);
    }
    db.query_row("SELECT held_at FROM card_holds WHERE card_id = ?", [card_id], |r| r.get(0)).optional()
}

/// `false` when the card was not taken. The per-step choices are left as they were.
pub fn give_card_back(db: &Connection, card_id: &str, who: Signature) -> rusqlite::Result<bool> {
    let at = iso_time(now_ms());
    let change = db.unchecked_transaction()?;
    if db.execute("DELETE FROM card_holds WHERE card_id = ?", [card_id])? == 0 {
        return Ok(false);
    }
    rows::touch(db, card_id, &at)?;
    log(db, card_id, "give_back", Some("ai"), who, &at)?;
    change.commit()?;
    Ok(true)
}

pub fn set_review_ok(db: &Connection, card_id: &str, commit: &str) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO card_review_oks (card_id, commit_sha, at) VALUES (?, ?, ?) ON CONFLICT(card_id) DO UPDATE SET commit_sha = excluded.commit_sha, at = excluded.at",
        [card_id, commit, &iso_time(now_ms())],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use topics_server_core::step_owners::{agent_barred, approval_is_persons, card_owners, land_owners};

    use super::*;

    const PERSON: Signature = Signature { actor: "user", quote: None };

    fn board() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT, auto_merge_intent TEXT NOT NULL DEFAULT 'board', updated_at TEXT); INSERT INTO tasks (id, project_id) VALUES ('c', 'p');").unwrap();
        // The tables, without the rebuild of the `tasks` column that comes before them.
        let schema = include_str!("../../../../../runtime/db/migrations/20261224040000-card-step-owners.sql");
        db.execute_batch(&schema[schema.find("CREATE TABLE").unwrap()..]).unwrap();
        db
    }

    #[test]
    fn a_choice_binds_the_gates_until_it_is_taken_away() {
        let db = board();
        set_card_choice(&db, "c", "work", Some("person"), PERSON).unwrap();
        assert!(agent_barred(&db, "c").unwrap());
        assert_eq!(card_choice(&db, "c", "work").unwrap().as_deref(), Some("person"));
        set_card_choice(&db, "c", "work", None, PERSON).unwrap();
        assert!(!agent_barred(&db, "c").unwrap() && card_choice(&db, "c", "work").unwrap().is_none());
        // `approval` is the card's merge intent: one stored value.
        for (owner, intent) in [(Some("ai"), "yes"), (Some("person"), "no"), (Some("ai_ask"), "ai_ask"), (None, "board")] {
            set_card_choice(&db, "c", "approval", owner, PERSON).unwrap();
            assert_eq!(db.query_row("SELECT auto_merge_intent FROM tasks", [], |r| r.get::<_, String>(0)).unwrap(), intent);
            assert_eq!(card_choice(&db, "c", "approval").unwrap().as_deref(), owner);
        }
        assert_eq!(db.query_row("SELECT COUNT(*) FROM card_step_log", [], |r| r.get::<_, i64>(0)).unwrap(), 6);
    }

    #[test]
    fn a_hold_is_taken_once_and_given_back_once() {
        let db = board();
        assert!(!give_card_back(&db, "c", PERSON).unwrap());
        assert!(take_card(&db, "c", Signature { actor: "user:chat", quote: Some("mine") }).unwrap());
        assert!(!take_card(&db, "c", PERSON).unwrap(), "the first hold stays");
        assert!(held_since(&db, "c").unwrap().is_some() && agent_barred(&db, "c").unwrap() && approval_is_persons(&db, "c").unwrap());
        assert!(give_card_back(&db, "c", PERSON).unwrap() && !agent_barred(&db, "c").unwrap());
        let log = db.prepare("SELECT step || ':' || actor FROM card_step_log ORDER BY rowid").unwrap().query_map([], |r| r.get::<_, String>(0)).unwrap().collect::<Result<Vec<_>, _>>().unwrap();
        assert_eq!(log, ["take:user:chat", "give_back:user"]);
    }

    #[test]
    fn the_board_keeps_only_what_its_merge_switch_does_not_say() {
        let db = board();
        for owner in ["ai", "person"] {
            set_board_choice(&db, "p", "approval", Some(owner)).unwrap();
            assert!(board_choices(&db, "p").unwrap().is_empty());
        }
        set_board_choice(&db, "p", "approval", Some("ai_ask")).unwrap();
        set_board_choice(&db, "p", "review", Some("person")).unwrap();
        let owners = card_owners(&db, "c", true).unwrap();
        assert_eq!((owners.approval.as_str(), owners.review.as_str()), ("ai_ask", "person"));
        set_board_choice(&db, "p", "review", None).unwrap();
        assert_eq!(board_choices(&db, "p").unwrap().len(), 1);
    }

    #[test]
    fn the_ok_of_a_person_is_on_the_commit_they_saw() {
        let db = board();
        set_review_ok(&db, "c", "one").unwrap();
        set_review_ok(&db, "c", "two").unwrap();
        assert_eq!(land_owners(&db, "c", false).unwrap().unwrap().person_review_ok.as_deref(), Some("two"));
    }
}
