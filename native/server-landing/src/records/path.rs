//! `landing-path.ts`: how long a card takes from a green CI to main, where it
//! stopped, and which cards sit in the path with nobody writing why.

use serde::Serialize;
use topics_server_core::js;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};

use super::text::{js_trim, one_line, parse_date, utf16_prefix};
use crate::ports::{BoardWrite, TaskBoard};

pub const PATH_CATEGORY: &str = "landing-path";
/// A card in the path silent for this long is a fault.
pub const STALL_MINUTES: i64 = 60;
const MIN: i64 = 60_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PathEvent {
    Entered,
    CiGreen,
    Landed,
    Approved,
    ApprovedOverRed,
}

impl PathEvent {
    pub fn name(self) -> &'static str {
        match self {
            PathEvent::Entered => "entered",
            PathEvent::CiGreen => "ci_green",
            PathEvent::Landed => "landed",
            PathEvent::Approved => "approved",
            PathEvent::ApprovedOverRed => "approved_over_red",
        }
    }
}

/// Best effort: the measure never breaks the land it watches.
pub fn record_path_event(board: &dyn TaskBoard, task: &str, event: PathEvent) {
    let at = js::iso_time(js::now_ms());
    if let Err(error) = board.write(&[BoardWrite::PathMark { task_id: task, event: event.name(), at: &at }]) {
        eprintln!("[landing-path] mark not written: {error}");
    }
}

/// When a person or the crew last approved the card on the review route: a
/// re-delivery, a sweep or an automatic land never writes this mark.
pub fn last_approval_at(db: &Connection, task: &str) -> Option<String> {
    last_mark_at(db, task, PathEvent::Approved)
}

/// When it was last approved over the red of a merge group.
pub fn last_forced_approval_at(db: &Connection, task: &str) -> Option<String> {
    last_mark_at(db, task, PathEvent::ApprovedOverRed)
}

