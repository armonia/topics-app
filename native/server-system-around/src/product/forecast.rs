//! The forecast of every big card (`server/services/plan-forecast.ts` and
//! `shared/plan-forecast.ts`), kept ready in `plan_forecasts`: a read is one row.
//! A pass runs only when board or Plan changed, or the day did, which moves
//! trends and brake. SQL and arithmetic only, no model.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, PoisonError};

use chrono::{DateTime, Local, NaiveDate};
use serde_json::{json, Value};
use topics_server_core::js::{iso_time, stringify};
use topics_server_core::rusqlite::{self, params, params_from_iter, Connection, OptionalExtension};

use super::big_cards::{big_card_groups, title_key, BigCardGroup};
use super::js;
use super::plan::{rows, Row};
use super::ports::PlanRules;

/// Days of the trend series, oldest first, today last.
const TREND_DAYS: usize = 14;
const HOUR_MS: f64 = 3_600_000.0;
const DAY_MS: i64 = 86_400_000;
/// The pace is read from the closures of the last four days, cut in blocks of four hours.
const PACE_WINDOW_MS: i64 = 4 * DAY_MS;
const PACE_BLOCK_MS: i64 = 4 * 3_600_000;
const CONFIDENCE: f64 = 0.9;
/// Past six months there is no date to give.
const HORIZON_BLOCKS: i64 = 180 * 6;
/// The first estimate is written once, so it waits for a pace worth keeping:
/// this many closures in the window, or, on a small big card, as many as are
/// still open, and never fewer than the second number.
const FIRST_ETA_CLOSURES: usize = 10;
const FIRST_ETA_MIN_CLOSURES: usize = 3;
/// A burst of a few hours is not a pace.
const FIRST_ETA_MIN_HISTORY_MS: i64 = DAY_MS;

const CARD_COLUMNS: &str = "id, project_id, status, stage, description, created_at, updated_at, completed_at, parent_task_id, human_ask,
  human_ask_class, review_at, ai_review_reminded_at, ai_review_person_commit, delivery_commit, dispatch_state, dispatch_error,
  dispatch_attempts, in_progress_at, delivered_by, delivered_reason, blocked_by_task_id, wait_since";

type Failed = rusqlite::Error;

// ── the math (`shared/plan-forecast.ts`) ──

/// How many blocks until `remaining` cards are closed, at 90%. Each future block
/// closes as many cards as one of the past blocks, drawn at random; the
/// distribution is convolved exactly. `None` = nothing closed, or past the horizon.
pub fn blocks_at_90(past: &[usize], remaining: usize) -> Option<i64> {
    if remaining == 0 {
        return Some(0);
    }
    if !past.iter().any(|n| *n > 0) {
        return None;
    }
    // In the order of the first sight, so that the sums round as in Bun.
    let mut share: Vec<(usize, f64)> = Vec::new();
    for n in past {
        let part = 1.0 / past.len() as f64;
        match share.iter_mut().find(|(k, _)| k == n) {
            Some(entry) => entry.1 += part,
            None => share.push((*n, part)),
        }
    }
    // open[j] = probability of exactly j closed so far.
    let mut open = vec![0.0f64; remaining];
    let mut next = vec![0.0f64; remaining];
    open[0] = 1.0;
    let mut reached = 0.0;
    for block in 1..=HORIZON_BLOCKS {
        next.fill(0.0);
        for (j, p) in open.iter().enumerate().filter(|(_, p)| **p != 0.0) {
            for (n, q) in &share {
                match next.get_mut(j + n) {
                    Some(slot) => *slot += p * q,
                    None => reached += p * q,
                }
            }
        }
        if reached >= CONFIDENCE - 1e-9 {
            return Some(block);
        }
        std::mem::swap(&mut open, &mut next);
    }
    None
}

fn in_pace_window(at: i64, now: i64) -> bool {
    at <= now && now - at < PACE_WINDOW_MS
}

/// Is the history long enough for the estimate of today to be kept as the first one?
pub fn enough_for_first_eta(closed_at: &[i64], remaining: usize, now: i64) -> bool {
    let closed: Vec<i64> = closed_at.iter().copied().filter(|at| in_pace_window(*at, now)).collect();
    closed.iter().any(|at| now - at >= FIRST_ETA_MIN_HISTORY_MS) && closed.len() >= FIRST_ETA_CLOSURES.min(remaining.max(FIRST_ETA_MIN_CLOSURES))
}

