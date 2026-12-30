//! Who does each step of a card (`server/services/step-owners.ts` and
//! `shared/step-owners.ts`, KANBAN-RECON-03, 04): the reads every gate asks.
//!
//! The marks of the land are written by `server-tasks::step_log`, the choices by
//! `server-tasks` (`side/cards/step_owners.rs`), or by Bun on the same database.
//! A read error is an error, never "nothing chosen":
//! nothing automatic runs on a card whose owners could not be read.

use std::collections::{HashMap, HashSet};

use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

/// The owners in force on one card: `ai`, `person` or `ai_ask`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct StepOwners {
    pub work: String,
    pub review: String,
    pub approval: String,
    pub conflict: String,
}

impl Default for StepOwners {
    fn default() -> Self {
        Self { work: "ai".into(), review: "ai".into(), approval: "ai".into(), conflict: "ai".into() }
    }
}

/// What the automatic land reads of a card's owners (`landOwners`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LandOwners {
    pub owners: StepOwners,
    pub held: bool,
    pub person_review_ok: Option<String>,
    pub conflict_asked: bool,
}

/// The tables are missing only on reduced test schemas.
pub fn has_tables(db: &Connection) -> rusqlite::Result<bool> {
    db.query_row("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'card_holds'", [], |_| Ok(())).optional().map(|r| r.is_some())
}

/// The SQL to append to a WHERE over `tasks`: no agent starts or resumes a card
/// a person took, or whose work is a person's.
pub fn agent_bar_sql(db: &Connection) -> rusqlite::Result<&'static str> {
    Ok(if has_tables(db)? {
        "AND NOT (EXISTS (SELECT 1 FROM card_holds h WHERE h.card_id = tasks.id) OR COALESCE(\
         (SELECT s.owner FROM card_step_owners s WHERE s.card_id = tasks.id AND s.step = 'work'), \
         (SELECT b.owner FROM board_step_owners b WHERE b.project_id = tasks.project_id AND b.step = 'work'), \
         'ai') = 'person')"
    } else {
        ""
    })
}

