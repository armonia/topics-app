//! The one count of the send-backs (`services/bounce-rounds.ts`, KANBAN-RECON-06),
//! for the boards whose card reconciler is "on": three with the same cause run
//! the next round on another model, the same cause after that, or six in all,
//! stops with one question. A person's word starts the count again.

use std::collections::BTreeSet;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};
use topics_server_shared::services::red_bounce::NODE_PRE_REVIEW_RED_NOTE;

use crate::pure::board_parking::HUMAN_AUTHOR;
use crate::pure::js_text;
use crate::rows;
use crate::TaskComment;

pub const MAX_SAME_CAUSE: usize = 3;
pub const MAX_ROUNDS: usize = 6;

/// First words of the refusal of a delivery on the same red.
const SAME_RED_REFUSAL: &str = "Consegna non entrata in review: l'ultimo rosso"; // allow-italian: the note matched is Italian

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BounceKey {
    /// `checks`, `review`, `conflict` or `other`.
    pub cause: String,
    pub object: String,
}

impl BounceKey {
    fn new(cause: &str, object: impl Into<String>) -> Self {
        Self { cause: cause.into(), object: object.into() }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RoundVerdict {
    Send { round: usize, switch_model: bool },
    Stop { rounds: usize, why: String },
}

/// `prior`: the send-backs since the count last started; `next`: the one asked.
pub fn round_verdict(prior: &[BounceKey], next: &BounceKey) -> RoundVerdict {
    let same = prior.iter().filter(|p| *p == next).count();
    let object = if next.object.is_empty() { String::new() } else { format!(": {}", next.object) };
    let what = format!("{}{object}", next.cause);
    let stop = |why: String| RoundVerdict::Stop { rounds: prior.len(), why };
    if same >= MAX_SAME_CAUSE {
        return stop(format!("the same cause came back {} times, also after another model ({what})", same + 1));
    }
    if prior.len() >= MAX_ROUNDS {
        return stop(format!("{} send-backs in all, the last for {what}", prior.len()));
    }
    RoundVerdict::Send { round: prior.len() + 1, switch_model: same + 1 == MAX_SAME_CAUSE }
}

fn pattern(cell: &'static LazyLock<Option<Regex>>) -> Option<&'static Regex> {
    cell.as_ref()
}

/// The `(fail)` test names of a log, without durations, sorted: the object of a red.
pub fn failed_tests_key(text: &str) -> String {
    static FAIL: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^\s*\(fail\)\s+(.+?)(?:\s+\[[0-9.]+m?s\])?\s*$").ok());
    let Some(fail) = pattern(&FAIL) else { return String::new() };
    let names: BTreeSet<&str> = text.lines().filter_map(|l| Some(fail.captures(l)?.get(1)?.as_str())).collect();
    js_text::head(&names.into_iter().collect::<Vec<_>>().join(" | "), 300)
}

/// A reason without what changes at every round: shas, numbers, spacing.
pub fn normalized_reason(text: &str) -> String {
    static SHA: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"`[0-9a-f]{7,40}`|(?-u:\b)[0-9a-f]{7,40}(?-u:\b)").ok());
    static NUMBER: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new("[0-9]+").ok());
    let line = text.lines().map(js_text::trim).find(|l| !l.is_empty()).unwrap_or("").to_lowercase();
    let without = pattern(&SHA).map_or_else(|| line.clone(), |sha| sha.replace_all(&line, "").into_owned());
    let numbered = pattern(&NUMBER).map_or_else(|| without.clone(), |n| n.replace_all(&without, "#").into_owned());
    js_text::head(&numbered.split_whitespace().collect::<Vec<_>>().join(" "), 200)
}

fn same_sha(a: Option<&str>, b: Option<&str>) -> bool {
    matches!((a, b), (Some(a), Some(b)) if !a.is_empty() && !b.is_empty() && (a.starts_with(b) || b.starts_with(a)))
}