/// The date `remaining` cards are closed by, at 90%, from the closures seen so far.
pub fn eta_90_of(closed_at: &[i64], remaining: usize, now: i64) -> Option<i64> {
    let mut blocks = [0usize; (PACE_WINDOW_MS / PACE_BLOCK_MS) as usize];
    for at in closed_at.iter().filter(|at| in_pace_window(**at, now)) {
        blocks[((now - at) / PACE_BLOCK_MS) as usize] += 1;
    }
    blocks_at_90(&blocks, remaining).filter(|k| *k > 0).map(|k| now + k * PACE_BLOCK_MS)
}

// ── the readings ──

fn text<'a>(row: &'a Row, key: &str) -> Option<&'a str> {
    row.get(key).and_then(Value::as_str)
}

fn filled<'a>(row: &'a Row, key: &str) -> Option<&'a str> {
    text(row, key).filter(|t| !t.is_empty())
}

fn is_done(card: &Row) -> bool {
    text(card, "status") == Some("done")
}

/// `Date.parse`, `NaN` for what is no date.
fn time(value: Option<&str>) -> f64 {
    value.and_then(js::date_parse).map_or(f64::NAN, |ms| ms as f64)
}

/// `Math.max(0, x)`, where a `NaN` stays one.
fn at_least_zero(x: f64) -> f64 {
    if x.is_nan() {
        x
    } else {
        x.max(0.0)
    }
}

fn one_decimal(x: f64) -> f64 {
    js::round(x * 10.0) / 10.0
}

/// The local day of an instant.
fn day_of(ms: i64) -> Option<NaiveDate> {
    DateTime::from_timestamp_millis(ms).map(|t| t.with_timezone(&Local).date_naive())
}

/// `IN (...)` lists in chunks: SQLite caps the variables of one statement.
fn in_chunks(db: &Connection, ids: &[&str], sql: impl Fn(&str) -> String, extra: Option<&str>) -> Result<Vec<Row>, Failed> {
    let mut out = Vec::new();
    for chunk in ids.chunks(500) {
        let marks = vec!["?"; chunk.len()].join(",");
        out.extend(rows(db, &sql(&marks), params_from_iter(chunk.iter().copied().chain(extra)))?);
    }
    Ok(out)
}

/// The branch of a card: the index of its big card, and of the branch in it.
type Place = (usize, usize);

/// The mother cards of the branches. A sub-card is a step of its mother and is
/// never counted; a mother with no place of her own goes where her sub-card was put.
fn load_cards(db: &Connection, groups: &[BigCardGroup]) -> Result<Vec<(Place, Row)>, Failed> {
    let mut place: HashMap<&str, Place> = HashMap::new();
    let mut ids: Vec<&str> = Vec::new();
    for (g, group) in groups.iter().enumerate() {
        for (b, branch) in group.branches.iter().enumerate() {
            for id in &branch.task_ids {
                if place.insert(id, (g, b)).is_none() {
                    ids.push(id);
                }
            }
        }
    }
    let mut cards: Vec<(Place, Row)> = Vec::new();
    let mut have: HashSet<String> = HashSet::new();
    let mut subs: Vec<(Place, Row)> = Vec::new();
    for card in in_chunks(db, &ids, |marks| format!("SELECT {CARD_COLUMNS} FROM tasks WHERE archived = 0 AND id IN ({marks})"), None)? {
        let id = text(&card, "id").unwrap_or_default();
        let Some(at) = place.get(id).copied() else { continue };
        if filled(&card, "parent_task_id").is_some() {
            subs.push((at, card));
        } else {
            have.insert(id.to_string());
            cards.push((at, card));
        }
    }
    if subs.is_empty() {
        return Ok(cards);
    }
    // A mother with her own link stays where it is, even outside every big card.
    let mut query = db.prepare("SELECT task_id FROM plan_task_links UNION SELECT task_id FROM plan_loose_cards")?;
    let placed: HashSet<String> = query.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?;
    for (at, sub) in subs {
        let mut seen: HashSet<String> = HashSet::new();
        let mut mother = sub;
        while let Some(up) = filled(&mother, "parent_task_id").map(str::to_string) {
            if !seen.insert(text(&mother, "id").unwrap_or_default().to_string()) {
                break;
            }
            let found = rows(db, &format!("SELECT {CARD_COLUMNS} FROM tasks WHERE archived = 0 AND id = ?"), [&up])?.into_iter().next();
            match found.filter(|up| up.get("project_id") == mother.get("project_id")) {
                Some(up) => mother = up,
                None => break,
            }
        }
        let id = text(&mother, "id").unwrap_or_default().to_string();
        if filled(&mother, "parent_task_id").is_some() || placed.contains(&id) || !have.insert(id) {
            continue;
        }
        cards.push((at, mother));
    }
    Ok(cards)
}

