//! `server/services/project-pause.ts`: the project's quota brake. `project_quota`
//! is also written by `server/usage/project-limit.ts`. Fail open: a reading that
//! cannot be trusted never blocks.

use serde_json::Value;
use topics_server_core::js;
use topics_server_core::rusqlite::{params, Connection};

use crate::ports::{LimitContext, ProjectLimits};
use crate::services::project_store::rows;

pub const CONTINUE_GRACE_PCT: f64 = 10.0;
pub const CONTINUE_GRACE_CENTS: f64 = 100.0;

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectQuotaRow {
    pub project_id: String,
    #[serde(rename = "limit24hPct")]
    pub limit_24h_pct: Option<f64>,
    /// The person chose "None".
    #[serde(default)]
    pub limit_none: bool,
    #[serde(default)]
    pub limit_unit: Option<String>,
    pub paused_at: Option<String>,
    pub continued_until_pct: Option<f64>,
    pub hold_until: Option<f64>,
}

type Rows<T> = topics_server_core::rusqlite::Result<T>;

/// The limit: a chosen one, "None" when a person chose it, else the default.
pub fn effective_limit(limits: &dyn ProjectLimits, row: Option<&ProjectQuotaRow>, ctx: Option<&LimitContext>, project_id: Option<&str>) -> Option<f64> {
    let project_id = project_id.or_else(|| row.map(|r| r.project_id.as_str())).unwrap_or("");
    let stored = row.map_or(Err(()), |r| limits.stored_limit(r.limit_24h_pct, r.limit_none));
    limits.resolve_project_limit(project_id, stored, ctx)
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
pub struct ProjectPauseState {
    pub paused: bool,
    /// "limit" or "hold-until-tomorrow".
    pub reason: Option<&'static str>,
}

const OPEN: ProjectPauseState = ProjectPauseState { paused: false, reason: None };

pub fn pause_state(
    limits: &dyn ProjectLimits,
    row: Option<&ProjectQuotaRow>,
    points_24h: Option<f64>,
    now_ms: i64,
    ctx: Option<&LimitContext>,
    project_id: Option<&str>,
) -> ProjectPauseState {
    if row.and_then(|r| r.hold_until).is_some_and(|hold| (now_ms as f64) < hold) {
        return ProjectPauseState { paused: true, reason: Some("hold-until-tomorrow") };
    }
    let Some(points) = points_24h else { return OPEN };
    let Some(limit) = effective_limit(limits, row, ctx, project_id) else { return OPEN };
    if points <= limit || row.and_then(|r| r.continued_until_pct).is_some_and(|ceiling| points < ceiling) {
        return OPEN;
    }
    ProjectPauseState { paused: true, reason: Some("limit") }
}

/// The check every gate shares: the row's own materialized pause.
pub fn is_paused_now(row: Option<&ProjectQuotaRow>, now_ms: i64) -> bool {
    if let Some(hold) = row.and_then(|r| r.hold_until) {
        return (now_ms as f64) < hold;
    }
    row.and_then(|r| r.paused_at.as_deref()).is_some_and(|at| !at.is_empty())
}

pub fn project_is_paused(db: &Connection, project_id: Option<&str>, now_ms: i64) -> bool {
    let Some(id) = project_id.filter(|id| !id.is_empty()) else { return false };
    read_project_quota_row(db, id).is_ok_and(|row| is_paused_now(row.as_ref(), now_ms))
}

/// Milliseconds east of UTC of the local zone at this instant.
#[cfg(unix)]
fn local_offset_ms(ms: i64) -> Option<i64> {
    let seconds = ms.div_euclid(1000) as libc::time_t;
    // SAFETY: `tm` is plain data and `localtime_r` only writes to it.
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    let done = unsafe { libc::localtime_r(&seconds, &mut tm) };
    // `c_long`: narrower on 32-bit targets.
    #[allow(clippy::useless_conversion)]
    let offset = || i64::from(tm.tm_gmtoff) * 1000;
    (!done.is_null()).then(offset)
}

#[cfg(not(unix))]
fn local_offset_ms(ms: i64) -> Option<i64> {
    use chrono::{Offset, TimeZone};
    let at = chrono::Local.timestamp_millis_opt(ms).single()?;
    Some(i64::from(at.offset().fix().local_minus_utc()) * 1000)
}

/// `new Date(y, m, d + 1)` as JavaScript reads that wall clock: the earlier of
/// two instants, and the offset before the jump when the hour does not exist.
fn midnight_after(offset_at: impl Fn(i64) -> Option<i64>, now_ms: i64) -> Option<i64> {
    const DAY: i64 = 86_400_000;
    let wall = ((now_ms + offset_at(now_ms)?).div_euclid(DAY) + 1) * DAY;
    let before = offset_at(wall - DAY)?;
    let after = offset_at(wall + DAY)?;
    let exact = [before, after].into_iter().map(|offset| wall - offset).filter(|at| offset_at(*at) == Some(wall - at)).min();
    Some(exact.unwrap_or(wall - before))
}

/// Local midnight strictly after `now_ms`.
pub fn next_local_midnight(now_ms: i64) -> i64 {
    midnight_after(local_offset_ms, now_ms).unwrap_or(now_ms)
}

pub fn read_project_quota_row(db: &Connection, project_id: &str) -> Rows<Option<ProjectQuotaRow>> {
    let found = rows(
        db,
        "SELECT project_id, limit_24h_pct, limit_none, limit_unit, paused_at, continued_until_pct, hold_until FROM project_quota WHERE project_id = ?",
        [project_id],
    )?;
    Ok(found.first().map(|r| {
        let number = |key: &str| r.get(key).and_then(Value::as_f64);
        let text = |key: &str| r.get(key).and_then(Value::as_str).map(String::from);
        ProjectQuotaRow {
            project_id: text("project_id").unwrap_or_default(),
            limit_24h_pct: number("limit_24h_pct"),
            limit_none: number("limit_none") == Some(1.0),
            limit_unit: text("limit_unit"),
            paused_at: text("paused_at"),
            continued_until_pct: number("continued_until_pct"),
            hold_until: number("hold_until"),
        }
    }))
}

/// What a write changes; `None` keeps the column.
#[derive(Default)]
struct Patch {
    limit_24h_pct: Option<Option<f64>>,
    paused_at: Option<Option<String>>,
    continued_until_pct: Option<Option<f64>>,
    hold_until: Option<Option<i64>>,
}

fn upsert(db: &Connection, project_id: &str, patch: Patch) -> Rows<()> {
    let row = read_project_quota_row(db, project_id)?;
    let row = row.as_ref();
    let limit = patch.limit_24h_pct.unwrap_or_else(|| row.and_then(|r| r.limit_24h_pct));
    // Only a person's choice makes a null limit mean "None".
    let none = match patch.limit_24h_pct {
        Some(chosen) => chosen.is_none(),
        None => row.is_some_and(|r| r.limit_none),
    };
    let paused = patch.paused_at.unwrap_or_else(|| row.and_then(|r| r.paused_at.clone()));
    let continued = patch.continued_until_pct.unwrap_or_else(|| row.and_then(|r| r.continued_until_pct));
    let hold = patch.hold_until.map_or_else(|| row.and_then(|r| r.hold_until), |h| h.map(|h| h as f64));
    db.execute(
        "INSERT INTO project_quota (project_id, limit_24h_pct, limit_none, paused_at, continued_until_pct, hold_until, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET limit_24h_pct = excluded.limit_24h_pct, limit_none = excluded.limit_none, paused_at = excluded.paused_at,
           continued_until_pct = excluded.continued_until_pct, hold_until = excluded.hold_until, updated_at = excluded.updated_at",
        params![project_id, limit, i64::from(none), paused, continued, hold, js::iso_time(js::now_ms())],
    )?;
    Ok(())
}

/// The three columns of the brake; `None` keeps what is there. The limit a
/// person chose is left as it is.
pub fn write_brake(db: &Connection, project_id: &str, paused_at: Option<Option<String>>, continued_until_pct: Option<Option<f64>>, hold_until: Option<Option<i64>>) -> Rows<()> {
    upsert(db, project_id, Patch { paused_at, continued_until_pct, hold_until, ..Default::default() })
}

/// The limit chosen from the project's menu; `None` is "None".
pub fn set_project_limit(db: &Connection, project_id: &str, limit_24h_pct: Option<f64>) -> Rows<()> {
    upsert(db, project_id, Patch { limit_24h_pct: Some(limit_24h_pct), ..Default::default() })
}

fn now_iso() -> String {
    js::iso_time(js::now_ms())
}

/// Opens the pause once; `true` the one time it did.
pub fn open_pause_if_needed(db: &Connection, limits: &dyn ProjectLimits, project_id: &str, points_24h: Option<f64>, now_ms: i64) -> Rows<bool> {
    let row = read_project_quota_row(db, project_id)?;
    if row.as_ref().and_then(|r| r.paused_at.as_deref()).is_some_and(|at| !at.is_empty()) {
        return Ok(false);
    }
    let ctx = limits.limit_context(db, now_ms);
    if !pause_state(limits, row.as_ref(), points_24h, now_ms, Some(&ctx), Some(project_id)).paused {
        return Ok(false);
    }
    upsert(db, project_id, Patch { paused_at: Some(Some(now_iso())), ..Default::default() })?;
    Ok(true)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PauseTransition {
    Opened,
    Closed,
}

/// Brings the materialized pause in line with the live points, both ways.
pub fn reconcile_pause(db: &Connection, limits: &dyn ProjectLimits, project_id: &str, points_24h: Option<f64>, now_ms: i64) -> Rows<Option<PauseTransition>> {
    let row = read_project_quota_row(db, project_id)?;
    let Some(mut row) = row.filter(|r| r.paused_at.as_deref().is_some_and(|at| !at.is_empty())) else {
        return Ok(open_pause_if_needed(db, limits, project_id, points_24h, now_ms)?.then_some(PauseTransition::Opened));
    };
    if row.hold_until.is_some_and(|hold| (now_ms as f64) < hold) {
        return Ok(None);
    }
    if row.hold_until.is_some() {
        upsert(db, project_id, Patch { hold_until: Some(None), ..Default::default() })?;
    }
    if points_24h.is_none() {
        return Ok(None);
    }
    row.hold_until = None;
    let ctx = limits.limit_context(db, now_ms);
    if pause_state(limits, Some(&row), points_24h, now_ms, Some(&ctx), Some(project_id)).paused {
        return Ok(None);
    }
    upsert(db, project_id, Patch { paused_at: Some(None), ..Default::default() })?;
    Ok(Some(PauseTransition::Closed))
}

/// "Continua": another `grace` on top of the points.
pub fn continue_project(db: &Connection, limits: &dyn ProjectLimits, project_id: &str, points_24h: Option<f64>, grace: Option<f64>) -> Rows<()> {
    let info = project_pause_info(db, limits, project_id, points_24h, js::now_ms());
    let fallback = if info.measure_unit == "currency" { CONTINUE_GRACE_CENTS } else { CONTINUE_GRACE_PCT };
    let step = grace.filter(|g| *g > 0.0).unwrap_or(fallback);
    upsert(
        db,
        project_id,
        Patch {
            paused_at: Some(None),
            hold_until: Some(None),
            continued_until_pct: Some(Some(points_24h.unwrap_or(0.0) + step)),
            ..Default::default()
        },
    )
}

/// "Pausa fino a domani".
pub fn pause_until_tomorrow(db: &Connection, project_id: &str, now_ms: i64) -> Rows<()> {
    upsert(
        db,
        project_id,
        Patch {
            paused_at: Some(Some(now_iso())),
            hold_until: Some(Some(next_local_midnight(now_ms))),
            continued_until_pct: Some(None),
            ..Default::default()
        },
    )
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPauseInfo {
    pub project_id: String,
    /// "points", or "currency" for cents.
    pub measure_unit: &'static str,
    pub limit: Option<f64>,
    #[serde(rename = "points24h")]
    pub points_24h: Option<f64>,
    #[serde(flatten)]
    pub state: ProjectPauseState,
}

/// The one read every gate and surface shares.
pub fn project_pause_info(db: &Connection, limits: &dyn ProjectLimits, project_id: &str, points_24h: Option<f64>, now_ms: i64) -> ProjectPauseInfo {
    let read = || -> Rows<ProjectPauseInfo> {
        let row = read_project_quota_row(db, project_id)?;
        let row = row.as_ref();
        let ctx = limits.limit_context(db, now_ms);
        let stored = row.map_or(Err(()), |r| limits.stored_limit(r.limit_24h_pct, r.limit_none));
        let unit = if stored.is_err() { ctx.default_unit.clone() } else { limits.unit_of_row(row.and_then(|r| r.limit_unit.as_deref())) };
        Ok(ProjectPauseInfo {
            project_id: project_id.to_string(),
            measure_unit: if unit == "currency" { "currency" } else { "points" },
            limit: effective_limit(limits, row, Some(&ctx), Some(project_id)),
            points_24h,
            state: pause_state(limits, row, points_24h, now_ms, Some(&ctx), Some(project_id)),
        })
    };
    read().unwrap_or_else(|_| ProjectPauseInfo { project_id: project_id.to_string(), measure_unit: "points", limit: None, points_24h: None, state: OPEN })
}