/// What the card is being sent back for, read from its state first and from the
/// sender's words last, and the commit it is about.
pub fn bounce_key_of(db: &Connection, card_id: &str, reason: Option<&str>) -> rusqlite::Result<(BounceKey, Option<String>)> {
    type Row = (Option<String>, Option<String>, Option<String>, Option<String>);
    let row: Option<Row> = db
        .query_row("SELECT delivery_commit, checks_state, checks_commit, checks_json FROM tasks WHERE id = ?", [card_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })
        .optional()?;
    let (commit, state, checked, json) = row.unwrap_or_default();
    if state.as_deref() == Some("fail") && same_sha(checked.as_deref(), commit.as_deref()) {
        // No readable rows: the names are unknown.
        let rows: Vec<Value> = json.and_then(|j| serde_json::from_str(&j).ok()).unwrap_or_default();
        let red: Vec<&Value> = rows.iter().filter(|r| r["ok"] != Value::Bool(true)).collect();
        let texts = |field: &str| red.iter().map(|r| r[field].as_str().unwrap_or("")).collect::<Vec<_>>();
        let mut object = failed_tests_key(&texts("tail").join("\n"));
        if object.is_empty() {
            let mut names = texts("name");
            names.sort_unstable();
            object = names.join(" | ");
        }
        return Ok((BounceKey::new("checks", object), commit));
    }
    if let Some(sha) = commit.as_deref().filter(|c| !c.is_empty()) {
        let rejected = "SELECT object FROM card_reviews WHERE card_id = ? AND commit_sha = ? AND state = 'reject'";
        if let Some(object) = db.query_row(rejected, [card_id, sha], |r| r.get::<_, Option<String>>(0)).optional()? {
            return Ok((BounceKey::new("review", object.unwrap_or_default()), commit));
        }
    }
    let said = reason.unwrap_or("");
    let lower = said.to_lowercase();
    if lower.contains("conflitt") || lower.contains("conflict") {
        return Ok((BounceKey::new("conflict", "main"), commit));
    }
    Ok((BounceKey::new("other", normalized_reason(said)), commit))
}

/// `isPersonWord`: a word a person wrote on the card by hand.
fn is_person_word(c: &TaskComment) -> bool {
    c.author == HUMAN_AUTHOR && !matches!(c.origin.as_deref(), Some("api" | "mcp")) && c.kind == "comment"
}

/// The send-backs since a person last spoke: the logged moves and the
/// deliveries refused before review.
pub fn prior_bounces(db: &Connection, card_id: &str, comments: &[TaskComment]) -> rusqlite::Result<Vec<BounceKey>> {
    let since = comments.iter().filter(|c| is_person_word(c)).map(|c| c.created_at.as_str()).max().unwrap_or("");
    let mut out: Vec<BounceKey> = db
        .prepare("SELECT cause, object FROM card_bounce_log WHERE card_id = ? AND at > ? ORDER BY rowid")?
        .query_map([card_id, since], |r| Ok(BounceKey { cause: r.get(0)?, object: r.get(1)? }))?
        .collect::<rusqlite::Result<_>>()?;
    let refused = |c: &&TaskComment| {
        c.created_at.as_str() > since && c.author == "system" && (c.content.starts_with(SAME_RED_REFUSAL) || c.content.starts_with(NODE_PRE_REVIEW_RED_NOTE))
    };
    out.extend(comments.iter().filter(refused).map(|c| BounceKey::new("checks", failed_tests_key(&c.content))));
    Ok(out)
}

/// A person decided on the card: the count starts again.
pub fn reset_bounces(db: &Connection, card_id: &str) -> rusqlite::Result<usize> {
    db.execute("DELETE FROM card_bounce_log WHERE card_id = ?", [card_id])
}

/// The model the card's author runs on: the card's own, else its session's, else
/// the board's. "auto" names none.
fn author_model(db: &Connection, card_id: &str) -> Option<String> {
    let read = |sql: &str| {
        // A reduced schema has no session or board table.
        let model = db.query_row(sql, [card_id], |r| r.get::<_, Option<String>>(0)).optional().ok().flatten().flatten();
        model.filter(|m| !m.is_empty() && m != "auto")
    };
    read("SELECT model FROM tasks WHERE id = ?")
        .or_else(|| read("SELECT topics.model FROM tasks JOIN topics ON topics.id = tasks.assigned_topic_id WHERE tasks.id = ?"))
        .or_else(|| read("SELECT b.dispatch_model FROM tasks JOIN board_settings b ON b.project_id = tasks.project_id WHERE tasks.id = ?"))
}

/// What the count says of one send-back, already written down.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Counted {
    /// `note`: the next round runs on another model, in a new session.
    Send { note: Option<String> },
    Stop { rounds: usize, why: String },
}