fn median(list: &[f64]) -> Value {
    if list.is_empty() {
        return Value::Null;
    }
    let mut sorted = list.to_vec();
    sorted.sort_by(f64::total_cmp);
    let mid = sorted.len() / 2;
    js::num(one_decimal(if sorted.len() % 2 == 1 { sorted[mid] } else { (sorted[mid - 1] + sorted[mid]) / 2.0 }))
}

fn trends_of(cards: &[&Row], history: &HashMap<String, Vec<Row>>, now: i64, rules: &dyn PlanRules) -> Value {
    let today = day_of(now).unwrap_or_default();
    let day = |ms: f64| -> Option<usize> {
        let back = (today - day_of(ms as i64).filter(|_| ms.is_finite())?).num_days();
        usize::try_from(back).ok().filter(|back| *back < TREND_DAYS).map(|back| TREND_DAYS - 1 - back)
    };
    let mut lives: Vec<Vec<f64>> = vec![Vec::new(); TREND_DAYS];
    let (mut sent, mut passed) = ([0u32; TREND_DAYS], [0u32; TREND_DAYS]);
    for card in cards {
        let closed = if is_done(card) { time(text(card, "completed_at")) } else { f64::NAN };
        if let Some(at) = day(closed) {
            lives[at].push(at_least_zero(closed - time(text(card, "created_at"))) / HOUR_MS);
        }
        for line in history.get(text(card, "id").unwrap_or_default()).into_iter().flatten() {
            if text(line, "kind") != Some("status") {
                continue;
            }
            let Some((from, to)) = rules.parse_status_event(text(line, "content").unwrap_or("")) else { continue };
            let Some(at) = day(time(text(line, "created_at"))).filter(|_| from == "review" && to != "review") else { continue };
            if to == "done" {
                passed[at] += 1;
            } else {
                sent[at] += 1;
            }
        }
    }
    let share = |i: usize| match sent[i] + passed[i] {
        0 => Value::Null,
        all => js::num(f64::from(sent[i]) / f64::from(all)),
    };
    json!({
        "closedPerDay": lives.iter().map(Vec::len).collect::<Vec<_>>(),
        "lifeHours": lives.iter().map(|l| median(l)).collect::<Vec<_>>(),
        "bounceShare": (0..TREND_DAYS).map(share).collect::<Vec<_>>(),
    })
}

/// The queue an open card sits in and since when; `working` cards are in none.
enum Sits {
    Working,
    In { queue: &'static str, since: f64 },
}

/// What one computation reads of the server.
struct Reading<'a> {
    db: &'a Connection,
    rules: &'a dyn PlanRules,
    now: i64,
    owner_names: Vec<String>,
    review_minutes: HashMap<String, f64>,
    /// Whole threads for open cards, recent moves for closed ones.
    history: HashMap<String, Vec<Row>>,
}

