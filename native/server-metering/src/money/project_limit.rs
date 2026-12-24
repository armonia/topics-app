//! A project's 24 h limit (`server/usage/project-limit.ts`). This only stores
//! and reads the number; `set` writes `project_quota`.

use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex, MutexGuard};

use serde_json::Value;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};

use super::budget::is_agent_home;
use super::js::{self, column_f64, column_opt_f64, column_text, opt_num};
use super::ports::Workspace;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LimitUnit {
    Pct,
    Points,
    Currency,
}

impl LimitUnit {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "pct" => Some(Self::Pct),
            "points" => Some(Self::Points),
            "currency" => Some(Self::Currency),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pct => "pct",
            Self::Points => "points",
            Self::Currency => "currency",
        }
    }

    /// `points` reads as `pct` wherever a unit goes back to the UI.
    pub fn normalize(self) -> Self {
        match self {
            Self::Points => Self::Pct,
            other => other,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LimitDefaults {
    pub value: f64,
    pub unit: LimitUnit,
}

pub const FALLBACK_LIMIT_DEFAULTS: LimitDefaults = LimitDefaults { value: 10.0, unit: LimitUnit::Pct };

#[derive(Debug, Clone, PartialEq)]
pub struct LimitContext {
    pub defaults: LimitDefaults,
    /// Ids that are not projects (agent homes).
    pub no_default: HashSet<String>,
}

/// `stored`: `None` when nobody chose, `Some(None)` for "None".
pub fn resolve_project_limit(project_id: &str, stored: Option<Option<f64>>, ctx: Option<&LimitContext>) -> Option<f64> {
    match stored {
        Some(chosen) => chosen,
        None => ctx.filter(|c| !c.no_default.contains(project_id)).map(|c| c.defaults.value),
    }
}

pub fn stored_limit(limit_24h_pct: Option<f64>, limit_none: f64) -> Option<Option<f64>> {
    if limit_none != 0.0 {
        return Some(None);
    }
    limit_24h_pct.map(Some)
}

/// The unit a chosen number is written in; points before units existed.
pub fn unit_of_row(row_unit: Option<&str>) -> LimitUnit {
    row_unit.and_then(LimitUnit::parse).unwrap_or(LimitUnit::Points)
}

#[derive(Debug, Clone, PartialEq)]
pub struct LimitSetting {
    pub unit: LimitUnit,
    pub value: Option<f64>,
    pub chosen: bool,
    pub limit: Option<f64>,
}

impl LimitSetting {
    pub fn to_value(&self) -> Value {
        Value::Object(js::object([
            ("unit", self.unit.as_str().into()),
            ("value", opt_num(self.value)),
            ("chosen", self.chosen.into()),
            ("limit", opt_num(self.limit)),
        ]))
    }
}

const CONTEXT_TTL_MS: f64 = 30_000.0;

#[derive(Default)]
struct Book {
    cached: Option<(f64, HashSet<String>)>,
    /// Ids seen on a reading whose folder is an agent home.
    agent_homes: HashSet<String>,
}

/// The limits, with the agent-home exemptions read at most once in a while.
#[derive(Default)]
pub struct ProjectLimits {
    book: Mutex<Book>,
}

/// The process's one book, as the module state of Bun.
pub fn shared() -> &'static ProjectLimits {
    static SHARED: LazyLock<ProjectLimits> = LazyLock::new(ProjectLimits::default);
    &SHARED
}

fn read_defaults(db: &Connection) -> LimitDefaults {
    let read = db
        .query_row("SELECT quota_default_limit AS v, quota_default_unit AS u FROM app_settings WHERE id = 1", [], |r| {
            let value = match r.get_ref(0)? {
                rusqlite::types::ValueRef::Integer(n) => Some(n as f64),
                rusqlite::types::ValueRef::Real(n) => Some(n),
                _ => None,
            };
            Ok((value, column_text(r, 1)?))
        })
        .optional();
    let Ok(row) = read else { return FALLBACK_LIMIT_DEFAULTS };
    let (value, unit) = row.unwrap_or((None, None));
    LimitDefaults {
        value: value.filter(|v| v.is_finite() && *v > 0.0).unwrap_or(FALLBACK_LIMIT_DEFAULTS.value),
        unit: unit.as_deref().and_then(LimitUnit::parse).map_or(FALLBACK_LIMIT_DEFAULTS.unit, LimitUnit::normalize),
    }
}

struct Row {
    project_id: String,
    pct: Option<f64>,
    none: f64,
    unit: Option<String>,
}

fn rows(db: &Connection, project_id: Option<&str>) -> rusqlite::Result<Vec<Row>> {
    let filter = if project_id.is_some() { " WHERE project_id = ?" } else { "" };
    let mut stmt = db.prepare(&format!("SELECT limit_24h_pct, limit_none, limit_unit, project_id FROM project_quota{filter}"))?;
    let found = stmt.query_map(rusqlite::params_from_iter(project_id), |r| {
        Ok(Row { pct: column_opt_f64(r, 0)?, none: column_f64(r, 1)?, unit: column_text(r, 2)?, project_id: column_text(r, 3)?.unwrap_or_default() })
    })?;
    found.collect()
}

impl ProjectLimits {
    fn lock(&self) -> MutexGuard<'_, Book> {
        self.book.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Records an agent home: it gets no default limit.
    pub fn note_agent_home(&self, project_id: &str, folder: Option<&str>) {
        if is_agent_home(folder) {
            self.lock().agent_homes.insert(project_id.to_string());
        }
    }

    pub fn reset_context(&self) {
        self.lock().cached = None;
    }

    pub fn context(&self, db: &Connection, workspace: &dyn Workspace, now_ms: f64) -> LimitContext {
        let mut book = self.lock();
        let stale = book.cached.as_ref().is_none_or(|(at, _)| now_ms - at > CONTEXT_TTL_MS || now_ms < *at);
        if stale {
            let mut no_default = book.agent_homes.clone();
            let paths = || -> rusqlite::Result<Vec<String>> {
                let mut stmt = db.prepare("SELECT path FROM projects")?;
                let rows = stmt.query_map([], |r| Ok(column_text(r, 0)?.unwrap_or_default()))?;
                rows.collect()
            };
            for path in paths().unwrap_or_default().iter().filter(|p| is_agent_home(Some(p))) {
                no_default.insert(workspace.project_id_for_path(path));
            }
            book.cached = Some((now_ms, no_default));
        }
        let mut no_default = book.agent_homes.clone();
        no_default.extend(book.cached.iter().flat_map(|(_, s)| s.iter().cloned()));
        drop(book);
        LimitContext { defaults: read_defaults(db), no_default }
    }

    pub fn setting(&self, db: &Connection, workspace: &dyn Workspace, project_id: &str, now_ms: f64) -> rusqlite::Result<LimitSetting> {
        let ctx = self.context(db, workspace, now_ms);
        let row = rows(db, Some(project_id))?.into_iter().next();
        let stored = row.as_ref().and_then(|r| stored_limit(r.pct, r.none));
        let unit = match stored {
            None => ctx.defaults.unit,
            Some(_) => unit_of_row(row.as_ref().and_then(|r| r.unit.as_deref())).normalize(),
        };
        let value = match stored {
            None => (!ctx.no_default.contains(project_id)).then_some(ctx.defaults.value),
            Some(chosen) => chosen,
        };
        Ok(LimitSetting { unit, value, chosen: stored.is_some(), limit: resolve_project_limit(project_id, stored, Some(&ctx)) })
    }

    /// Every chosen limit by project id, and each project's unit.
    pub fn all(&self, db: &Connection, workspace: &dyn Workspace, now_ms: f64) -> rusqlite::Result<Limits> {
        let ctx = self.context(db, workspace, now_ms);
        let mut out = Limits { by_project: HashMap::new(), units: HashMap::new(), default_unit: ctx.defaults.unit };
        for r in rows(db, None)? {
            let Some(stored) = stored_limit(r.pct, r.none) else { continue };
            out.units.insert(r.project_id.clone(), unit_of_row(r.unit.as_deref()));
            out.by_project.insert(r.project_id.clone(), resolve_project_limit(&r.project_id, Some(stored), Some(&ctx)));
        }
        Ok(out)
    }

    /// The limit written from the menu; `None` is "no limit", a `None` unit
    /// keeps the row's own. Returns whether the measure changed.
    pub fn set(
        &self,
        db: &Connection,
        workspace: &dyn Workspace,
        project_id: &str,
        limit: Option<f64>,
        unit: Option<LimitUnit>,
    ) -> rusqlite::Result<bool> {
        let before = self.setting(db, workspace, project_id, js::now_ms())?.unit;
        let previous = rows(db, Some(project_id))?.into_iter().next().and_then(|r| r.unit);
        let next = unit.or_else(|| previous.as_deref().and_then(LimitUnit::parse)).map(LimitUnit::normalize);
        db.execute(
            "INSERT INTO project_quota (project_id, limit_24h_pct, limit_none, limit_unit, updated_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(project_id) DO UPDATE SET limit_24h_pct = excluded.limit_24h_pct, limit_none = excluded.limit_none, limit_unit = excluded.limit_unit, updated_at = excluded.updated_at",
            params![project_id, js::bind_opt(limit), i64::from(limit.is_none()), next.map(LimitUnit::as_str), js::iso(js::now_ms())],
        )?;
        let changed = (before == LimitUnit::Currency) != (next.unwrap_or(before) == LimitUnit::Currency);
        if changed {
            db.execute("UPDATE project_quota SET continued_until_pct = NULL WHERE project_id = ?", [project_id])?;
        }
        Ok(changed)
    }
}

pub struct Limits {
    pub by_project: HashMap<String, Option<f64>>,
    units: HashMap<String, LimitUnit>,
    default_unit: LimitUnit,
}

impl Limits {
    pub fn unit_of(&self, id: &str) -> LimitUnit {
        self.units.get(id).copied().unwrap_or(self.default_unit).normalize()
    }
}
