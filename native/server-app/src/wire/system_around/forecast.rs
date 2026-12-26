//! The forecast of every big card (`server/services/plan-forecast.ts`), kept
//! ready in `plan_forecasts`: a read is one row. A pass computes only if board,
//! Plan or day changed. No model.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::{params, Connection, OptionalExtension};
use topics_server_shared::services::daemon_state::date_parse;
use topics_server_system_around::product::plan_store::PlanError;
use topics_server_system_around::product::ports::PlanRules;

use super::big_cards::{self, Group};
use super::forecast_cards::{day_of, in_chunks, load_cards, parsed, queue_of, select, text, trends_of, TREND_DAYS};
use super::forecast_math::{enough_for_first_eta, eta_90, number, tenth, HOUR_MS};
use super::Rules;
use crate::App;

const EVERY: Duration = Duration::from_secs(600);
const FIRST_PASS: Duration = Duration::from_secs(90);

struct Stored {
    first_eta: Option<String>,
    brake_day: Option<String>,
    brake_label: Option<String>,
    payload: String,
}

fn stored(db: &Connection, project_id: &str, key: &str) -> Result<Option<Stored>, PlanError> {
    let sql = "SELECT first_eta90, brake_day, brake_label, payload FROM plan_forecasts WHERE project_id = ? AND title_key = ?";
    let row = db.query_row(sql, [project_id, key], |r| Ok(Stored { first_eta: r.get(0)?, brake_day: r.get(1)?, brake_label: r.get(2)?, payload: r.get(3)? }));
    Ok(row.optional()?)
}