pub fn agent_barred(db: &Connection, card_id: &str) -> rusqlite::Result<bool> {
    let bar = agent_bar_sql(db)?;
    if bar.is_empty() {
        return Ok(false);
    }
    // The bar keeps the free cards: a card that exists and is not kept is barred.
    let sql = format!("SELECT COUNT(*) FILTER (WHERE 1 {bar}), COUNT(*) FROM tasks WHERE id = ?");
    let (free, all): (i64, i64) = db.query_row(&sql, [card_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
    Ok(free < all)
}

pub fn is_held(db: &Connection, card_id: &str) -> rusqlite::Result<bool> {
    if !has_tables(db)? {
        return Ok(false);
    }
    exists(db, "SELECT 1 FROM card_holds WHERE card_id = ?", card_id)
}

fn exists(db: &Connection, sql: &str, card_id: &str) -> rusqlite::Result<bool> {
    db.query_row(sql, [card_id], |_| Ok(())).optional().map(|r| r.is_some())
}

/// The owners of one card: its own choice, else the board's, else the default
/// (`approval` then follows the board's merge switch).
pub fn card_owners(db: &Connection, card_id: &str, board_auto_merge: bool) -> rusqlite::Result<StepOwners> {
    let row: Option<(Option<String>, Option<String>)> = db
        .query_row("SELECT project_id, auto_merge_intent FROM tasks WHERE id = ?", [card_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?;
    let (project, intent) = row.unwrap_or_default();
    let tables = has_tables(db)?;
    let chosen = |step: &str| -> rusqlite::Result<Option<String>> {
        if !tables {
            return Ok(None);
        }
        let card = db.query_row("SELECT owner FROM card_step_owners WHERE card_id = ? AND step = ?", [card_id, step], |r| r.get(0)).optional()?;
        if card.is_some() {
            return Ok(card);
        }
        let Some(project) = &project else { return Ok(None) };
        db.query_row("SELECT owner FROM board_step_owners WHERE project_id = ? AND step = ?", [project.as_str(), step], |r| r.get(0)).optional()
    };
    let approval = match intent.as_deref() {
        Some("yes") => "ai".to_string(),
        Some("no") => "person".to_string(),
        Some("ai_ask") => "ai_ask".to_string(),
        // The card's table has no `approval` row: only the board's default is read.
        _ => chosen("approval")?.unwrap_or_else(|| if board_auto_merge { "ai" } else { "person" }.to_string()),
    };
    Ok(StepOwners {
        work: chosen("work")?.unwrap_or_else(|| "ai".into()),
        review: chosen("review")?.unwrap_or_else(|| "ai".into()),
        approval,
        conflict: chosen("conflict")?.unwrap_or_else(|| "ai".into()),
    })
}

/// The card itself asked for the AI's review (`reviewChosenOnCard`).
pub fn review_chosen_on_card(db: &Connection, card_id: &str) -> rusqlite::Result<bool> {
    Ok(has_tables(db)? && exists(db, "SELECT 1 FROM card_step_owners WHERE card_id = ? AND step = 'review' AND owner != 'person'", card_id)?)
}

fn conflict_asked(db: &Connection, card_id: &str, owners: &StepOwners) -> rusqlite::Result<bool> {
    Ok(owners.conflict == "ai_ask" && has_tables(db)? && exists(db, "SELECT 1 FROM card_step_log WHERE card_id = ? AND step = 'conflict_by_ai'", card_id)?)
}

/// Is the approval of this card a person's: they took it, or the card says a
/// person approves or reviews, or that the AI asks first (`approvalIsPersons`).
pub fn approval_is_persons(db: &Connection, card_id: &str) -> rusqlite::Result<bool> {
    let intent: Option<Option<String>> = db.query_row("SELECT auto_merge_intent FROM tasks WHERE id = ?", [card_id], |r| r.get(0)).optional()?;
    if matches!(intent.flatten().as_deref(), Some("no" | "ai_ask")) {
        return Ok(true);
    }
    if !has_tables(db)? {
        return Ok(false);
    }
    Ok(is_held(db, card_id)?
        || exists(
            db,
            "SELECT 1 FROM card_step_owners WHERE card_id = ? AND ((step = 'review' AND owner IN ('person', 'ai_ask')) OR (step = 'work' AND owner = 'ai_ask'))",
            card_id,
        )?
        || conflict_asked(db, card_id, &card_owners(db, card_id, false)?)?)
}

/// `None` where the tables do not exist: the card's own intent is then all there is.
pub fn land_owners(db: &Connection, card_id: &str, board_auto_merge: bool) -> rusqlite::Result<Option<LandOwners>> {
    if !has_tables(db)? {
        return Ok(None);
    }
    let owners = card_owners(db, card_id, board_auto_merge)?;
    Ok(Some(LandOwners {
        held: is_held(db, card_id)?,
        person_review_ok: db.query_row("SELECT commit_sha FROM card_review_oks WHERE card_id = ?", [card_id], |r| r.get(0)).optional()?,
        conflict_asked: conflict_asked(db, card_id, &owners)?,
        owners,
    }))
}

/// The commit a person, or a redone base with the same work, is reviewed at.
pub fn review_ok_commit(db: &Connection, card_id: &str) -> rusqlite::Result<Option<String>> {
    if !has_tables(db)? {
        return Ok(None);
    }
    db.query_row("SELECT commit_sha FROM card_review_oks WHERE card_id = ?", [card_id], |r| r.get(0)).optional()
}

/// A delivery that waits on a person's own hands (a conflict left to them, a
/// review or an approval they chose): they may push to its branch.
pub fn delivery_waits_on_person(db: &Connection, card_id: &str, commit: &str) -> rusqlite::Result<bool> {
    if !has_tables(db)? {
        return Ok(false);
    }
    let waiting = db
        .query_row("SELECT 1 FROM card_step_log WHERE card_id = ? AND step = 'conflict_waiting' AND quote = ?", [card_id, commit], |_| Ok(()))
        .optional()?;
    Ok(waiting.is_some()
        || exists(
            db,
            "SELECT 1 FROM tasks t WHERE t.id = ? AND (t.auto_merge_intent = 'no' \
             OR EXISTS (SELECT 1 FROM card_step_owners s WHERE s.card_id = t.id AND s.step IN ('review', 'conflict') AND s.owner = 'person') \
             OR EXISTS (SELECT 1 FROM board_step_owners b WHERE b.project_id = t.project_id AND b.step IN ('review', 'conflict') AND b.owner = 'person' \
                AND NOT EXISTS (SELECT 1 FROM card_step_owners s WHERE s.card_id = t.id AND s.step = b.step)))",
            card_id,
        )?)
}

/// What a card carries about its owners when it is read (`CardOwnership`).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Ownership {
    board: Map<String, Value>,
    card: Map<String, Value>,
    board_auto_merge: bool,
    hold: Option<Value>,
    changed: Map<String, Value>,
    review_ok_commit: Option<String>,
    conflict_commit: Option<String>,
    conflict_by_ai: bool,
    person_look_commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    conflict_stuck_commit: Option<Option<String>>,
}

impl Ownership {
    /// The default ("the AI works, a person approves") travels as nothing.
    fn chosen(&self) -> bool {
        let said = |commit: &Option<String>| commit.as_deref().is_some_and(|c| !c.is_empty());
        self.hold.is_some()
            || self.board_auto_merge
            || said(&self.review_ok_commit)
            || self.conflict_stuck_commit.as_ref().is_some_and(said)
            || !(self.board.is_empty() && self.card.is_empty() && self.changed.is_empty())
    }
}

/// `readOwnership` over `(card id, project id)`, in a fixed number of queries:
/// every card asked for, and whether somebody chose something about it (the
/// payload carries only those).
pub fn read_ownership(db: &Connection, cards: &[(String, String)], auto_merge_boards: &HashSet<String>) -> rusqlite::Result<HashMap<String, (Value, bool)>> {
    if cards.is_empty() || !has_tables(db)? {
        return Ok(HashMap::new());
    }
    let ids = json!(cards.iter().map(|c| &c.0).collect::<Vec<_>>()).to_string();
    let of_cards = |select: &str, tail: &str| format!("{select} WHERE card_id IN (SELECT value FROM json_each(?)){tail}");
    let mut boards: HashMap<String, Map<String, Value>> = HashMap::new();
    let mut query = db.prepare("SELECT project_id, step, owner FROM board_step_owners")?;
    let mut rows = query.query([])?;
    while let Some(r) = rows.next()? {
        boards.entry(r.get(0)?).or_default().insert(r.get(1)?, Value::String(r.get(2)?));
    }
    let mut out: HashMap<&str, Ownership> = cards
        .iter()
        .map(|(id, project)| {
            let ownership = Ownership {
                board: boards.get(project).cloned().unwrap_or_default(),
                card: Map::new(),
                board_auto_merge: auto_merge_boards.contains(project),
                hold: None,
                changed: Map::new(),
                review_ok_commit: None,
                conflict_commit: None,
                conflict_by_ai: false,
                person_look_commit: None,
                conflict_stuck_commit: None,
            };
            (id.as_str(), ownership)
        })
        .collect();

    let mut query = db.prepare(&of_cards("SELECT card_id, step, owner FROM card_step_owners", ""))?;
    let mut rows = query.query([&ids])?;
    while let Some(r) = rows.next()? {
        if let Some(o) = out.get_mut(r.get::<_, String>(0)?.as_str()) {
            o.card.insert(r.get(1)?, Value::String(r.get(2)?));
        }
    }
    let mut query = db.prepare(&of_cards("SELECT card_id, held_by, quote, held_at FROM card_holds", ""))?;
    let mut rows = query.query([&ids])?;
    while let Some(r) = rows.next()? {
        if let Some(o) = out.get_mut(r.get::<_, String>(0)?.as_str()) {
            o.hold = Some(json!({ "by": r.get::<_, String>(1)?, "quote": r.get::<_, Option<String>>(2)?, "at": r.get::<_, String>(3)? }));
        }
    }
    let mut query = db.prepare(&of_cards("SELECT card_id, step, quote, at FROM card_step_log", " ORDER BY rowid"))?;
    let mut rows = query.query([&ids])?;
    while let Some(r) = rows.next()? {
        let Some(o) = out.get_mut(r.get::<_, String>(0)?.as_str()) else { continue };
        let (step, quote): (String, Option<String>) = (r.get(1)?, r.get(2)?);
        match step.as_str() {
            "work" | "review" | "approval" | "conflict" => {
                o.changed.insert(step, json!({ "at": r.get::<_, String>(3)?, "quote": quote }));
            }
            "conflict_waiting" => o.conflict_commit = quote,
            "conflict_by_ai" => o.conflict_by_ai = true,
            "conflict_exhausted" => o.conflict_stuck_commit = Some(quote),
            "person_look" => o.person_look_commit = quote,
            _ => {}
        }
    }
    let mut query = db.prepare(&of_cards("SELECT card_id, commit_sha FROM card_review_oks", ""))?;
    let mut rows = query.query([&ids])?;
    while let Some(r) = rows.next()? {
        if let Some(o) = out.get_mut(r.get::<_, String>(0)?.as_str()) {
            o.review_ok_commit = r.get(1)?;
        }
    }
    out.into_iter()
        .map(|(id, o)| {
            let chosen = o.chosen();
            let value = serde_json::to_value(o).map_err(|e| rusqlite::Error::ToSqlConversionFailure(e.into()))?;
            Ok((id.to_string(), (value, chosen)))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The tables of `20261224040000-card-step-owners.sql`, and what the reads take of `tasks`.
    fn board() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT, auto_merge_intent TEXT);
             CREATE TABLE board_step_owners (project_id TEXT, step TEXT, owner TEXT);
             CREATE TABLE card_step_owners (card_id TEXT, step TEXT, owner TEXT);
             CREATE TABLE card_holds (card_id TEXT PRIMARY KEY);
             CREATE TABLE card_step_log (card_id TEXT, step TEXT, quote TEXT);
             CREATE TABLE card_review_oks (card_id TEXT PRIMARY KEY, commit_sha TEXT);
             INSERT INTO tasks VALUES ('free', 'p', 'board'), ('taken', 'p', 'board'), ('mine', 'p', 'board'),
                ('asks', 'p', 'ai_ask'), ('reviewed', 'p', 'yes'), ('boards', 'q', 'board'), ('conflict', 'p', 'yes');
             INSERT INTO card_holds VALUES ('taken');
             INSERT INTO card_step_owners VALUES ('mine', 'work', 'person'), ('reviewed', 'review', 'person'), ('conflict', 'conflict', 'ai_ask');
             INSERT INTO board_step_owners VALUES ('q', 'work', 'person');
             INSERT INTO card_step_log VALUES ('conflict', 'conflict_by_ai', NULL);",
        )
        .unwrap();
        db
    }

    #[test]
    fn an_agent_is_barred_from_a_taken_card_and_from_work_that_is_a_persons() {
        let db = board();
        let barred = |id| agent_barred(&db, id).unwrap();
        assert!(barred("taken") && barred("mine") && barred("boards"));
        assert!(!barred("free") && !barred("asks") && !barred("reviewed") && !barred("missing"));
    }

    #[test]
    fn the_approval_is_a_persons_wherever_main_says_so() {
        let db = board();
        let persons = |id| approval_is_persons(&db, id).unwrap();
        assert!(persons("taken") && persons("asks") && persons("reviewed") && persons("conflict"));
        // `work = person` alone does not bar an approval, as in main.
        assert!(!persons("free") && !persons("mine"));
    }

    #[test]
    fn the_cards_choice_wins_over_the_boards_and_approval_follows_the_switch() {
        let db = board();
        assert_eq!(card_owners(&db, "free", false).unwrap().approval, "person");
        assert_eq!(card_owners(&db, "free", true).unwrap().approval, "ai");
        assert_eq!(card_owners(&db, "boards", true).unwrap().work, "person");
        db.execute("INSERT INTO card_step_owners VALUES ('boards', 'work', 'ai')", []).unwrap();
        assert_eq!(card_owners(&db, "boards", true).unwrap().work, "ai");
    }

    #[test]
    fn a_delivery_waits_on_a_person_only_where_they_chose_it_or_were_left_it() {
        let db = board();
        db.execute_batch(
            "INSERT INTO tasks VALUES ('off', 'p', 'no'), ('boarded', 'r', 'board'), ('own', 'r', 'board');
             INSERT INTO board_step_owners VALUES ('r', 'conflict', 'person');
             INSERT INTO card_step_owners VALUES ('own', 'conflict', 'ai');
             INSERT INTO card_step_log VALUES ('free', 'conflict_waiting', 'c1');",
        )
        .unwrap();
        let waits = |id, commit| delivery_waits_on_person(&db, id, commit).unwrap();
        assert!(waits("off", "c") && waits("boarded", "c") && waits("reviewed", "c") && waits("free", "c1"));
        assert!(!waits("free", "c2") && !waits("own", "c") && !waits("conflict", "c"));
    }

    #[test]
    fn a_schema_without_the_tables_keeps_the_cards_own_intent() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT, auto_merge_intent TEXT); INSERT INTO tasks VALUES ('a', 'p', 'ai_ask'), ('b', 'p', 'board');").unwrap();
        assert!(approval_is_persons(&db, "a").unwrap() && !approval_is_persons(&db, "b").unwrap());
        assert!(!agent_barred(&db, "a").unwrap());
        assert!(land_owners(&db, "a", true).unwrap().is_none());
    }
}
