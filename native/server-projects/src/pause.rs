//! The quota routes of a project (`quota-limit` POST and `quota/...`), with
//! `server/services/project-pause.ts`. The limit itself is stored and read by the
//! metering crate; the points of the last 24 h come from its reading.

use std::path::{Path, PathBuf};

use chrono::{Local, NaiveTime, TimeZone};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use topics_server_metering::money::history::usage_history_file;
use topics_server_metering::money::ports::Workspace;
use topics_server_metering::money::project_limit::{self, LimitSetting, LimitUnit};

use crate::{js, quota, Env, Outcome, Reply, Request};

const CONTINUE_GRACE_PCT: f64 = 10.0;
const CONTINUE_GRACE_CENTS: f64 = 100.0;
const NOT_WIRED: &str = "not wired: metering::SharedProjectQuota";

/// The reading of the points the host could give before the request.
pub enum Meter {
    /// Nothing in this server counts the points yet.
    NotWired,
    /// `ProjectQuotaResult` of the shared reading; `None` when the count failed
    /// or has not run.
    Read(Option<Value>),
}

/// What the request changed besides the database and the frames.
#[derive(Debug, Default, PartialEq)]
pub struct Effects {
    /// `fireProjectResumed`.
    pub resumed: Option<String>,
    /// `forgetSharedProjectQuota`.
    pub forget_reading: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum QuotaRoute<'a> {
    SetLimit,
    Pause(&'a str),
    Continue(&'a str),
    Extend(&'a str),
    Hold(&'a str),
}

/// SECURITY: as in Bun, none of these asks whether the caller sees the project:
/// a paired device that is not a guest may pause, reopen or raise the limit of
/// one hidden from it, knowing its id or folder. Kept, and reported.
pub fn route<'a>(method: &str, path: &'a str) -> Option<QuotaRoute<'a>> {
    let parts: Vec<&str> = path.split('/').collect();
    Some(match (method, parts.as_slice()) {
        ("POST", ["", "api", "projects", "quota-limit"]) => QuotaRoute::SetLimit,
        ("GET", ["", "api", "projects", id, "quota", "pause"]) => QuotaRoute::Pause(id),
        ("POST", ["", "api", "projects", id, "quota", "continue"]) => QuotaRoute::Continue(id),
        ("POST", ["", "api", "projects", id, "quota", "extend"]) => QuotaRoute::Extend(id),
        ("POST", ["", "api", "projects", id, "quota", "hold"]) => QuotaRoute::Hold(id),
        _ => return None,
    })
}

/// The limits ask their workspace for the id of a path and nothing else: the
/// rest of the trait belongs to the count of the points, which is not done here.
pub(crate) struct Ids;

impl Workspace for Ids {
    fn project_id_for_path(&self, path: &str) -> String {
        quota::project_id(path)
    }
    fn board_project_for_session(&self, _: &Connection, _: &str) -> rusqlite::Result<Option<String>> {
        Err(rusqlite::Error::InvalidQuery)
    }
    fn channel_only_people(&self, _: &Connection) -> rusqlite::Result<std::collections::HashSet<String>> {
        Err(rusqlite::Error::InvalidQuery)
    }
    fn is_channel_icon(&self, _: &str) -> bool {
        false
    }
    fn find_claude_transcript(&self, _: &str, _: &str) -> Option<PathBuf> {
        None
    }
    fn claude_transcript_path(&self, _: &str, _: &str) -> PathBuf {
        PathBuf::new()
    }
    fn newest_claude_opus(&self) -> String {
        String::new()
    }
    fn worktrees_root(&self) -> PathBuf {
        PathBuf::new()
    }
}

pub(crate) fn setting(db: &Connection, project_id: &str) -> rusqlite::Result<LimitSetting> {
    project_limit::shared().setting(db, &Ids, project_id, topics_server_core::js::now_ms() as f64)
}

/// `limitAnswer`.
pub(crate) fn limit_answer(db: &Connection, project_id: &str) -> rusqlite::Result<Value> {
    let s = setting(db, project_id)?;
    let number = |v: Option<f64>| v.map_or(Value::Null, js::number);
    Ok(json!({ "limit": number(s.limit), "unit": s.unit.as_str(), "value": number(s.value), "chosen": s.chosen }))
}

/// The measured points of one project, in the unit its limit is in now. `Err`:
/// they cannot be known here.
fn points(meter: &Meter, history: &Path, project_id: &str, unit: LimitUnit) -> Result<Option<f64>, ()> {
    match meter {
        Meter::Read(data) => {
            let field = if unit == LimitUnit::Currency { "brakeCents24h" } else { "brakePoints24h" };
            Ok(data
                .as_ref()
                .and_then(|d| d["projects"].as_array())
                .and_then(|rows| rows.iter().find(|r| r["projectId"].as_str() == Some(project_id)))
                .and_then(|r| r[field].as_f64()))
        }
        // Without a quota history Bun has no points either; spend in currency needs the count.
        Meter::NotWired if unit != LimitUnit::Currency && !history.exists() => Ok(None),
        Meter::NotWired => Err(()),
    }
}

struct Row {
    paused_at: Option<String>,
    continued_until_pct: Option<f64>,
    hold_until: Option<i64>,
    limit_24h_pct: Option<f64>,
    limit_none: bool,
}

fn read_row(db: &Connection, project_id: &str) -> rusqlite::Result<Option<Row>> {
    let number = |v: rusqlite::types::ValueRef<'_>| match v {
        rusqlite::types::ValueRef::Integer(i) => Some(i as f64),
        rusqlite::types::ValueRef::Real(f) => Some(f),
        _ => None,
    };
    db.query_row(
        "SELECT paused_at, continued_until_pct, hold_until, limit_24h_pct, limit_none FROM project_quota WHERE project_id = ?",
        [project_id],
        |r| {
            Ok(Row {
                paused_at: r.get(0)?,
                continued_until_pct: number(r.get_ref(1)?),
                hold_until: number(r.get_ref(2)?).map(|f| f as i64),
                limit_24h_pct: number(r.get_ref(3)?),
                limit_none: number(r.get_ref(4)?) == Some(1.0),
            })
        },
    )
    .optional()
}

/// `pauseState`, on the limit already resolved.
fn state(row: Option<&Row>, points: Option<f64>, now: i64, limit: Option<f64>) -> (bool, Option<&'static str>) {
    if row.and_then(|r| r.hold_until).is_some_and(|hold| now < hold) {
        return (true, Some("hold-until-tomorrow"));
    }
    let (Some(points), Some(limit)) = (points, limit) else { return (false, None) };
    if points <= limit || row.and_then(|r| r.continued_until_pct).is_some_and(|c| points < c) {
        return (false, None);
    }
    (true, Some("limit"))
}

struct Info {
    paused: bool,
    reason: Option<&'static str>,
    limit: Option<f64>,
    points: Option<f64>,
    unit: &'static str,
}

impl Info {
    /// The body of `GET quota/pause`, which is also the frame without its type.
    fn value(&self, project_id: &str) -> Value {
        let number = |v: Option<f64>| v.map_or(Value::Null, js::number);
        json!({
            "projectId": project_id, "paused": self.paused, "reason": self.reason,
            "limit": number(self.limit), "points24h": number(self.points), "measureUnit": self.unit,
        })
    }
}

/// `projectPauseInfo`: fail open on any error.
fn info(db: &Connection, project_id: &str, points: Option<f64>) -> Info {
    let read = || -> rusqlite::Result<Info> {
        let row = read_row(db, project_id)?;
        let s = setting(db, project_id)?;
        let (paused, reason) = state(row.as_ref(), points, topics_server_core::js::now_ms(), s.limit);
        let unit = if s.unit == LimitUnit::Currency { "currency" } else { "points" };
        Ok(Info { paused, reason, limit: s.limit, points, unit })
    };
    read().unwrap_or(Info { paused: false, reason: None, limit: None, points: None, unit: "points" })
}

fn frame(db: &Connection, project_id: &str, points: Option<f64>) -> Value {
    let mut out = json!({ "type": "project:quota" });
    if let (Some(out), Value::Object(body)) = (out.as_object_mut(), info(db, project_id, points).value(project_id)) {
        out.extend(body);
    }
    out
}

/// The three columns the brake writes; `None` keeps what is there.
#[derive(Default)]
struct Patch {
    paused_at: Option<Option<String>>,
    continued_until_pct: Option<Option<f64>>,
    hold_until: Option<Option<i64>>,
}

fn upsert(db: &Connection, project_id: &str, patch: Patch) -> rusqlite::Result<()> {
    let row = read_row(db, project_id)?;
    let row = row.as_ref();
    db.execute(
        "INSERT INTO project_quota (project_id, limit_24h_pct, limit_none, paused_at, continued_until_pct, hold_until, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET limit_24h_pct = excluded.limit_24h_pct, \
         limit_none = excluded.limit_none, paused_at = excluded.paused_at, continued_until_pct = excluded.continued_until_pct, \
         hold_until = excluded.hold_until, updated_at = excluded.updated_at",
        params![
            project_id,
            row.and_then(|r| r.limit_24h_pct),
            row.is_some_and(|r| r.limit_none),
            patch.paused_at.unwrap_or_else(|| row.and_then(|r| r.paused_at.clone())),
            patch.continued_until_pct.unwrap_or_else(|| row.and_then(|r| r.continued_until_pct)),
            patch.hold_until.unwrap_or_else(|| row.and_then(|r| r.hold_until)),
            js::now_iso(),
        ],
    )?;
    Ok(())
}

/// `reconcilePause`: `Some(true)` opened, `Some(false)` closed.
pub fn reconcile(db: &Connection, project_id: &str, points: Option<f64>) -> rusqlite::Result<Option<bool>> {
    let now = topics_server_core::js::now_ms();
    let row = read_row(db, project_id)?;
    let limit = setting(db, project_id)?.limit;
    let Some(row) = row.as_ref().filter(|r| r.paused_at.as_deref().is_some_and(|p| !p.is_empty())) else {
        if !state(row.as_ref(), points, now, limit).0 {
            return Ok(None);
        }
        upsert(db, project_id, Patch { paused_at: Some(Some(js::now_iso())), ..Patch::default() })?;
        return Ok(Some(true));
    };
    if row.hold_until.is_some_and(|hold| now < hold) {
        return Ok(None);
    }
    if row.hold_until.is_some() {
        upsert(db, project_id, Patch { hold_until: Some(None), ..Patch::default() })?;
    }
    if points.is_none() {
        return Ok(None);
    }
    let unheld = Row { hold_until: None, paused_at: None, ..*row };
    if state(Some(&unheld), points, now, limit).0 {
        return Ok(None);
    }
    upsert(db, project_id, Patch { paused_at: Some(None), ..Patch::default() })?;
    Ok(Some(false))
}

/// Local midnight strictly after now.
fn next_local_midnight() -> i64 {
    let now = Local::now();
    now.date_naive()
        .succ_opt()
        .and_then(|day| Local.from_local_datetime(&day.and_time(NaiveTime::MIN)).earliest())
        // A midnight the clock jumps over: a day from now.
        .map_or(now.timestamp_millis() + 86_400_000, |d| d.timestamp_millis())
}

fn history_file(env: &Env) -> PathBuf {
    usage_history_file(std::env::var("TOPICS_USAGE_HISTORY_DIR").ok().as_deref(), &env.home)
}

fn not_wired() -> (Outcome, Effects) {
    (Reply::error(501, NOT_WIRED).into(), Effects::default())
}

fn done(body: Value, frames: Vec<Value>, effects: Effects) -> (Outcome, Effects) {
    (Outcome { frames, ..Reply::ok(body).into() }, effects)
}

fn set_limit(env: &Env, db: &Connection, request: &Request, meter: &Meter) -> rusqlite::Result<(Outcome, Effects)> {
    let refuse = |message: &str| Ok((Reply::error(400, message).into(), Effects::default()));
    let body: Value = serde_json::from_slice(request.body).unwrap_or(Value::Null);
    let Some(folder) = body.get("path").and_then(Value::as_str).filter(|p| !p.is_empty()) else { return refuse("path required") };
    let asked_unit = match body.get("unit") {
        None => None,
        Some(unit) => match unit.as_str().and_then(LimitUnit::parse) {
            Some(unit) => Some(unit),
            None => return refuse("unit must be pct, points or currency"),
        },
    };
    let project_id = quota::id_of_folder(env, db, folder)?;
    let unit = match asked_unit {
        Some(unit) => unit,
        None => setting(db, &project_id)?.unit,
    };
    let choices: &[Option<u32>] = match unit {
        LimitUnit::Pct => &[None, Some(5), Some(10), Some(20), Some(30), Some(40), Some(50), Some(75), Some(100)],
        LimitUnit::Points => &[None, Some(5), Some(10), Some(15), Some(20), Some(30)],
        LimitUnit::Currency => &[None, Some(500), Some(1000), Some(2500), Some(5000), Some(10000)],
    };
    let limit = match body.get("limit") {
        Some(Value::Null) => Some(None),
        Some(Value::Number(n)) => n.as_f64().filter(|n| choices.contains(&Some(*n as u32)) && n.fract() == 0.0).map(Some),
        _ => None,
    };
    let Some(limit) = limit else {
        // `join` prints `null` as nothing.
        let list: Vec<String> = choices.iter().map(|c| c.map_or(String::new(), |n| n.to_string())).collect();
        return refuse(&format!("limit must be one of {}", list.join(", ")));
    };
    // Asked before anything is written: a half-done answer would be worse than none.
    let Ok(measured) = points(meter, &history_file(env), &project_id, unit.normalize()) else { return Ok(not_wired()) };
    let changed = project_limit::shared().set(db, &Ids, &project_id, limit, Some(unit))?;
    let change = reconcile(db, &project_id, Some(measured.unwrap_or(0.0)))?;
    let frames = change.map(|_| frame(db, &project_id, measured)).into_iter().collect();
    let effects = Effects { resumed: (change == Some(false)).then(|| project_id.clone()), forget_reading: changed };
    Ok(done(limit_answer(db, &project_id)?, frames, effects))
}

fn extend(env: &Env, db: &Connection, request: &Request, meter: &Meter, id: &str) -> rusqlite::Result<(Outcome, Effects)> {
    let body: Value = serde_json::from_slice(request.body).unwrap_or(Value::Null);
    let before = setting(db, id)?;
    let pct = body.get("pct").and_then(Value::as_f64).unwrap_or_else(|| {
        let had = before.value.filter(|v| before.unit == LimitUnit::Pct && *v != 0.0).unwrap_or(10.0);
        (had + 10.0).min(100.0)
    });
    if !pct.is_finite() || pct <= 0.0 || pct > 100.0 {
        return Ok((Reply::error(400, "pct must be a number from 1 to 100").into(), Effects::default()));
    }
    let Ok(measured) = points(meter, &history_file(env), id, LimitUnit::Pct) else { return Ok(not_wired()) };
    // `Math.round`: halves go up.
    let changed = project_limit::shared().set(db, &Ids, id, Some((pct + 0.5).floor()), Some(LimitUnit::Pct))?;
    let change = reconcile(db, id, Some(measured.unwrap_or(0.0)))?;
    let mut answer = json!({ "paused": info(db, id, measured).paused });
    if let (Some(answer), Value::Object(limit)) = (answer.as_object_mut(), limit_answer(db, id)?) {
        answer.extend(limit);
    }
    let effects = Effects { resumed: (change == Some(false)).then(|| id.to_owned()), forget_reading: changed };
    Ok(done(answer, vec![frame(db, id, measured)], effects))
}

fn answer(env: &Env, db: &Connection, request: &Request, meter: &Meter, route: QuotaRoute<'_>) -> rusqlite::Result<(Outcome, Effects)> {
    let decoded = |id: &str| crate::decode(id).ok_or(rusqlite::Error::InvalidQuery);
    let measured = |id: &str| -> rusqlite::Result<Result<Option<f64>, ()>> {
        Ok(points(meter, &history_file(env), id, setting(db, id)?.unit))
    };
    Ok(match route {
        QuotaRoute::SetLimit => set_limit(env, db, request, meter)?,
        QuotaRoute::Extend(id) => extend(env, db, request, meter, &decoded(id)?)?,
        QuotaRoute::Pause(id) => {
            let id = decoded(id)?;
            let Ok(points) = measured(&id)? else { return Ok(not_wired()) };
            done(info(db, &id, points).value(&id), Vec::new(), Effects::default())
        }
        QuotaRoute::Continue(id) => {
            let id = decoded(id)?;
            let Ok(points) = measured(&id)? else { return Ok(not_wired()) };
            let before = info(db, &id, points);
            let fallback = if before.unit == "currency" { CONTINUE_GRACE_CENTS } else { CONTINUE_GRACE_PCT };
            let grace = before.limit.filter(|g| *g > 0.0).unwrap_or(fallback);
            let until = points.unwrap_or(0.0) + grace;
            upsert(db, &id, Patch { paused_at: Some(None), hold_until: Some(None), continued_until_pct: Some(Some(until)) })?;
            let frames = vec![frame(db, &id, points)];
            done(json!({ "paused": false }), frames, Effects { resumed: Some(id), forget_reading: false })
        }
        QuotaRoute::Hold(id) => {
            let id = decoded(id)?;
            // The hold does not depend on the points; unknown ones travel as `null`.
            let points = measured(&id)?.unwrap_or(None);
            upsert(
                db,
                &id,
                Patch {
                    paused_at: Some(Some(js::now_iso())),
                    hold_until: Some(Some(next_local_midnight())),
                    continued_until_pct: Some(None),
                },
            )?;
            done(json!({ "paused": true }), vec![frame(db, &id, points)], Effects::default())
        }
    })
}

/// `None` when the request is not one of the quota routes that write or brake.
pub fn handle(env: &Env, db: &Connection, request: &Request, meter: &Meter) -> Option<(Outcome, Effects)> {
    let route = route(request.method, request.path)?;
    Some(answer(env, db, request, meter, route).unwrap_or_else(|error| {
        eprintln!("[projects] {} {}: {error}", request.method, request.path);
        (Reply::error(500, "Internal Server Error").into(), Effects::default())
    }))
}
