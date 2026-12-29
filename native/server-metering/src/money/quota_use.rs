//! `server/usage/quota-use.ts`: the Usage page's one reading (USAGE-40).
//!
//! Sums are floats: days oldest first and cells in the order they were met, as
//! Bun walks them, or the last digit differs.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, LazyLock};

use regex::Regex;
use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, params, Connection};
use topics_server_shared::server::device_time_zone::start_of_day_ms;
use topics_server_shared::shared::relay_http::js_trim;

use super::history::{points_per_hour, quota_rises, read_history, split_points, QuotaRise, QuotaSample, HOUR_MS};
use super::js::{self, column_text, filled, num};
use super::message_quota::on_claude_plan;
use super::people::author_index;
use super::ports::Workspace;
use super::project_calls::{collect_project_calls, CollectOptions, QuotaCall, TranscriptFile};
use super::project_quota::build_folder_resolver;
use super::quota_use_days::{Cell, DayBook, DayStore};
use super::quota_use_views::{hour_of, pace_of, read_window, week_of, Names, Ordered};
use super::transcripts::TranscriptCalls;

const QUOTA_USE_DAYS: [usize; 3] = [1, 7, 30];
/// The first run after an install covers the week the page opens on.
pub const FIRST_DAYS: usize = 7;
/// A day closes an hour after its end: the last lines of a transcript are written by then.
const CLOSE_AFTER_MS: f64 = HOUR_MS;

/// `parseQuotaUseDays`: the window asked for, the week for anything else.
pub fn parse_quota_use_days(raw: Option<&str>) -> usize {
    let n = raw.map_or(0.0, |r| js::to_number(&Value::from(r)));
    QUOTA_USE_DAYS.into_iter().find(|d| *d as f64 == n).unwrap_or(7)
}

/// One name per model: no context mark, no date, no vendor in front.
fn model_key(model: Option<&str>) -> Option<String> {
    static VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"-v[0-9]+$").expect("pattern"));
    static DATE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"-[0-9]{8}$").expect("pattern"));
    let id = js_trim(model.unwrap_or("")).to_lowercase();
    if id.is_empty() {
        return None;
    }
    let from = id.rfind("claude-").map_or(id.as_str(), |at| &id[at..]);
    let head = from.split(['[', '@', ':']).next().unwrap_or("");
    Some(DATE.replace(&VERSION.replace(head, ""), "").into_owned())
}

struct Named {
    call: QuotaCall,
    person: Option<String>,
    request: Option<String>,
    request_text: String,
}

struct Record {
    person: Option<String>,
    label: Option<String>,
    purpose: Option<String>,
}

fn records_of(db: &Connection, since_ms: f64, until_ms: f64) -> rusqlite::Result<HashMap<String, Record>> {
    let mut stmt = db.prepare(
        "SELECT id, author_person_id pid, label, purpose FROM usage_records WHERE timestamp > ? AND timestamp <= ? AND measured = 1",
    )?;
    let rows = stmt.query_map(params![js::bind(since_ms), js::bind(until_ms)], |r| {
        Ok((column_text(r, 0)?.unwrap_or_default(), Record { person: column_text(r, 1)?, label: column_text(r, 2)?, purpose: column_text(r, 3)? }))
    })?;
    rows.collect()
}

/// Every call with its author and request, as `people.rs` finds them.
fn with_authors(db: &Connection, calls: Vec<QuotaCall>, since_ms: f64, until_ms: f64) -> rusqlite::Result<Vec<Named>> {
    let (_, authors) = author_index(db, since_ms, until_ms)?;
    let records = records_of(db, since_ms, until_ms)?;
    Ok(calls
        .into_iter()
        .map(|call| {
            let record = call.asked.as_ref().and_then(|a| filled(a.record_id.as_deref())).and_then(|id| records.get(id));
            let written = record.and_then(|r| filled(r.person.as_deref()));
            let mark = call.asked.as_ref().filter(|_| written.is_none()).and_then(|a| authors.at(&a.session_key, a.at_ms));
            let person = record.and_then(|r| r.person.clone()).or_else(|| mark.and_then(|m| m.person_id.clone()));
            let request = mark.and_then(|m| m.message_id.clone());
            let request_text = mark
                .and_then(|m| filled(Some(&m.text)))
                .or_else(|| record.and_then(|r| filled(r.label.as_deref().map(js_trim))))
                .or_else(|| record.and_then(|r| filled(r.purpose.as_deref())))
                .unwrap_or("")
                .to_string();
            Named { call, person, request, request_text }
        })
        .collect())
}