fn last_mark_at(db: &Connection, task: &str, event: PathEvent) -> Option<String> {
    let sql = "SELECT MAX(timestamp) AS at FROM activity_log WHERE category = ? AND title = ? AND entity_type = 'task' AND entity_id = ?";
    db.query_row(sql, params![PATH_CATEGORY, event.name(), task], |r| r.get(0)).ok().flatten()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathCard {
    pub task_id: String,
    pub green_at: i64,
    pub landed_at: i64,
    pub minutes: i64,
    /// The longest silence on the way, and what was written just before it.
    pub longest_wait_minutes: i64,
    pub cause: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathReport {
    pub days: i64,
    pub cards: usize,
    pub median_minutes: Option<i64>,
    pub p90_minutes: Option<i64>,
    pub longest: Vec<PathCard>,
}

pub fn rank(values: &[i64], q: f64) -> Option<i64> {
    let mut sorted = values.to_vec();
    sorted.sort_unstable();
    let last = sorted.len().checked_sub(1)?;
    sorted.get(last.min((q * sorted.len() as f64).floor() as usize)).copied()
}

fn first_line(text: &str) -> String {
    utf16_prefix(js_trim(&one_line(text.split('\n').next().unwrap_or(""))), 200)
}

/// `Math.round(ms / 60000)`.
fn minutes(ms: i64) -> i64 {
    (ms as f64 / MIN as f64 + 0.5).floor() as i64
}

struct Mark {
    card: String,
    title: String,
    at: String,
}

/// The same rows and the same `now` give the same report.
pub fn landing_path_report(db: &Connection, now: i64, days: i64, top: usize) -> rusqlite::Result<PathReport> {
    let since = js::iso_time(now - days * 24 * 60 * MIN);
    let marks = db
        .prepare("SELECT entity_id, title, timestamp FROM activity_log WHERE category = ? AND timestamp >= ? ORDER BY timestamp")?
        .query_map(params![PATH_CATEGORY, js::iso_time(now - (days + 14) * 24 * 60 * MIN)], |r| Ok(Mark { card: r.get(0)?, title: r.get(1)?, at: r.get(2)? }))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    // In the order of their first mark, as they are listed when the minutes are equal.
    let mut place = std::collections::HashMap::new();
    let mut by_card: Vec<Vec<&Mark>> = Vec::new();
    for mark in &marks {
        let at = *place.entry(mark.card.as_str()).or_insert(by_card.len());
        match by_card.get_mut(at) {
            Some(list) => list.push(mark),
            None => by_card.push(vec![mark]),
        }
    }
    let mut thread = db.prepare("SELECT content, created_at FROM task_comments WHERE task_id = ? AND created_at >= ? AND created_at <= ? ORDER BY created_at")?;
    let mut cards = Vec::new();
    for marks in by_card {
        let Some(landed) = marks.iter().rev().find(|m| m.title == "landed" && m.at >= since) else { continue };
        // The green that opened the path that ended here.
        let Some(green) = marks.iter().rev().find(|m| m.title == "ci_green" && m.at <= landed.at) else { continue };
        let (Some(green_at), Some(landed_at)) = (parse_date(&green.at), parse_date(&landed.at)) else { continue };
        let mut steps = vec![(green_at, "CI verde".to_string())]; // allow-italian: read by a person in the report
        for row in thread.query_map(params![landed.card, green.at, landed.at], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
            let (content, at) = row?;
            if let Some(at) = parse_date(&at) {
                steps.push((at, first_line(&content)));
            }
        }
        steps.push((landed_at, "su main".to_string())); // allow-italian: read by a person in the report
        steps.sort_by_key(|step| step.0);
        let (mut wait, mut cause) = (0, "nessuna traccia scritta sulla card".to_string()); // allow-italian: read by a person in the report
        for pair in steps.windows(2) {
            if let [before, after] = pair {
                if after.0 - before.0 > wait {
                    wait = after.0 - before.0;
                    cause = format!("dopo «{}»", before.1); // allow-italian: read by a person in the report
                }
            }
        }
        cards.push(PathCard { task_id: landed.card.clone(), green_at, landed_at, minutes: minutes(landed_at - green_at), longest_wait_minutes: minutes(wait), cause });
    }
    let spent: Vec<i64> = cards.iter().map(|c| c.minutes).collect();
    let count = cards.len();
    cards.sort_by(|a, b| b.minutes.cmp(&a.minutes));
    cards.truncate(top);
    Ok(PathReport { days, cards: count, median_minutes: rank(&spent, 0.5), p90_minutes: rank(&spent, 0.9), longest: cards })
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StalledCard {
    pub task_id: String,
    pub project_id: String,
    pub silent_minutes: i64,
    pub cause: String,
}

/// The card's pull request against GitHub's merge queue. `Out`: GitHub answered
/// and it is not there, or there is none to ask about. `Unknown`: no answer,
/// which proves nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GithubQueue {
    Queued,
    Out,
    Unknown,
}

/// How the stall question starts: the mark that tells it from every other one.
pub const STALL_ASK_PREFIX: &str = "Fase CI ferma da "; // allow-italian: read by a person on the card

struct Silent {
    task_id: String,
    project_id: String,
    minutes: i64,
    last_word: Option<String>,
}

fn silent_rows(db: &Connection, now: i64, limit_minutes: i64) -> rusqlite::Result<Vec<Silent>> {
    type Waiting = (String, String, Option<String>, Option<String>);
    let waiting = db
        .prepare("SELECT id, project_id, land_intent_at, human_ask FROM tasks WHERE archived = 0 AND stage = 'ci' AND land_intent IS NOT NULL")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
        .collect::<rusqlite::Result<Vec<Waiting>>>()?;
    let mut last_word = db.prepare("SELECT content, created_at FROM task_comments WHERE task_id = ? ORDER BY created_at DESC LIMIT 1")?;
    let mut out = Vec::new();
    for (task_id, project_id, asked_at, human_ask) in waiting {
        if human_ask.is_some_and(|ask| !ask.is_empty()) {
            continue; // already raised
        }
        let last: Option<(String, String)> = last_word.query_row([&task_id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
        let at = |text: Option<&str>| text.and_then(parse_date).unwrap_or(0);
        let last_at = at(asked_at.as_deref()).max(at(last.as_ref().map(|l| l.1.as_str())));
        if last_at == 0 {
            continue;
        }
        let minutes = (now - last_at).div_euclid(MIN);
        if minutes >= limit_minutes {
            out.push(Silent { task_id, project_id, minutes, last_word: last.map(|l| l.0) });
        }
    }
    Ok(out)
}

/// The `(project, card)` pairs GitHub is asked about before any alarm: cards in
/// the CI phase with a land asked, silent for `limit_minutes`.
pub fn silent_cards(db: &Connection, now: i64, limit_minutes: i64) -> rusqlite::Result<Vec<(String, String)>> {
    Ok(silent_rows(db, now, limit_minutes)?.into_iter().map(|c| (c.project_id, c.task_id)).collect())
}

/// The silent cards that are a fault, read again after GitHub answered: nothing
/// that moved meanwhile is written over. `queued`: does the server's own queue
/// still hold the card (project, card). `github`: what GitHub said of it, `None`
/// for a card it was not asked about, which waits for the next sweep.
pub fn find_stalled_cards(
    db: &Connection, now: i64, queued: &dyn Fn(&str, &str) -> bool, github: &dyn Fn(&str, &str) -> Option<GithubQueue>, limit_minutes: i64,
) -> rusqlite::Result<Vec<StalledCard>> {
    let mut out = Vec::new();
    for Silent { task_id, project_id, minutes, last_word } in silent_rows(db, now, limit_minutes)? {
        let on_server = match github(&project_id, &task_id) {
            None | Some(GithubQueue::Queued) => continue,
            Some(GithubQueue::Out) => queued(&project_id, &task_id),
            Some(GithubQueue::Unknown) if queued(&project_id, &task_id) => true,
            Some(GithubQueue::Unknown) => {
                eprintln!("[landing-path] {} silent for {minutes} min, GitHub did not answer: asked again at the next sweep", utf16_prefix(&task_id, 8));
                continue;
            }
        };
        let place = if on_server { "è in coda e non avanza" } else { "non è più in coda sul server (coda persa o card tolta)" }; // allow-italian: read by a person on the card
        let word = last_word.map_or("nessuna".to_string(), |l| format!("«{}»", first_line(&l))); // allow-italian: read by a person on the card
        out.push(StalledCard { task_id, project_id, silent_minutes: minutes, cause: format!("{place}; ultima parola sulla card: {word}") }); // allow-italian: read by a person on the card
    }
    Ok(out)
}

/// The cards still carrying a stall question, `(project, card, question)`. It comes down
/// once their pull request is in GitHub's queue. The stage is not asked: a card
/// the server queue dropped because of the question has left the `ci` column.
pub fn stall_asks(db: &Connection) -> rusqlite::Result<Vec<(String, String, String)>> {
    db.prepare("SELECT project_id, id, human_ask FROM tasks WHERE archived = 0 AND land_intent IS NOT NULL AND human_ask LIKE ?")?
        .query_map([format!("{STALL_ASK_PREFIX}%")], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect()
}