/// Computes and saves the forecasts of `groups`; `changed` gets the news.
fn compute(db: &Connection, groups: &[Group], now: f64, changed: &mut Vec<Value>) -> Result<Vec<Value>, PlanError> {
    let now_iso = iso_time(now as i64);
    let cards = load_cards(db, groups)?;
    let ids = |done: bool| -> Vec<String> {
        cards.iter().filter(|(c, _)| (text(c, "status") == "done") == done).map(|(c, _)| text(c, "id").to_string()).collect()
    };
    let since = iso_time((now - (TREND_DAYS as f64 + 1.0) * 24.0 * HOUR_MS) as i64);
    // Whole threads for open cards (the wait rule reads them), recent moves for closed ones.
    let columns = "task_id, content, kind, author, message_id, quiet, created_at";
    let mut rows = in_chunks(db, &ids(false), |m| format!("SELECT {columns} FROM task_comments WHERE task_id IN ({m}) ORDER BY created_at, rowid"), &[])?;
    rows.extend(in_chunks(
        db,
        &ids(true),
        |m| format!("SELECT {columns} FROM task_comments WHERE task_id IN ({m}) AND kind = 'status' AND created_at >= ?"),
        &[since.as_str()],
    )?);
    let mut history: HashMap<String, Vec<Value>> = HashMap::new();
    for row in rows {
        history.entry(text(&row, "task_id").to_string()).or_default().push(row);
    }

    let rules = Rules(db);
    let owners = rules.owner_names();
    let today = day_of(db, now, 0);
    let mut results = Vec::new();
    for (g, group) in groups.iter().enumerate() {
        let mut hours: Vec<(&str, f64)> = Vec::new();
        let (mut working, mut waiting) = (0u32, 0u32);
        let mut mine: Vec<&Value> = Vec::new();
        let mut branches = Vec::new();
        for (b, branch) in group.branches.iter().enumerate() {
            let (mut done, mut total, mut busy, mut asked) = (0u32, 0u32, 0u32, 0u32);
            for (card, _) in cards.iter().filter(|(_, at)| *at == (g, b)) {
                mine.push(card);
                total += 1;
                if text(card, "status") == "done" {
                    done += 1;
                    continue;
                }
                let thread = history.get(text(card, "id")).map_or(&[][..], Vec::as_slice);
                let (is_working, queue, since) = queue_of(db, &rules, card, thread, &owners, now);
                busy += u32::from(is_working);
                asked += u32::from(queue == Some("waiting_person"));
                if let Some(queue) = queue {
                    let spent = (now - date_parse(since)).max(0.0) / HOUR_MS;
                    match hours.iter_mut().find(|h| h.0 == queue) {
                        Some(h) => h.1 += spent,
                        None => hours.push((queue, spent)),
                    }
                }
            }
            working += busy;
            waiting += asked;
            branches.push(json!({ "areaId": branch.area_id, "area": branch.area, "done": done, "total": total, "working": busy, "waiting": asked }));
        }
        let total = mine.len();
        let is_done = |c: &&&Value| text(c, "status") == "done";
        let done = mine.iter().filter(is_done).count();
        let closed: Vec<f64> = mine.iter().filter(is_done).map(|c| parsed(c, "completed_at")).filter(|t| t.is_finite()).collect();
        let prior = stored(db, &group.project_id, &group.key)?;

        let eta = eta_90(&closed, total - done, now).map(|ms| iso_time(ms as i64));
        let first = prior.as_ref().and_then(|p| p.first_eta.clone()).or_else(|| eta.clone().filter(|_| enough_for_first_eta(&closed, total - done, now)));
        let done_at = (total > 0 && done == total && !closed.is_empty()).then(|| iso_time(closed.iter().copied().fold(f64::MIN, f64::max) as i64));
        let end = done_at.clone().or_else(|| eta.clone());
        let delay = match (&end, &first) {
            (Some(end), Some(first)) => number(tenth((date_parse(end) - date_parse(first)) / HOUR_MS)),
            _ => Value::Null,
        };

        // One brake a day: the queue chosen first stays until tomorrow, its hours stay current.
        let mut label = prior.as_ref().filter(|p| p.brake_day.as_deref() == Some(today.as_str())).and_then(|p| p.brake_label.clone());
        if label.is_none() {
            let mut most = 0.0;
            for &(queue, h) in &hours {
                if h > most {
                    most = h;
                    label = Some(queue.to_string());
                }
            }
        }
        let spent = label.as_deref().and_then(|l| hours.iter().find(|h| h.0 == l)).map_or(0.0, |h| tenth(h.1));
        let brake = label.as_ref().filter(|_| spent > 0.0).map(|l| json!({ "label": l, "hours": number(spent) }));

        let forecast = json!({
            "projectId": group.project_id, "title": group.title, "done": done, "total": total, "working": working, "waiting": waiting,
            "branches": branches, "eta90": eta, "firstEta90": first, "delayHours": delay, "doneAt": done_at,
            "errorHours": if done_at.is_some() { delay.clone() } else { Value::Null }, "brake": brake,
            "trends": trends_of(db, &mine, &history, now), "computedAt": now_iso, "failed": false,
        });
        let payload = forecast.to_string();
        db.execute(
            "INSERT INTO plan_forecasts (project_id, title_key, first_eta90, brake_day, brake_label, payload, computed_at)
             VALUES (?,?,?,?,?,?,?)
             ON CONFLICT(project_id, title_key) DO UPDATE SET first_eta90 = excluded.first_eta90, brake_day = excluded.brake_day,
               brake_label = excluded.brake_label, payload = excluded.payload, computed_at = excluded.computed_at",
            params![group.project_id, group.key, first, label.as_ref().map(|_| &today), label, payload, now_iso],
        )?;
        // A new `computedAt` alone is not news.
        let same = prior.and_then(|p| serde_json::from_str::<Value>(&p.payload).ok()).is_some_and(|mut before| {
            before["computedAt"] = json!(now_iso);
            before == forecast
        });
        if !same {
            changed.push(forecast.clone());
        }
        results.push(forecast);
    }
    Ok(results)
}

fn tell(app: &App, forecasts: Vec<Value>) {
    for forecast in forecasts {
        let (project, title) = (forecast["projectId"].clone(), forecast["title"].clone());
        app.ctx.events.publish(json!({ "type": "plan:forecast", "projectId": project, "title": title, "forecast": forecast }));
    }
}

/// The stored forecast, computed on the spot for a big card never seen; `None`:
/// no such big card. Blocks.
pub(super) fn read(app: &App, project_id: &str, title: &str) -> Result<Option<Value>, String> {
    let key = big_cards::title_key(title);
    let mut changed = Vec::new();
    let found = app.ctx.db.write_blocking(|db| {
        Ok((|| -> Result<Option<Value>, PlanError> {
            if let Some(row) = stored(db, project_id, &key)? {
                return Ok(serde_json::from_str(&row.payload).ok());
            }
            let group: Vec<Group> = big_cards::groups(db, Some(project_id))?.into_iter().filter(|g| g.key == key).collect();
            if group.is_empty() {
                return Ok(None);
            }
            Ok(compute(db, &group, now_ms() as f64, &mut changed)?.pop())
        })())
    });
    let forecast = found.map_err(|e| e.to_string())?.map_err(|e| format!("{e:?}"))?;
    tell(app, changed);
    Ok(forecast)
}

