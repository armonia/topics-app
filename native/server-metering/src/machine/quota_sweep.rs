//! Opens and closes the quota pause of the projects
//! (`server/services/project-quota-sweep.ts` and `server/boot/project-quota-sweep-start.ts`).

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use serde_json::json;
use topics_server_core::rusqlite::Connection;

use super::ports::QuotaSweepHost;
use super::util::{lock, now_ms, to_fixed};

const SWEEP_EVERY: std::time::Duration = std::time::Duration::from_secs(60);
pub const SWEEP_DELAY_MS: u64 = 45_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PauseChange {
    Opened,
    Closed,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRow {
    /// Nothing or empty: "outside projects".
    pub project_id: Option<String>,
    #[serde(rename = "measured24h")]
    pub measured_24h: Option<f64>,
    pub project_path: Option<String>,
}

pub struct QuotaSweep {
    host: Arc<dyn QuotaSweepHost>,
    /// Points of each project when its pause opened.
    at_open: Mutex<HashMap<String, f64>>,
}

impl QuotaSweep {
    pub fn new(host: Arc<dyn QuotaSweepHost>) -> Self {
        Self { host, at_open: Mutex::default() }
    }

    fn opened(&self, db: &Connection, project_id: &str, points: Option<f64>) {
        self.broadcast(project_id, points);
        if let Some(text) = self.host.announce_opened(project_id, points) {
            let name = db
                .query_row("SELECT name FROM projects WHERE id = ?", [project_id], |r| r.get::<_, Option<String>>(0))
                .ok()
                .flatten()
                .filter(|n| !n.is_empty())
                .unwrap_or_else(|| project_id.to_string());
            let title = format!("{name}: project paused at its quota limit");
            if !self.host.deliver_pause_to_owner(project_id, &title, &text) {
                self.host.log("[project-pause] no push, owner command or delivery adapter reached anyone: the pause stays on the bell");
                self.host.record_notice(
                    &format!("project-pause-unreached:{project_id}"),
                    &topics_server_core::js::number(now_ms()),
                    "A project is paused and nobody was notified",
                    &text,
                );
            }
        }
    }

    fn broadcast(&self, project_id: &str, points: Option<f64>) {
        let info = self.host.pause_info(project_id, points);
        self.host.broadcast(json!({
            "type": "project:quota", "projectId": project_id, "paused": info["paused"], "reason": info["reason"],
            "limit": info["limit"], "points24h": info["points24h"], "measureUnit": info["measureUnit"],
        }));
    }

    fn closed(&self, project_id: &str, points: Option<f64>) {
        self.broadcast(project_id, points);
        self.host.resumed(project_id);
    }

    fn log_burned(&self, db: &Connection, project_id: &str, points: Option<f64>, change: Option<PauseChange>) -> Result<(), String> {
        let mut at_open = lock(&self.at_open);
        let paused = match (change, points) {
            (Some(PauseChange::Closed), _) | (_, None) => None,
            (_, Some(points)) => self.host.is_paused(db, project_id)?.then_some(points),
        };
        let Some(points) = paused else {
            at_open.remove(project_id);
            return Ok(());
        };
        if change == Some(PauseChange::Opened) {
            at_open.insert(project_id.to_string(), points);
        }
        let since = *at_open.entry(project_id.to_string()).or_insert(points);
        self.host.log(&format!(
            "[project-quota] paused {project_id}: {} points burned since the pause opened (now {})",
            to_fixed(points - since, 2),
            to_fixed(points, 2)
        ));
        Ok(())
    }

    fn check(&self, db: &Connection, project_id: &str, points: Option<f64>, path: Option<&str>, now: f64) -> Result<(), String> {
        self.host.note_agent_home(project_id, path);
        let change = self.host.reconcile_pause(db, project_id, points, now)?;
        match change {
            Some(PauseChange::Opened) => self.opened(db, project_id, points),
            Some(PauseChange::Closed) => self.closed(project_id, points),
            None => {}
        }
        self.log_burned(db, project_id, points, change)
    }

    fn stale(&self, db: &Connection, seen: &HashSet<String>, now: f64) -> Result<(), String> {
        let mut statement = db.prepare("SELECT project_id FROM project_quota WHERE paused_at IS NOT NULL").map_err(|e| e.to_string())?;
        let ids: Vec<Option<String>> =
            statement.query_map([], |r| r.get(0)).and_then(Iterator::collect).map_err(|e| e.to_string())?;
        for id in ids.into_iter().flatten().filter(|id| !seen.contains(id)) {
            let change = self.host.reconcile_pause(db, &id, Some(0.0), now)?;
            if change == Some(PauseChange::Closed) {
                self.closed(&id, Some(0.0));
            }
            self.log_burned(db, &id, Some(0.0), change)?;
        }
        Ok(())
    }

    /// One round (`runProjectQuotaPauseSweep`).
    pub fn run(&self, db: &Connection, now: f64) {
        let rows = match self.host.project_rows(db, now) {
            Ok(Some(rows)) => rows,
            Ok(None) => return,
            Err(error) => return self.host.log(&format!("[project-quota] sweep skipped: {error}")),
        };
        let mut seen = HashSet::new();
        for row in rows {
            let Some(id) = row.project_id.filter(|id| !id.is_empty()) else { continue };
            seen.insert(id.clone());
            if let Err(error) = self.check(db, &id, row.measured_24h, row.project_path.as_deref(), now) {
                self.host.log(&format!("[project-quota] pause check failed for {id}: {error}"));
            }
        }
        if let Err(error) = self.stale(db, &seen, now) {
            self.host.log(&format!("[project-quota] stale pause check failed: {error}"));
        }
    }
}

/// Every minute after the first `delay_ms` (`bootTimerDelay(SWEEP_DELAY_MS)`),
/// on its own thread. `open`: a connection for one round.
pub fn start_project_quota_sweep(
    sweep: Arc<QuotaSweep>,
    delay_ms: u64,
    open: impl Fn() -> Result<Connection, String> + Send + 'static,
) {
    std::thread::Builder::new().name("quota-sweep".into()).spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(delay_ms));
        loop {
            match open() {
                Ok(db) => sweep.run(&db, now_ms()),
                Err(error) => sweep.host.log(&format!("[project-quota] sweep round skipped: {error}")),
            }
            std::thread::sleep(SWEEP_EVERY);
        }
    }).expect("a thread starts");
}