#[derive(Debug, Clone, Copy)]
struct Day {
    start_ms: i64,
    end_ms: i64,
}

impl Day {
    fn holds(&self, ms: f64) -> bool {
        hour_of(ms) >= hour_of(self.start_ms as f64) && hour_of(ms) < hour_of(self.end_ms as f64)
    }
}

/// `path` without trailing separators, its last segment.
fn base_name(path: Option<&str>) -> &str {
    path.unwrap_or("").trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or("")
}

/// The calls of one day folded into cells: what the four views need and no more.
fn count_day(day: Day, calls: &[Named], rises: &[QuotaRise]) -> DayBook {
    let mut cells: Ordered<Cell> = Ordered::default();
    let mut seen = HashSet::new();
    for n in calls {
        let c = &n.call;
        if !day.holds(c.ts) {
            continue;
        }
        if c.weight > 0.0 {
            seen.insert(hour_of(c.ts));
        }
        let model = model_key(c.model.as_deref());
        let project = c.project_id.as_deref();
        let id = [
            project.unwrap_or(""),
            c.family,
            c.chat_id.as_deref().unwrap_or(""),
            model.as_deref().unwrap_or(""),
            n.person.as_deref().unwrap_or(""),
            n.request.as_deref().unwrap_or(&n.request_text),
        ]
        .join("\u{0}");
        let cell = cells.entry(id, || Cell {
            project: project.map(str::to_string),
            project_name: filled(project).map_or_else(String::new, |p| filled(Some(base_name(c.project_path.as_deref()))).unwrap_or(p).to_string()),
            hand: c.family == "personal",
            chat: c.chat_id.as_deref().map(str::to_string),
            model: model.clone(),
            person: n.person.clone(),
            request: n.request.clone(),
            request_text: n.request_text.clone(),
            points: 0.0,
            calls: 0.0,
            last_at_ms: 0.0,
        });
        cell.points += c.points.unwrap_or(0.0);
        cell.calls += 1.0;
        cell.last_at_ms = cell.last_at_ms.max(c.ts);
    }
    let mut book = DayBook { v: 1, start_ms: day.start_ms, total: 0.0, unseen: 0.0, unseen_last_ms: None, cells: cells.items };
    for r in rises.iter().filter(|r| day.holds(r.t_ms)) {
        book.total += r.points;
        if seen.contains(&hour_of(r.t_ms)) {
            continue;
        }
        book.unseen += r.points;
        book.unseen_last_ms = Some(book.unseen_last_ms.unwrap_or(0.0).max(r.t_ms));
    }
    book
}

/// When a Claude week was read, ms, oldest first.
fn read_times(history: &[QuotaSample], now: f64) -> Vec<f64> {
    let mut out: Vec<f64> = history
        .iter()
        .filter(|l| {
            l.t * 1000.0 <= now
                && l.s.iter().any(|(k, v)| k.starts_with("claude|") && k.ends_with("|7d") && v.as_f64().is_some_and(f64::is_finite))
        })
        .map(|l| l.t * 1000.0)
        .collect();
    out.sort_by(f64::total_cmp);
    out
}

fn names_of(db: &Connection, sql: &str) -> rusqlite::Result<HashMap<String, String>> {
    let mut stmt = db.prepare(sql)?;
    let rows = stmt.query_map([], |r| Ok((column_text(r, 0)?.unwrap_or_default(), column_text(r, 1)?.unwrap_or_default())))?;
    rows.collect()
}

pub struct QuotaUseInput<'a> {
    pub now: f64,
    pub zone: &'a str,
    pub history_file: &'a Path,
    pub files: &'a [TranscriptFile],
    pub home: &'a Path,
    pub worktrees_root: &'a Path,
    /// Where closed days are kept; without one every day is counted again.
    pub store: Option<&'a DayStore>,
    /// Closed days counted in one run, the newest first; the rest stays pending.
    pub first_days: Option<usize>,
}