impl<'a> Reading<'a> {
    fn new(db: &'a Connection, rules: &'a dyn PlanRules, now: i64, cards: &[(Place, Row)]) -> Result<Self, Failed> {
        const COLUMNS: &str = "task_id, content, kind, author, message_id, quiet, created_at";
        let ids = |done: bool| -> Vec<&str> { cards.iter().filter(|(_, c)| is_done(c) == done).filter_map(|(_, c)| text(c, "id")).collect() };
        let since = iso_time(now - (TREND_DAYS as i64 + 1) * DAY_MS);
        let mut lines = in_chunks(db, &ids(false), |m| format!("SELECT {COLUMNS} FROM task_comments WHERE task_id IN ({m}) ORDER BY created_at, rowid"), None)?;
        lines.extend(in_chunks(
            db,
            &ids(true),
            |m| format!("SELECT {COLUMNS} FROM task_comments WHERE task_id IN ({m}) AND kind = 'status' AND created_at >= ?"),
            Some(&since),
        )?);
        let mut history: HashMap<String, Vec<Row>> = HashMap::new();
        for line in lines {
            history.entry(text(&line, "task_id").unwrap_or_default().to_string()).or_default().push(line);
        }
        Ok(Self { db, rules, now, owner_names: rules.owner_names(), review_minutes: HashMap::new(), history })
    }

    fn queue_of(&mut self, card: &Row) -> Result<Sits, Failed> {
        let empty = Vec::new();
        let thread = self.history.get(text(card, "id").unwrap_or_default()).unwrap_or(&empty);
        let last_move = thread.iter().rfind(|h| text(h, "kind") == Some("status")).and_then(|h| text(h, "created_at"));
        let moved = last_move.or(text(card, "created_at"));
        let review = text(card, "status") == Some("review");
        let project = text(card, "project_id").unwrap_or_default();
        let minutes = if review {
            *self.review_minutes.entry(project.to_string()).or_insert_with(|| self.rules.scheduled_review_minutes(project))
        } else {
            0.0
        };
        let field = |key: &str| card.get(key).cloned().unwrap_or(Value::Null);
        let mut asked = card.clone();
        asked.insert("reviewAt".into(), field("review_at"));
        asked.insert("lastPassAt".into(), field("ai_review_reminded_at"));
        asked.insert("reviewIntervalMinutes".into(), js::num(minutes));
        asked.insert("reviewVerdictPerson".into(), (filled(card, "ai_review_person_commit").is_some() && field("ai_review_person_commit") == field("delivery_commit")).into());
        let comments: Vec<Value> = thread
            .iter()
            .map(|h| {
                let of = |key: &str| h.get(key).cloned().unwrap_or(Value::Null);
                json!({ "content": of("content"), "kind": of("kind"), "author": of("author"), "messageId": of("message_id"), "quiet": js::truthy(&of("quiet")) })
            })
            .collect();
        let at = |queue: &'static str, since: Option<&str>| Ok(Sits::In { queue, since: time(since) });
        if self.rules.waits_on_person(&Value::Object(asked), &comments, &self.owner_names, self.now) {
            return at("waiting_person", filled(card, "review_at").filter(|_| review).or(moved));
        }
        if self.rules.is_agent_working(text(card, "dispatch_state")) {
            return Ok(Sits::Working);
        }
        if review {
            return at("review", text(card, "review_at").or(moved));
        }
        // Any blocker still open holds the card, not only the one written on its row.
        let held = "SELECT 1 FROM task_dependencies d JOIN tasks b ON b.id = d.blocker_id WHERE d.task_id = ? AND b.archived = 0 AND b.status != 'done'";
        if self.db.query_row(held, [text(card, "id")], |_| Ok(())).optional()?.is_some() {
            return at("blocked", moved);
        }
        if text(card, "dispatch_state") == Some("waiting") {
            return at("waiting_condition", text(card, "wait_since").or(moved));
        }
        match text(card, "status") {
            Some("todo") => at("queued", moved),
            Some("backlog") => at("backlog", moved),
            _ => at("stalled", moved),
        }
    }
}

struct Stored {
    first_eta: Option<String>,
    brake_day: Option<String>,
    brake_label: Option<String>,
    payload: String,
}

fn stored(db: &Connection, project_id: &str, key: &str) -> Result<Option<Stored>, Failed> {
    db.query_row("SELECT first_eta90, brake_day, brake_label, payload FROM plan_forecasts WHERE project_id = ? AND title_key = ?", [project_id, key], |r| {
        Ok(Stored { first_eta: r.get(0)?, brake_day: r.get(1)?, brake_label: r.get(2)?, payload: r.get(3)? })
    })
    .optional()
}

/// `brake_day` as Bun writes it: the month counts from zero, nothing is padded.
fn day_key(ms: i64) -> String {
    use chrono::Datelike;
    day_of(ms).map_or_else(String::new, |d| format!("{}-{}-{}", d.year(), d.month0(), d.day()))
}