/// `capByRounds`, but for the question on the card. `newest` is the newest model
/// of a family: the author is moved to another one than the one that keeps failing.
pub fn count_send_back(
    db: &Connection, card_id: &str, comments: &[TaskComment], reason: Option<&str>, actor: &str, at: &str, newest: &dyn Fn(&str) -> String,
) -> rusqlite::Result<Counted> {
    let (key, commit) = bounce_key_of(db, card_id, reason)?;
    let switch_model = match round_verdict(&prior_bounces(db, card_id, comments)?, &key) {
        RoundVerdict::Stop { rounds, why } => return Ok(Counted::Stop { rounds, why }),
        RoundVerdict::Send { switch_model, .. } => switch_model,
    };
    db.execute(
        "INSERT INTO card_bounce_log (card_id, cause, object, commit_sha, actor, at) VALUES (?, ?, ?, ?, ?, ?)",
        params![card_id, key.cause, key.object, commit, actor, at],
    )?;
    if !switch_model {
        return Ok(Counted::Send { note: None });
    }
    let failing = author_model(db, card_id).unwrap_or_default().to_lowercase();
    let model = newest(if failing.contains("opus") { "sonnet" } else { "opus" });
    rows::switch_model(db, card_id, &model, at)?;
    let object = if key.object.is_empty() { "not named" } else { &key.object };
    Ok(Counted::Send {
        note: Some(format!(
            "Third send-back for the same cause ({}: {object}): the next round runs on {model}, in a new session. The three attempts are in this thread.",
            key.cause
        )),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn board() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE tasks (id TEXT, project_id TEXT, delivery_commit TEXT, checks_state TEXT, checks_commit TEXT, checks_json TEXT, model TEXT, model_effort TEXT,
                assigned_topic_id TEXT, assigned_agent_id TEXT, updated_at TEXT);
             CREATE TABLE topics (id TEXT, model TEXT);
             CREATE TABLE card_reviews (card_id TEXT, commit_sha TEXT, state TEXT, object TEXT);
             CREATE TABLE card_bounce_log (card_id TEXT, cause TEXT, object TEXT, commit_sha TEXT, actor TEXT, at TEXT);
             INSERT INTO topics VALUES ('chat', 'claude-opus-x');
             INSERT INTO tasks (id, project_id, delivery_commit, assigned_topic_id) VALUES ('c', 'p', 'abc1234', 'chat');",
        )
        .unwrap();
        db
    }

    fn send(db: &Connection, comments: &[TaskComment], reason: &str, at: &str) -> Counted {
        count_send_back(db, "c", comments, Some(reason), "system", at, &|family| format!("newest-{family}")).unwrap()
    }

    fn said(author: &str, content: &str, at: &str) -> TaskComment {
        TaskComment { author: author.into(), content: content.into(), kind: "comment".into(), created_at: at.into(), ..Default::default() }
    }

    #[test]
    fn the_same_cause_changes_model_at_the_third_and_stops_after_it() {
        let db = board();
        assert_eq!(send(&db, &[], "in conflitto con main", "t1"), Counted::Send { note: None });
        assert_eq!(send(&db, &[], "CONFLICT again", "t2"), Counted::Send { note: None });
        let Counted::Send { note: Some(note) } = send(&db, &[], "conflitto", "t3") else { panic!("the third changes model") };
        assert!(note.contains("(conflict: main)") && note.contains("newest-sonnet"), "{note}");
        let bound: (Option<String>, Option<String>) = db.query_row("SELECT model, assigned_topic_id FROM tasks", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(bound, (Some("newest-sonnet".into()), None));
        assert_eq!(db.query_row("SELECT COUNT(*) FROM card_bounce_log WHERE card_id = 'c'", [], |r| r.get::<_, i64>(0)).unwrap(), 3);
        let Counted::Stop { rounds: 3, why } = send(&db, &[], "conflitto", "t4") else { panic!("the fourth stops") };
        assert!(why.contains("4 times"), "{why}");
        // A person's word starts the count again.
        assert_eq!(send(&db, &[said("user", "again", "t3")], "conflitto", "t5"), Counted::Send { note: None });
    }

    #[test]
    fn six_in_all_stop_whatever_the_cause() {
        let db = board();
        for (n, why) in ["a", "b", "c", "d", "e", "f"].iter().enumerate() {
            assert!(matches!(send(&db, &[], why, &format!("t{n}")), Counted::Send { .. }));
        }
        assert!(matches!(send(&db, &[], "g", "t9"), Counted::Stop { rounds: 6, .. }));
    }

    #[test]
    fn the_cause_is_read_from_the_card_before_the_words() {
        let db = board();
        let key = |reason: &str| bounce_key_of(&db, "c", Some(reason)).unwrap().0;
        assert_eq!(key("Fix 12 things of `abcdef1`\nmore"), BounceKey::new("other", "fix # things of"));
        db.execute("INSERT INTO card_reviews VALUES ('c', 'abc1234', 'reject', 'the parser')", []).unwrap();
        assert_eq!(key("conflitto"), BounceKey::new("review", "the parser"));
        let rows = r#"[{"name":"unit","ok":false,"tail":"(fail) b [1.2ms]\n  (fail) a > c [3s]"},{"name":"t","ok":true,"tail":"(fail) no"}]"#;
        db.execute("UPDATE tasks SET checks_state = 'fail', checks_commit = 'abc1234def', checks_json = ?", [rows]).unwrap();
        assert_eq!(key("conflitto"), BounceKey::new("checks", "a > c | b"));
    }
}