/// The three windows, keyed "1", "7" and "30".
pub fn quota_use(db: &Connection, workspace: Arc<dyn Workspace>, reader: &mut TranscriptCalls, o: &QuotaUseInput<'_>) -> Result<Value, String> {
    let said = |e: rusqlite::Error| e.to_string();
    let now = o.now;
    let now_i = now as i64;
    // The days of the longest window, newest first: today, then the ones already over.
    let days = (0..30)
        .map(|back| {
            let end_ms = if back == 0 { (hour_of(now) + 1) * HOUR_MS as i64 } else { start_of_day_ms(now_i, back - 1, o.zone)? };
            Ok(Day { start_ms: start_of_day_ms(now_i, back, o.zone)?, end_ms })
        })
        .collect::<Result<Vec<_>, String>>()?;
    let history = read_history(o.history_file);
    let reads = history.as_deref().map(|h| read_times(h, now)).unwrap_or_default();
    let mut out = serde_json::Map::new();
    let Some(history) = history.filter(|_| !reads.is_empty()) else {
        for n in QUOTA_USE_DAYS {
            out.insert(
                n.to_string(),
                json!({
                    "days": n, "sinceMs": days[n - 1].start_ms, "at": num(now), "read": false, "readFromMs": null, "pendingDays": 0,
                    "total": 0, "week": [], "pace": pace_of(now, &[], &[]), "views": {"project": [], "account": [], "model": [], "person": []},
                }),
            );
        }
        return Ok(Value::Object(out));
    };
    let first_day = start_of_day_ms(now_i, 34, o.zone)? as f64;
    let rises = quota_rises(&history, first_day, now);
    let mut books: Vec<Option<DayBook>> = days
        .iter()
        .enumerate()
        .map(|(i, day)| {
            // The day kept from before, when it is still what the history says.
            let book = o.store.filter(|_| i > 0)?.read(day.start_ms)?;
            let total = rises.iter().fold(0.0, |s, r| if day.holds(r.t_ms) { s + r.points } else { s });
            ((total - book.total).abs() < 0.001).then_some(book)
        })
        .collect();
    // Today and the newest days not kept yet, counted together: their calls are read in one pass.
    // The rest goes in a single pass: every pass reads again the transcripts still being written.
    let fresh = books.iter().all(Option::is_none);
    let limit = o.first_days.filter(|_| fresh).unwrap_or(days.len()).saturating_add(1);
    let missing: Vec<usize> = (0..days.len()).filter(|i| books[*i].is_none()).take(limit).collect();
    let oldest = days[*missing.last().expect("today is never kept")];
    let since_ms = hour_of(oldest.start_ms as f64) as f64 * HOUR_MS - 1.0;
    let resolver = build_folder_resolver(db, workspace.clone(), o.home, o.worktrees_root).map_err(said)?;
    let options = CollectOptions { since_ms, until_ms: now, files: o.files };
    let mut claude = collect_project_calls(db, workspace.as_ref(), &resolver, reader, &options).map_err(said)?;
    // A GPT turn took nothing from a Claude week.
    claude.retain(|c| c.model.as_deref().is_none_or(|m| on_claude_plan(Some("topics"), Some(m))));
    split_points(&mut claude, &points_per_hour(&history, first_day, now));
    let calls = with_authors(db, claude, since_ms, now).map_err(said)?;
    for i in missing {
        let book = count_day(days[i], &calls, &rises);
        if let Some(store) = o.store.filter(|_| i > 0 && now >= days[i].end_ms as f64 + CLOSE_AFTER_MS) {
            store.write(&book);
        }
        books[i] = Some(book);
    }
    let names = Names {
        people: names_of(db, "SELECT id, display_name name FROM people").map_err(said)?,
        chats: names_of(db, "SELECT id, name FROM topics").map_err(said)?,
    };
    let week = week_of(now_i, o.zone, &rises, &reads)?;
    let pace = pace_of(now, &rises, &reads);
    // Counted without a gap from today back: a window never adds up days around a hole.
    let counted: Vec<&DayBook> = books.iter().map_while(Option::as_ref).collect();
    for n in QUOTA_USE_DAYS {
        let have = n.min(counted.len());
        let list: Vec<&DayBook> = counted[..have].iter().rev().copied().collect();
        let mut window = read_window(n, days[have - 1].start_ms, days[0].end_ms, &list, &rises, &names);
        window["sinceMs"] = days[n - 1].start_ms.into();
        window["pendingDays"] = (n - have).into();
        window["at"] = num(now);
        window["read"] = true.into();
        window["readFromMs"] = num(reads[0]);
        window["week"] = week.clone().into();
        window["pace"] = pace.clone();
        out.insert(n.to_string(), window);
    }
    Ok(Value::Object(out))
}