/// One row of `plan_forecasts`, computed and not yet written.
struct Computed {
    project_id: String,
    key: String,
    first_eta: Option<String>,
    brake_day: Option<String>,
    brake_label: Option<String>,
    payload: String,
    at: String,
    forecast: Value,
    news: bool,
}

/// Computes the forecasts of `groups`. It only reads: seconds on a loaded machine, and the writer is one for everybody.
fn compute(db: &Connection, rules: &dyn PlanRules, now: i64, groups: &[BigCardGroup]) -> Result<Vec<Computed>, Failed> {
    let now_iso = iso_time(now);
    let cards = load_cards(db, groups)?;
    let mut reading = Reading::new(db, rules, now, &cards)?;
    let mut members: HashMap<Place, Vec<&Row>> = HashMap::new();
    for (place, card) in &cards {
        members.entry(*place).or_default().push(card);
    }
    let mut results = Vec::with_capacity(groups.len());
    for (g, group) in groups.iter().enumerate() {
        // In the order of the first sight: on a tie the first queue is the brake.
        let mut hours: Vec<(&'static str, f64)> = Vec::new();
        let (mut all_working, mut all_waiting) = (0, 0);
        let mut mine: Vec<&Row> = Vec::new();
        let mut branches = Vec::new();
        for (b, branch) in group.branches.iter().enumerate() {
            let list = members.remove(&(g, b)).unwrap_or_default();
            let (mut done, mut working, mut waiting) = (0, 0, 0);
            for card in &list {
                if is_done(card) {
                    done += 1;
                    continue;
                }
                match reading.queue_of(card)? {
                    Sits::Working => working += 1,
                    Sits::In { queue, since } => {
                        waiting += i32::from(queue == "waiting_person");
                        let spent = at_least_zero(now as f64 - since) / HOUR_MS;
                        match hours.iter_mut().find(|(q, _)| *q == queue) {
                            Some(entry) => entry.1 += spent,
                            None => hours.push((queue, spent)),
                        }
                    }
                }
            }
            all_working += working;
            all_waiting += waiting;
            branches.push(json!({ "areaId": branch.area_id, "area": branch.area, "done": done, "total": list.len(), "working": working, "waiting": waiting }));
            mine.extend(list);
        }
        let total = mine.len();
        let done = mine.iter().filter(|c| is_done(c)).count();
        let closed_at: Vec<i64> = mine.iter().filter(|c| is_done(c)).filter_map(|c| text(c, "completed_at").and_then(js::date_parse)).collect();
        let prior = stored(db, &group.project_id, &group.key)?;

        let eta = eta_90_of(&closed_at, total - done, now).map(iso_time);
        let first_eta = match prior.as_ref().and_then(|p| p.first_eta.clone()) {
            Some(first) => Some(first),
            None if enough_for_first_eta(&closed_at, total - done, now) => eta.clone(),
            None => None,
        };
        let done_at = closed_at.iter().max().filter(|_| done == total).map(|at| iso_time(*at));
        let end = done_at.as_deref().or(eta.as_deref());
        let delay = match (end, first_eta.as_deref()) {
            (Some(end), Some(first)) => js::num(one_decimal((time(Some(end)) - time(Some(first))) / HOUR_MS)),
            _ => Value::Null,
        };

        // One brake a day: the queue chosen first stays until tomorrow, its hours stay current.
        let today = day_key(now);
        let kept = prior.as_ref().filter(|p| p.brake_day.as_deref() == Some(&today)).and_then(|p| p.brake_label.clone()).filter(|l| !l.is_empty());
        let label = kept.or_else(|| {
            let mut most = 0.0;
            let mut label = None;
            for (queue, spent) in &hours {
                if *spent > most {
                    most = *spent;
                    label = Some((*queue).to_string());
                }
            }
            label
        });
        let spent = label.as_ref().map_or(0.0, |l| one_decimal(hours.iter().find(|(q, _)| q == l).map_or(0.0, |(_, h)| *h)));
        let brake = label.as_ref().filter(|_| spent > 0.0).map(|l| json!({ "label": l, "hours": js::num(spent) }));

        let forecast = json!({
            "projectId": group.project_id, "title": group.title, "done": done, "total": total, "working": all_working, "waiting": all_waiting,
            "branches": branches, "eta90": eta, "firstEta90": first_eta, "delayHours": delay, "doneAt": done_at,
            "errorHours": if done_at.is_some() { delay.clone() } else { Value::Null },
            "brake": brake, "trends": trends_of(&mine, &reading.history, now, rules), "computedAt": now_iso, "failed": false,
        });
        let payload = stringify(&forecast);
        // A new `computedAt` alone is not news.
        let same = prior.is_some_and(|p| {
            serde_json::from_str::<Value>(&p.payload).is_ok_and(|mut before| {
                before["computedAt"] = json!(now_iso);
                stringify(&before) == payload
            })
        });
        results.push(Computed {
            project_id: group.project_id.clone(),
            key: group.key.clone(),
            first_eta,
            brake_day: label.as_ref().map(|_| today),
            brake_label: label,
            payload,
            at: now_iso.clone(),
            forecast,
            news: !same,
        });
    }
    Ok(results)
}

/// The first date stays the first even when two computations started from the same empty row.
fn write_row(db: &Connection, row: &Computed) -> Result<(), Failed> {
    db.execute(
        "INSERT INTO plan_forecasts (project_id, title_key, first_eta90, brake_day, brake_label, payload, computed_at)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(project_id, title_key) DO UPDATE SET
           first_eta90 = COALESCE(plan_forecasts.first_eta90, excluded.first_eta90), brake_day = excluded.brake_day,
           brake_label = excluded.brake_label, payload = excluded.payload, computed_at = excluded.computed_at",
        params![row.project_id, row.key, row.first_eta, row.brake_day, row.brake_label, row.payload, row.at],
    )?;
    Ok(())
}

/// The forecast of one big card already in the table.
pub fn read_stored(db: &Connection, project_id: &str, title: &str) -> Result<Option<Value>, Failed> {
    Ok(stored(db, project_id, &title_key(title))?.map(|row| serde_json::from_str(&row.payload).unwrap_or(Value::Null)))
}

/// The state of the passes: what the board and the Plan looked like at the last one.
#[derive(Default)]
pub struct Forecaster {
    seen: Mutex<String>,
}

impl Forecaster {
    /// Changes when a card, its thread, the Plan or the day does.
    pub fn fingerprint(db: &Connection, now: i64) -> Result<String, Failed> {
        let marks: Vec<String> = db.query_row(
            "SELECT (SELECT COUNT(*) || '/' || IFNULL(MAX(updated_at), '') FROM tasks),
                    (SELECT IFNULL(MAX(rowid), 0) || '' FROM task_comments),
                    (SELECT COUNT(*) || '/' || IFNULL(MAX(updated_at), '') FROM plan_milestones),
                    (SELECT COUNT(*) || '/' || IFNULL(MAX(updated_at), '') FROM plan_areas),
                    (SELECT COUNT(*) || '/' || IFNULL(MAX(created_at), '') FROM plan_task_links),
                    (SELECT COUNT(*) || '/' || IFNULL(MAX(created_at), '') FROM plan_loose_cards)",
            [],
            |r| (0..6).map(|i| r.get(i)).collect(),
        )?;
        Ok(format!("{}|{}", marks.join("|"), day_key(now)))
    }

    pub fn is_seen(&self, fingerprint: &str) -> bool {
        *self.seen.lock().unwrap_or_else(PoisonError::into_inner) == fingerprint
    }

    /// Both halves of a pass on one connection.
    pub fn pass(&self, db: &Connection, rules: &dyn PlanRules, now: i64) -> Vec<Value> {
        self.store(db, Self::compute_pass(db, rules, now))
    }

    /// One pass over every big card, on a reader: nothing is written.
    pub fn compute_pass(db: &Connection, rules: &dyn PlanRules, now: i64) -> Result<Pass, Failed> {
        let fingerprint = Self::fingerprint(db, now)?;
        let groups = big_card_groups(db, None)?;
        let alive: HashSet<(&str, &str)> = groups.iter().map(|g| (g.project_id.as_str(), g.key.as_str())).collect();
        let mut query = db.prepare("SELECT project_id, title_key FROM plan_forecasts")?;
        let held = query.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?.collect::<Result<Vec<_>, _>>()?;
        let gone = held.into_iter().filter(|(p, k)| !alive.contains(&(p.as_str(), k.as_str()))).collect();
        Ok(Pass { fingerprint, rows: compute(db, rules, now, &groups)?, gone })
    }

    /// Writes a pass, in one short transaction on the writer. Answers the forecasts
    /// that changed; a failure leaves every stored one marked as stale, with its last
    /// good figures, and the next round tries again.
    pub fn store(&self, db: &Connection, pass: Result<Pass, Failed>) -> Vec<Value> {
        match pass.and_then(|pass| pass.write(db)) {
            Ok((fingerprint, changed)) => {
                *self.seen.lock().unwrap_or_else(PoisonError::into_inner) = fingerprint;
                changed
            }
            Err(error) => {
                eprintln!("[plan-forecast] computation failed: {error}");
                mark_failed(db).unwrap_or_else(|error| {
                    eprintln!("[plan-forecast] failure not written: {error}");
                    Vec::new()
                })
            }
        }
    }

    /// The forecast of a big card never seen, computed on the spot, on a reader.
    /// `None` = no such big card.
    pub fn compute_one(db: &Connection, rules: &dyn PlanRules, now: i64, project_id: &str, title: &str) -> Result<Option<One>, Failed> {
        let key = title_key(title);
        let Some(group) = big_card_groups(db, Some(project_id))?.into_iter().find(|g| g.key == key) else { return Ok(None) };
        match compute(db, rules, now, std::slice::from_ref(&group)) {
            Ok(found) => Ok(found.into_iter().next().map(|row| One { forecast: row.forecast.clone(), row: Some(row) })),
            Err(error) => {
                eprintln!("[plan-forecast] computation failed: {error}");
                let failed = json!({
                    "projectId": project_id, "title": group.title, "done": 0, "total": 0, "working": 0, "waiting": 0, "branches": [],
                    "eta90": null, "firstEta90": null, "delayHours": null, "doneAt": null, "errorHours": null, "brake": null,
                    "trends": { "closedPerDay": [], "lifeHours": [], "bounceShare": [] }, "computedAt": iso_time(now), "failed": true,
                });
                Ok(Some(One { forecast: failed, row: None }))
            }
        }
    }
}

/// What a pass found, for [`Forecaster::store`].
pub struct Pass {
    fingerprint: String,
    rows: Vec<Computed>,
    /// A big card that is gone takes its row with it.
    gone: Vec<(String, String)>,
}

impl Pass {
    fn write(self, db: &Connection) -> Result<(String, Vec<Value>), Failed> {
        let change = db.unchecked_transaction()?;
        for (project, key) in &self.gone {
            change.execute("DELETE FROM plan_forecasts WHERE project_id = ? AND title_key = ?", [project, key])?;
        }
        self.rows.iter().try_for_each(|row| write_row(&change, row))?;
        change.commit()?;
        Ok((self.fingerprint, self.rows.into_iter().filter(|row| row.news).map(|row| row.forecast).collect()))
    }
}

/// One forecast asked for before any pass saw its big card.
pub struct One {
    pub forecast: Value,
    row: Option<Computed>,
}

impl One {
    /// Keeps it, on the writer. Answers whether it is news.
    pub fn store(&self, db: &Connection) -> Result<bool, Failed> {
        let Some(row) = &self.row else { return Ok(false) };
        write_row(db, row)?;
        Ok(row.news)
    }
}

/// Every stored forecast says it is stale; the figures stay the last good ones.
fn mark_failed(db: &Connection) -> Result<Vec<Value>, Failed> {
    let mut query = db.prepare("SELECT project_id, title_key, payload FROM plan_forecasts")?;
    let held = query.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<Result<Vec<(String, String, String)>, _>>()?;
    let mut told = Vec::new();
    for (project, key, payload) in held {
        let Ok(mut forecast) = serde_json::from_str::<Value>(&payload) else { continue };
        forecast["failed"] = json!(true);
        db.execute("UPDATE plan_forecasts SET payload = ? WHERE project_id = ? AND title_key = ?", [&stringify(&forecast), &project, &key])?;
        told.push(forecast);
    }
    Ok(told)
}