/// One pass over every big card. `seen` is the fingerprint of the last good one.
fn pass_over(db: &Connection, seen: &str, changed: &mut Vec<Value>) -> Result<Option<String>, PlanError> {
    let now = now_ms() as f64;
    let sql = "SELECT (SELECT COUNT(*) || '/' || IFNULL(MAX(updated_at), '') FROM tasks) || '|' ||
              (SELECT IFNULL(MAX(rowid), 0) FROM task_comments) || '|' ||
              (SELECT COUNT(*) || '/' || IFNULL(MAX(updated_at), '') FROM plan_milestones) || '|' ||
              (SELECT COUNT(*) || '/' || IFNULL(MAX(updated_at), '') FROM plan_areas) || '|' ||
              (SELECT COUNT(*) || '/' || IFNULL(MAX(created_at), '') FROM plan_task_links) || '|' ||
              (SELECT COUNT(*) || '/' || IFNULL(MAX(created_at), '') FROM plan_loose_cards)";
    let mark: String = db.query_row(sql, [], |r| r.get(0))?;
    let mark = format!("{mark}|{}", day_of(db, now, 0));
    if mark == seen {
        return Ok(None);
    }
    let groups = big_cards::groups(db, None)?;
    // A big card that is gone takes its row with it.
    for row in select(db, "SELECT project_id, title_key FROM plan_forecasts", &[])? {
        let (project, key) = (text(&row, "project_id"), text(&row, "title_key"));
        if !groups.iter().any(|g| g.project_id == project && g.key == key) {
            db.execute("DELETE FROM plan_forecasts WHERE project_id = ? AND title_key = ?", [project, key])?;
        }
    }
    let tx = db.unchecked_transaction()?;
    compute(&tx, &groups, now, changed)?;
    tx.commit()?;
    Ok(Some(mark))
}

/// Every stored forecast says it is stale; the figures stay the last good ones.
fn mark_failed(db: &Connection, changed: &mut Vec<Value>) -> Result<(), PlanError> {
    for row in select(db, "SELECT project_id, title_key, payload FROM plan_forecasts", &[])? {
        let Ok(mut forecast) = serde_json::from_str::<Value>(text(&row, "payload")) else { continue };
        forecast["failed"] = json!(true);
        db.execute(
            "UPDATE plan_forecasts SET payload = ? WHERE project_id = ? AND title_key = ?",
            [forecast.to_string().as_str(), text(&row, "project_id"), text(&row, "title_key")],
        )?;
        changed.push(forecast);
    }
    Ok(())
}

pub(super) fn pass(app: &App, seen: &Mutex<String>) {
    let mut seen = seen.lock().unwrap_or_else(PoisonError::into_inner);
    let mut changed = Vec::new();
    let done = app.ctx.db.write_blocking(|db| Ok(pass_over(db, &seen, &mut changed)));
    match done {
        Ok(Ok(Some(mark))) => *seen = mark,
        Ok(Ok(None)) => return,
        failed => {
            // The mark stays: the next round tries again.
            eprintln!("[plan-forecast] pass failed: {failed:?}");
            changed.clear();
            let _ = app.ctx.db.write_blocking(|db| Ok(mark_failed(db, &mut changed)));
        }
    }
    tell(app, changed);
}

/// A pass every ten minutes.
pub(super) fn start(app: &Arc<App>) {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
    let weak = Arc::downgrade(app);
    let seen = Arc::new(Mutex::new(String::new()));
    runtime.spawn(async move {
        tokio::time::sleep(FIRST_PASS).await;
        loop {
            let Some(app) = weak.upgrade() else { return };
            let seen = seen.clone();
            let _ = tokio::task::spawn_blocking(move || pass(&app, &seen)).await;
            tokio::time::sleep(EVERY).await;
        }
    });
}

#[cfg(test)]
#[path = "forecast_tests.rs"]
mod tests;
