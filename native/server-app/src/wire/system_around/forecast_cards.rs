//! What a forecast reads from the board: the mother cards of each branch, their
//! history, the queue each open one waits in and the trends of fourteen days.

use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, params_from_iter, types::ValueRef, Connection, OptionalExtension};
use topics_server_shared::services::daemon_state::date_parse;
use topics_server_system_around::product::plan_store::PlanError;
use topics_server_system_around::product::ports::PlanRules;
use topics_server_tasks::pure::board_base::parse_status_event;

use super::big_cards::Group;
use super::forecast_math::{median, number, HOUR_MS};
use super::Rules;

pub(super) const TREND_DAYS: usize = 14;

const CARD_COLUMNS: &str = "id, project_id, status, stage, description, created_at, updated_at, completed_at, parent_task_id, human_ask,
  human_ask_class, review_at, ai_review_reminded_at, ai_review_person_commit, delivery_commit, dispatch_state, dispatch_error,
  dispatch_attempts, in_progress_at, delivered_by, delivered_reason, blocked_by_task_id, wait_since";

pub(super) fn text<'a>(row: &'a Value, key: &str) -> &'a str {
    row[key].as_str().unwrap_or("")
}

pub(super) fn parsed(row: &Value, key: &str) -> f64 {
    date_parse(text(row, key))
}

/// Rows as objects keyed by column, as `bun:sqlite` gives them.
pub(super) fn select(db: &Connection, sql: &str, args: &[&str]) -> Result<Vec<Value>, PlanError> {
    let mut query = db.prepare(sql)?;
    let names: Vec<String> = query.column_names().map(str::to_string).collect();
    let mut rows = query.query(params_from_iter(args))?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let mut object = serde_json::Map::new();
        for (i, name) in names.iter().enumerate() {
            let value = match row.get_ref(i)? {
                ValueRef::Null | ValueRef::Blob(_) => Value::Null,
                ValueRef::Integer(n) => json!(n),
                ValueRef::Real(n) => number(n),
                ValueRef::Text(t) => json!(String::from_utf8_lossy(t)),
            };
            object.insert(name.clone(), value);
        }
        out.push(Value::Object(object));
    }
    Ok(out)
}

/// `?` lists in chunks: SQLite caps the variables of one statement.
pub(super) fn in_chunks(db: &Connection, ids: &[String], sql: impl Fn(&str) -> String, extra: &[&str]) -> Result<Vec<Value>, PlanError> {
    let mut out = Vec::new();
    for chunk in ids.chunks(500) {
        let marks = vec!["?"; chunk.len()].join(",");
        let args: Vec<&str> = chunk.iter().map(String::as_str).chain(extra.iter().copied()).collect();
        out.extend(select(db, &sql(&marks), &args)?);
    }
    Ok(out)
}

/// Group and branch of a card.
pub(super) type At = (usize, usize);

/// The mother cards of the branches, each with its place. A sub-card is a step
/// of its mother and is never counted; a mother with no place of its own goes
/// where its sub-card was put.
pub(super) fn load_cards(db: &Connection, groups: &[Group]) -> Result<Vec<(Value, At)>, PlanError> {
    let mut ids: Vec<String> = Vec::new();
    let mut branch_of: HashMap<String, At> = HashMap::new();
    for (g, group) in groups.iter().enumerate() {
        for (b, branch) in group.branches.iter().enumerate() {
            for id in &branch.task_ids {
                if branch_of.insert(id.clone(), (g, b)).is_none() {
                    ids.push(id.clone());
                }
            }
        }
    }
    let found = in_chunks(db, &ids, |m| format!("SELECT {CARD_COLUMNS} FROM tasks WHERE archived = 0 AND id IN ({m})"), &[])?;
    let (subs, mothers): (Vec<Value>, Vec<Value>) = found.into_iter().partition(|c| !text(c, "parent_task_id").is_empty());
    let mut held: HashSet<String> = mothers.iter().map(|c| text(c, "id").to_string()).collect();
    let mut cards: Vec<(Value, At)> = mothers
        .into_iter()
        .map(|c| {
            let at = branch_of[text(&c, "id")];
            (c, at)
        })
        .collect();
    if subs.is_empty() {
        return Ok(cards);
    }
    // A mother with its own link stays where it is, even outside every big card.
    let placed: HashSet<String> = select(db, "SELECT task_id AS id FROM plan_task_links UNION SELECT task_id FROM plan_loose_cards", &[])?
        .iter()
        .map(|r| text(r, "id").to_string())
        .collect();
    for sub in subs {
        let at = branch_of[text(&sub, "id")];
        let mut seen = HashSet::new();
        let mut mother = sub;
        while !text(&mother, "parent_task_id").is_empty() && seen.insert(text(&mother, "id").to_string()) {
            let sql = format!("SELECT {CARD_COLUMNS} FROM tasks WHERE archived = 0 AND id = ?");
            let up = select(db, &sql, &[text(&mother, "parent_task_id")])?.pop();
            match up.filter(|up| up["project_id"] == mother["project_id"]) {
                Some(up) => mother = up,
                None => break,
            }
        }
        let id = text(&mother, "id").to_string();
        if !text(&mother, "parent_task_id").is_empty() || placed.contains(&id) || !held.insert(id) {
            continue;
        }
        cards.push((mother, at));
    }
    Ok(cards)
}

/// The local calendar day of an instant, `days` before it.
pub(super) fn day_of(db: &Connection, ms: f64, days: usize) -> String {
    if !ms.is_finite() {
        return String::new();
    }
    let sql = "SELECT date(?, 'unixepoch', 'localtime', ?)";
    db.query_row(sql, params![(ms / 1000.0).floor() as i64, format!("-{days} days")], |r| r.get(0)).unwrap_or_default()
}

pub(super) fn trends_of(db: &Connection, cards: &[&Value], history: &HashMap<String, Vec<Value>>, now: f64) -> Value {
    let days: Vec<String> = (0..TREND_DAYS).map(|i| day_of(db, now, TREND_DAYS - 1 - i)).collect();
    let index = |ms: f64| {
        let day = day_of(db, ms, 0);
        days.iter().position(|d| *d == day)
    };
    let mut lives: Vec<Vec<f64>> = vec![Vec::new(); TREND_DAYS];
    let (mut sent, mut passed) = (vec![0u32; TREND_DAYS], vec![0u32; TREND_DAYS]);
    for card in cards {
        let closed = if text(card, "status") == "done" { parsed(card, "completed_at") } else { f64::NAN };
        if let Some(at) = Some(closed).filter(|c| c.is_finite()).and_then(index) {
            lives[at].push((closed - parsed(card, "created_at")).max(0.0) / HOUR_MS);
        }
        for h in history.get(text(card, "id")).into_iter().flatten().filter(|h| h["kind"] == "status") {
            let Some(moved) = parse_status_event(text(h, "content")) else { continue };
            if moved.from != "review" || moved.to == "review" {
                continue;
            }
            let Some(day) = index(parsed(h, "created_at")) else { continue };
            if moved.to == "done" {
                passed[day] += 1;
            } else {
                sent[day] += 1;
            }
        }
    }
    let share: Vec<Value> = sent
        .iter()
        .zip(&passed)
        .map(|(&n, &p)| if n + p == 0 { Value::Null } else { number(f64::from(n) / f64::from(n + p)) })
        .collect();
    json!({
        "closedPerDay": lives.iter().map(Vec::len).collect::<Vec<_>>(),
        "lifeHours": lives.into_iter().map(median).collect::<Vec<_>>(),
        "bounceShare": share,
    })
}

/// The queue an open card waits in, since when, and whether an agent is on it.
pub(super) fn queue_of<'a>(
    db: &Connection,
    rules: &Rules,
    card: &'a Value,
    thread: &'a [Value],
    owners: &[String],
    now: f64,
) -> (bool, Option<&'static str>, &'a str) {
    let moved = thread.iter().rev().find(|h| h["kind"] == "status").map_or(text(card, "created_at"), |h| text(h, "created_at"));
    let status = text(card, "status");
    let review_at = Some(text(card, "review_at")).filter(|r| !r.is_empty());
    let mut input = card.clone();
    input["reviewAt"] = card["review_at"].clone();
    input["lastPassAt"] = card["ai_review_reminded_at"].clone();
    input["reviewIntervalMinutes"] =
        if status == "review" { number(rules.scheduled_review_minutes(text(card, "project_id"))) } else { json!(0) };
    let verdict = text(card, "ai_review_person_commit");
    input["reviewVerdictPerson"] = json!(!verdict.is_empty() && card["ai_review_person_commit"] == card["delivery_commit"]);
    let comments: Vec<Value> = thread
        .iter()
        .map(|h| {
            let quiet = h["quiet"].as_i64().unwrap_or(0) != 0;
            json!({ "content": h["content"], "kind": h["kind"], "author": h["author"], "messageId": h["message_id"], "quiet": quiet })
        })
        .collect();
    if rules.waits_on_person(&input, &comments, owners, now as i64) {
        let since = review_at.filter(|_| status == "review").unwrap_or(moved);
        return (false, Some("waiting_person"), since);
    }
    if rules.is_agent_working(card["dispatch_state"].as_str()) {
        return (true, None, moved);
    }
    if status == "review" {
        return (false, Some("review"), review_at.unwrap_or(moved));
    }
    let blocker = text(card, "blocked_by_task_id");
    let open = "SELECT 1 FROM tasks WHERE id = ? AND archived = 0 AND status != 'done'";
    if !blocker.is_empty() && db.query_row(open, [blocker], |_| Ok(())).optional().is_ok_and(|r| r.is_some()) {
        return (false, Some("blocked"), moved);
    }
    if text(card, "dispatch_state") == "waiting" {
        return (false, Some("waiting_condition"), card["wait_since"].as_str().unwrap_or(moved));
    }
    let queue = match status {
        "todo" => "queued",
        "backlog" => "backlog",
        _ => "stalled",
    };
    (false, Some(queue), moved)
}
