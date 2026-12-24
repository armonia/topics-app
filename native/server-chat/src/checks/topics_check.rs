//! `server/services/topics-check.ts`: the self-check round. The server reads its
//! own database, keeps a sample and turns the last samples into three voices,
//! measured in hours lost. This crate is the writer of `topics_check_samples`.
//! The five-minute timer is the caller's: see [`SAMPLE_INTERVAL_MS`].

use std::collections::HashSet;

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use topics_server_core::js::{iso_time, stringify};
use topics_server_core::rusqlite::{params, Connection};

use super::util::{num, parse_date, round1, row, rows, text, truthy};
use crate::ports::{BoardBatch, CheckHost, ProofRunner, QueueReason};

pub const SAMPLE_INTERVAL_MS: i64 = 5 * 60_000;
pub const KEEP_SAMPLES_MS: i64 = 7 * 24 * 3_600_000;
/// Delay of the first round after boot, before `bootTimerDelay`.
pub const FIRST_ROUND_DELAY_MS: i64 = 30_000;
const HOUR_MS: i64 = 3_600_000;
const BOUNCE_COST_HOURS: f64 = 0.25;
const MAX_CHAIN_DEPTH: usize = 20;

pub const QUEUE_MOVED_SQL: &str = "SELECT 1 FROM tasks WHERE in_progress_at >= ? LIMIT 1";
pub const THREADS_SQL: &str = "SELECT task_id, kind, content, created_at FROM task_comments WHERE task_id IN (SELECT value FROM json_each(?)) AND (kind = 'status' OR (kind = 'comment' AND author != 'system'))";
pub const PARKED_EVENTS_SQL: &str = "SELECT content, created_at FROM task_comments WHERE task_id = ? AND kind = 'status' ORDER BY created_at DESC";
pub const MOVES_SQL: &str = "SELECT task_id, content, created_at FROM task_comments WHERE content LIKE 'Spostata %' AND created_at >= ? ORDER BY created_at DESC LIMIT 200"; // allow-italian: literal note text
pub const READ_SAMPLES_SQL: &str = "SELECT sample_json FROM topics_check_samples WHERE at >= ? ORDER BY at";
/// The line the bounce cure writes on the card it holds here.
pub const BOUNCE_CURE_NOTE: &str = "La card rimbalzava fra i nodi: la tengo qui, «solo Mac», per 6 ore."; // allow-italian: board comment

/// The machine a move note sent the card to; "" when none.
pub fn move_target(content: &str) -> &str {
    let until_colon = |rest: &'_ str| -> Option<usize> { rest.find(':').filter(|i| *i > 0) };
    // allow-italian: literal note text
    if let Some(rest) = content.strip_prefix("Spostata su ") {
        if let Some(end) = until_colon(rest) {
            return &rest[..end];
        }
    }
    if let Some(rest) = content.strip_prefix("Spostata da ") {
        let mut from = 0;
        while let Some(found) = rest[from..].find(" a ") {
            let start = from + found + 3;
            if from + found > 0 {
                if let Some(end) = until_colon(&rest[start..]) {
                    return &rest[start..start + end];
                }
            }
            from = from + found + 1;
        }
    }
    ""
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CheckSpec {
    pub name: String,
    pub command: String,
    /// `5min` or `daily`.
    pub tier: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Thresholds {
    pub todo_stuck_hours: f64,
    pub progress_stuck_hours: f64,
    pub card_moves: f64,
    pub card_moves_window_min: f64,
    pub total_moves: f64,
    /// A green card in review with no land order after this long is stuck (CHECK-05).
    pub review_stuck_hours: f64,
    pub seats_window_hours: f64,
    pub seats_red_hours: f64,
    pub node_silent_min: f64,
    pub queue_moved_hours: f64,
    pub check_timeout_sec: f64,
    pub silent_node_hours: f64,
}

impl Default for Thresholds {
    fn default() -> Self {
        Self {
            todo_stuck_hours: 1.0, progress_stuck_hours: 2.0, card_moves: 4.0, card_moves_window_min: 60.0, total_moves: 10.0, review_stuck_hours: 2.0,
            seats_window_hours: 12.0, seats_red_hours: 1.0, node_silent_min: 15.0, queue_moved_hours: 1.0, check_timeout_sec: 30.0, silent_node_hours: 0.5,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InvestigationSettings {
    pub board_id: Option<String>,
    pub per_day: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicsCheckSettings {
    pub thresholds: Thresholds,
    pub checks: Vec<CheckSpec>,
    pub investigation: InvestigationSettings,
    pub dead_man_url: String,
}

/// Reads the JSON setting; what is unreadable or out of range takes the default.
pub fn parse_settings(raw: Option<&str>) -> TopicsCheckSettings {
    let o: Value = raw.filter(|r| !r.is_empty()).and_then(|r| serde_json::from_str(r).ok()).unwrap_or(Value::Null);
    let mut t = Thresholds::default();
    for (key, slot) in [
        ("todoStuckHours", &mut t.todo_stuck_hours),
        ("progressStuckHours", &mut t.progress_stuck_hours),
        ("cardMoves", &mut t.card_moves),
        ("cardMovesWindowMin", &mut t.card_moves_window_min),
        ("totalMoves", &mut t.total_moves),
        ("reviewStuckHours", &mut t.review_stuck_hours),
        ("seatsWindowHours", &mut t.seats_window_hours),
        ("seatsRedHours", &mut t.seats_red_hours),
        ("nodeSilentMin", &mut t.node_silent_min),
        ("queueMovedHours", &mut t.queue_moved_hours),
        ("checkTimeoutSec", &mut t.check_timeout_sec),
        ("silentNodeHours", &mut t.silent_node_hours),
    ] {
        if let Some(v) = o.get("thresholds").and_then(|x| x.get(key)).and_then(Value::as_f64).filter(|v| v.is_finite() && *v > 0.0) {
            *slot = v;
        }
    }
    let checks = o
        .get("checks")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|c| {
            let name = text(c, "name").filter(|s| !s.is_empty())?;
            let command = text(c, "command").filter(|s| !s.is_empty())?;
            Some(CheckSpec { name: name.into(), command: command.into(), tier: if text(c, "tier") == Some("daily") { "daily" } else { "5min" } })
        })
        .collect();
    let investigation = o.get("investigation");
    let per_day = investigation.and_then(|i| i.get("perDay")).and_then(Value::as_f64).filter(|n| n.fract() == 0.0 && *n >= 0.0);
    let url = text(&o, "deadManUrl").map(str::trim).unwrap_or("");
    let lower = url.to_ascii_lowercase();
    TopicsCheckSettings {
        thresholds: t,
        checks,
        investigation: InvestigationSettings {
            board_id: investigation.and_then(|i| text(i, "boardId")).filter(|b| !b.is_empty()).map(str::to_string),
            per_day: per_day.map_or(3, |n| n as i64),
        },
        dead_man_url: if lower.starts_with("http://") || lower.starts_with("https://") { url.to_string() } else { String::new() },
    }
}

/// When a card was last held here after bouncing, in ms; 0 when never.
pub fn bounce_cured_at(db: &Connection, task_id: &str, empty_run_pin_ms: i64) -> Result<i64, String> {
    let note = row(db, "SELECT MAX(created_at) AS at FROM task_comments WHERE task_id = ? AND author = 'system' AND content = ?", params![task_id, BOUNCE_CURE_NOTE])?;
    let pin = row(db, "SELECT stay_local_until AS until FROM tasks WHERE id = ? AND stay_local = 1 AND stay_local_until IS NOT NULL", params![task_id])?;
    let noted = note.as_ref().and_then(|n| text(n, "at")).and_then(parse_date).unwrap_or(0);
    let pinned = pin.as_ref().and_then(|p| text(p, "until")).filter(|u| !u.is_empty()).and_then(parse_date).map_or(0, |u| u - empty_run_pin_ms);
    Ok(noted.max(pinned))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StuckCard {
    pub id: String,
    pub status: String,
    pub hours: f64,
    pub cause: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineSample {
    pub id: String,
    pub name: Option<String>,
    pub online: bool,
    pub slots: Option<i64>,
    pub cards: usize,
    pub heartbeat_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Move {
    pub id: String,
    pub at: Option<i64>,
    pub to: String,
    pub silent: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cured: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProofResult {
    pub name: String,
    pub ok: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CureReport {
    pub key: String,
    /// `cured`, `investigated`, `capped`, `off` or `skipped`.
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Sample {
    pub at: i64,
    pub todo: usize,
    pub machines: Vec<MachineSample>,
    pub stuck: Vec<StuckCard>,
    pub moves: Vec<Move>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks: Option<Vec<ProofResult>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cures: Option<Vec<CureReport>>,
}

/// A queued Todo can carry its own wait instead of the machine-wide floor.
pub fn has_recorded_todo_wait(status: &str, dispatch_state: Option<&str>, dispatch_error: Option<&str>) -> bool {
    status == "todo" && dispatch_state == Some("queued") && dispatch_error.is_some_and(|e| !e.is_empty())
}

/// An assignee that names the agent, not a person.
pub fn is_agent_assignee(name: &str) -> bool {
    ["agent", "agents", "agente", "agenti", "ai", "bot"].iter().any(|w| name.eq_ignore_ascii_case(w)) // allow-italian
}

/// A note that opens with a role speaks about the card, not on it.
fn is_role_note(content: &str) -> bool {
    let mut rest = content;
    for _ in 0..=6 {
        let lower: String = rest.chars().take(13).collect::<String>().to_ascii_lowercase();
        for word in ["padrone", "coordinatore"] { // allow-italian: the role words those notes open with
            if lower.starts_with(word) && !lower[word.len()..].starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_') {
                return true;
            }
        }
        match rest.chars().next() {
            Some(c) if !c.is_ascii_alphabetic() => rest = &rest[c.len_utf8()..],
            _ => return false,
        }
    }
    false
}

fn ms(v: Option<&str>) -> i64 {
    v.and_then(parse_date).unwrap_or(0)
}

fn field_ms(r: &Value, key: &str) -> i64 {
    ms(text(r, key))
}

fn filled<'a>(r: &'a Value, key: &str) -> Option<&'a str> {
    text(r, key).filter(|s| !s.is_empty())
}

struct Round<'a> {
    db: &'a Connection,
    now: i64,
    host: &'a dyn CheckHost,
    owner_names: Vec<String>,
    batch: BoardBatch,
    moved: Option<bool>,
    queue_moved_since: String,
    no_seats: bool,
    roots: IndexMap<String, Option<(String, i64)>>,
}

impl Round<'_> {
    fn queue_moved(&mut self) -> Result<bool, String> {
        if let Some(known) = self.moved {
            return Ok(known);
        }
        let found = row(self.db, QUEUE_MOVED_SQL, params![self.queue_moved_since])?.is_some();
        self.moved = Some(found);
        Ok(found)
    }

    fn parked_at(&self, id: &str, created_at: Option<&str>) -> Result<i64, String> {
        let events = rows(self.db, PARKED_EVENTS_SQL, params![id])?;
        let parked = events.iter().find(|e| self.host.status_event_enters(text(e, "content").unwrap_or_default(), "backlog"));
        Ok(ms(parked.and_then(|e| text(e, "created_at")).or(created_at)))
    }

    /// The card that holds a chain: the first one parked or closed along the
    /// blockers, walking only through cards still queued in todo.
    fn chain_root(&mut self, id: Option<&str>) -> Result<Option<(String, i64)>, String> {
        let Some(id) = id.filter(|i| !i.is_empty()) else { return Ok(None) };
        if let Some(known) = self.roots.get(id) {
            return Ok(known.clone());
        }
        let mut root = None;
        let mut current = Some(id.to_string());
        for _ in 0..MAX_CHAIN_DEPTH {
            let Some(at) = current.take().filter(|c| !c.is_empty()) else { break };
            let Some(k) = row(self.db, "SELECT status, archived, blocked_by_task_id, created_at FROM tasks WHERE id = ?", params![at])? else { break };
            if k.get("archived").is_some_and(truthy) {
                break;
            }
            let status = text(&k, "status").unwrap_or_default();
            if status == "backlog" || status == "done" {
                let since = if status == "backlog" { self.parked_at(&at, text(&k, "created_at"))? } else { 0 };
                root = Some((status.to_string(), since));
                break;
            }
            if status != "todo" {
                break;
            }
            current = text(&k, "blocked_by_task_id").map(str::to_string);
        }
        self.roots.insert(id.to_string(), root.clone());
        Ok(root)
    }

    fn queue_wait(&mut self, r: &Value, pinned_off: bool) -> Result<Option<&'static str>, String> {
        if text(r, "dispatch_state") == Some("queued") {
            if let Some(error) = filled(r, "dispatch_error") {
                let board = self.host.board();
                if error == board.waiting_memory_reason {
                    return Ok(Some("memory"));
                }
                return Ok(error.contains(&board.plan_spent_note).then_some("plan"));
            }
        }
        if pinned_off {
            return Ok(Some("offline"));
        }
        if self.queue_moved()? {
            return Ok(None);
        }
        let until = filled(r, "stay_local_until");
        if r.get("stay_local").is_some_and(truthy) && !until.is_some_and(|u| ms(Some(u)) <= self.now) {
            return Ok(Some("stay-local"));
        }
        Ok(Some(if self.no_seats { "seats" } else { "unknown" }))
    }

    /// A parent that declared a wait, is held by a person or names an owner waits on purpose.
    fn parent_waits_on_purpose(&self, parent_id: &str) -> Result<bool, String> {
        let Some(p) = row(self.db, "SELECT * FROM tasks WHERE id = ?", params![parent_id])? else { return Ok(false) };
        if matches!(text(&p, "dispatch_state"), Some("needs_input" | "waiting")) {
            return Ok(true);
        }
        if self.host.wait_on_person(&p, &self.owner_names).is_some_and(|reason| reason != "review") {
            return Ok(true);
        }
        if filled(&p, "assigned_to").is_some_and(|a| !is_agent_assignee(a)) {
            return Ok(true);
        }
        let title = text(&p, "text").unwrap_or_default().to_lowercase();
        if self.owner_names.iter().any(|n| title.contains(&n.to_lowercase())) {
            return Ok(true);
        }
        let last = row(self.db, "SELECT content FROM task_comments WHERE task_id = ? AND kind != 'status' ORDER BY created_at DESC LIMIT 1", params![parent_id])?;
        Ok(last.as_ref().and_then(|l| text(l, "content")).is_some_and(|c| c.trim().starts_with("In attesa:"))) // allow-italian: the wait note
    }

    /// Why a card past its threshold has not moved; `None` when its wait is chosen.
    fn classify(&mut self, r: &Value, reason: Option<QueueReason>, pinned_off: bool) -> Result<Option<&'static str>, String> {
        let status = text(r, "status").unwrap_or_default();
        let parent = filled(r, "parent_task_id");
        let Some(reason) = reason else {
            if status == "todo" {
                let scheduled = field_ms(r, "scheduled_at");
                return Ok((filled(r, "scheduled_by").is_some() && scheduled > 0 && scheduled <= self.now).then_some("missed-run"));
            }
            if text(r, "dispatch_state") == Some("queued") {
                return self.queue_wait(r, pinned_off);
            }
            if let Some(parent) = parent {
                let working = self.batch.parent_status.get(parent).is_some_and(|s| s == "in_progress");
                return Ok((!working && !self.parent_waits_on_purpose(parent)?).then_some("parent-idle"));
            }
            return Ok(Some("unknown"));
        };
        let by_kind = match reason.kind.as_str() {
            "spend_cap" => Some("spend"),
            "attempts" => Some("attempts"),
            "parent_idle" => Some("parent-idle"),
            "no_project" => Some("no-project"),
            _ => None,
        };
        if by_kind == Some("parent-idle") {
            if let Some(parent) = parent {
                if self.parent_waits_on_purpose(parent)? {
                    return Ok(None);
                }
            }
        }
        if by_kind.is_some() {
            return Ok(by_kind);
        }
        let memory = self.host.board().waiting_memory_reason;
        let state = text(r, "dispatch_state");
        let error = text(r, "dispatch_error");
        Ok(match reason.kind.as_str() {
            "node_unreachable" => Some(if pinned_off { "offline" } else { "hung-node" }),
            "blocked" => self.chain_root(text(r, "blocked_by_task_id"))?.filter(|root| root.0 == "backlog").map(|_| "chain-parked"),
            "heavy_hold" | "resource_floor" => {
                if error == Some(memory.as_str()) {
                    (state == Some("queued")).then_some("memory")
                } else if reason.kind == "resource_floor" && has_recorded_todo_wait(status, state, error) {
                    self.queue_wait(r, pinned_off)?
                } else {
                    (reason.kind == "resource_floor").then_some("resources")
                }
            }
            "slot" => self.queue_wait(r, pinned_off)?,
            "no_agent" => {
                if state == Some("waiting") && filled(r, "wait_reason").is_some() && field_ms(r, "dispatch_deferred_until") > self.now {
                    None
                } else if pinned_off {
                    Some("offline")
                } else {
                    (reason.tone != "waiting").then_some("unknown")
                }
            }
            _ => (reason.tone == "stalled").then_some("unknown"),
        })
    }
}

/// One reading of the database at `now`. Read-only. `probe` counts the reasons read.
pub fn sample_topics(db: &Connection, now: i64, t: &Thresholds, host: &dyn CheckHost, mut probe: Option<&mut usize>) -> Result<Sample, String> {
    let cards = rows(db, "SELECT * FROM tasks WHERE status IN ('todo', 'in_progress') AND archived = 0", [])?;
    let owner_names = host.owner_names();
    let global_auto = row(db, "SELECT auto_dispatch FROM app_settings LIMIT 1", [])?.is_some_and(|r| r.get("auto_dispatch").is_some_and(truthy));
    let paused: HashSet<String> = rows(db, "SELECT project_id FROM board_settings WHERE dispatch_paused = 1", [])?.iter().filter_map(|r| text(r, "project_id").map(str::to_string)).collect();
    let machine_rows = rows(db, "SELECT id, name, hostname, status, slots, last_heartbeat_at FROM machines", [])?;
    let machines: Vec<MachineSample> = machine_rows
        .iter()
        .map(|m| {
            let id = text(m, "id").unwrap_or_default().to_string();
            MachineSample {
                cards: cards.iter().filter(|r| text(r, "machine_id") == Some(id.as_str())).count(),
                name: text(m, "name").map(str::to_string),
                online: text(m, "status") == Some("online"),
                slots: m.get("slots").and_then(Value::as_i64),
                heartbeat_at: field_ms(m, "last_heartbeat_at"),
                id,
            }
        })
        .collect();
    let by_id: IndexMap<&str, &MachineSample> = machines.iter().map(|m| (m.id.as_str(), m)).collect();
    let local = host.local_hostname();
    let remote: Vec<&MachineSample> = machine_rows.iter().filter(|m| text(m, "hostname") != Some(local.as_str())).filter_map(|m| by_id.get(text(m, "id")?).copied()).collect();
    let no_seats = !remote.is_empty() && remote.iter().all(|m| !m.online || m.slots == Some(0));
    let board = host.board();

    let mut since: IndexMap<String, i64> = IndexMap::new();
    for r in &cards {
        let id = text(r, "id").unwrap_or_default().to_string();
        let base = field_ms(r, "reopened_at");
        if text(r, "status") == Some("todo") {
            if !global_auto || filled(r, "project_id").is_some_and(|p| paused.contains(p)) {
                continue;
            }
            let node_wait = text(r, "dispatch_error") == Some(board.node_unreachable_error.as_str()) || text(r, "wait_source") == Some("machine");
            let deferral = if node_wait { field_ms(r, "wait_since") } else { field_ms(r, "dispatch_deferred_until").min(now) };
            since.insert(id, field_ms(r, "created_at").max(base).max(deferral).max(field_ms(r, "scheduled_at").min(now)));
        } else {
            let started = Some(field_ms(r, "in_progress_at")).filter(|v| *v != 0).unwrap_or_else(|| field_ms(r, "created_at"));
            since.insert(id, started.max(base));
        }
    }
    let limit = |r: &Value| if text(r, "status") == Some("todo") { t.todo_stuck_hours } else { t.progress_stuck_hours };
    let hours_since = |from: i64| (now - from) as f64 / HOUR_MS as f64;
    let over = |since: &IndexMap<String, i64>, r: &Value| since.get(text(r, "id").unwrap_or_default()).is_some_and(|s| hours_since(*s) >= limit(r));

    let first_cut: Vec<&Value> = cards.iter().filter(|r| over(&since, r)).collect();
    let ids = stringify(&json!(first_cut.iter().map(|r| r.get("id").cloned().unwrap_or(Value::Null)).collect::<Vec<_>>()));
    let threads = rows(db, THREADS_SQL, params![ids])?;
    let status_of: IndexMap<&str, &str> = first_cut.iter().filter_map(|r| Some((text(r, "id")?, text(r, "status")?))).collect();
    for c in &threads {
        let task = text(c, "task_id").unwrap_or_default();
        let Some(status) = status_of.get(task) else { continue };
        let content = text(c, "content").unwrap_or_default();
        let life = if text(c, "kind") == Some("status") { host.status_event_enters(content, status) } else { *status == "in_progress" && !is_role_note(content) };
        if life {
            if let Some(at) = since.get_mut(task) {
                *at = (*at).max(field_ms(c, "created_at"));
            }
        }
    }
    let old: Vec<Value> = first_cut.into_iter().filter(|r| over(&since, r)).cloned().collect();

    let now_iso = iso_time(now);
    let mut round = Round {
        db,
        now,
        host,
        owner_names,
        batch: host.queue_reasons(db, &old, &now_iso)?,
        moved: None,
        queue_moved_since: iso_time(now - (t.queue_moved_hours * HOUR_MS as f64) as i64),
        no_seats,
        roots: IndexMap::new(),
    };

    let mut stuck = Vec::new();
    for r in &old {
        let id = text(r, "id").unwrap_or_default().to_string();
        let status = text(r, "status").unwrap_or_default().to_string();
        let pinned = filled(r, "machine_id").and_then(|m| by_id.get(m).copied());
        let pinned_off = pinned.is_some_and(|p| !p.online);
        let open_run = status == "in_progress" && r.get("node_run_open").and_then(Value::as_i64) == Some(1);
        let mut from = since.get(&id).copied().unwrap_or(now);
        let cause: Option<&'static str> = if text(r, "dispatch_state") == Some("working") || open_run {
            match pinned {
                Some(p) if open_run && pinned_off => {
                    from = from.max(p.heartbeat_at);
                    Some("offline")
                }
                Some(p) if open_run && (text(r, "dispatch_error") == Some(board.node_unreachable_error.as_str()) || (now - p.heartbeat_at) as f64 / 60_000.0 >= t.node_silent_min) => Some("hung-node"),
                _ if !open_run => Some("working-idle"),
                _ => continue,
            }
        } else if round.host.wait_on_person(r, &round.owner_names).is_some()
            || text(r, "stage") == Some("human_review")
            || (status == "in_progress" && filled(r, "assigned_to").is_some_and(|a| !is_agent_assignee(a)))
        {
            Some("person")
        } else {
            if let Some(count) = probe.as_deref_mut() {
                *count += 1;
            }
            let reason = round.batch.reasons.get(&id).cloned();
            let cause = round.classify(r, reason, pinned_off)?;
            if cause == Some("chain-parked") {
                if let Some(root) = round.chain_root(text(r, "blocked_by_task_id"))? {
                    from = from.max(root.1);
                }
            }
            cause
        };
        let hours = hours_since(from);
        if let Some(cause) = cause.filter(|_| hours >= limit(r)) {
            stuck.push(StuckCard { id, status, hours, cause: cause.into() });
        }
    }

    stuck.extend(green_not_queued_cards(db, now, t.review_stuck_hours, host, &round.owner_names)?);

    let move_rows = rows(db, MOVES_SQL, params![iso_time(now - 24 * HOUR_MS)])?;
    let mut cured_at: IndexMap<String, i64> = IndexMap::new();
    for c in &move_rows {
        let task = text(c, "task_id").unwrap_or_default();
        if !cured_at.contains_key(task) {
            cured_at.insert(task.to_string(), bounce_cured_at(db, task, board.empty_run_pin_ms)?);
        }
    }
    let moves = move_rows
        .iter()
        .map(|c| {
            let id = text(c, "task_id").unwrap_or_default().to_string();
            let at = text(c, "created_at").and_then(parse_date);
            let to = move_target(text(c, "content").unwrap_or_default()).to_string();
            let target = machines.iter().find(|m| m.name.as_deref() == Some(to.as_str()));
            let silent = target.is_some_and(|m| !m.online && at.is_some_and(|at| m.heartbeat_at < at));
            let cured = at.is_some_and(|at| at <= cured_at.get(&id).copied().unwrap_or(0));
            Move { id, at, to, silent, cured: Some(cured) }
        })
        .collect();
    let todo = cards.iter().filter(|r| text(r, "status") == Some("todo")).count();
    Ok(Sample { at: now, todo, machines, stuck, moves, checks: None, cures: None })
}

/// Green on the delivered commit, not landed, no land order: the cheap columns
/// decide which cards get read further (`services/topics-check-green-review.ts`).
pub const GREEN_NOT_QUEUED_SQL: &str = "SELECT id, review_at, checks_at, dispatch_state, stage, description, human_ask, human_ask_class FROM tasks
  WHERE status = 'review' AND archived = 0 AND checks_state = 'pass' AND delivery_commit != '' AND checks_commit = delivery_commit
    AND land_intent IS NULL AND COALESCE(landing_state, '') NOT IN ('landed', 'superseded')";

/// CHECK-05: a card whose checks are green and that nobody is landing. Read-only.
pub fn green_not_queued_cards(db: &Connection, now: i64, limit_hours: f64, host: &dyn CheckHost, owner_names: &[String]) -> Result<Vec<StuckCard>, String> {
    let mut found = Vec::new();
    for r in rows(db, GREEN_NOT_QUEUED_SQL, [])? {
        // Green counts from the later of the two: entering review, or the checks passing.
        let since = field_ms(&r, "review_at").max(field_ms(&r, "checks_at"));
        let hours = (now - since) as f64 / HOUR_MS as f64;
        if since == 0 || hours < limit_hours || host.is_agent_working(text(&r, "dispatch_state")) || text(&r, "stage") == Some("human_review") {
            continue;
        }
        // A bare «ok to land?» is the delivery itself, not something the person has to decide.
        let ask = text(&r, "human_ask").map(str::trim).filter(|a| !a.is_empty() && !host.asks_only_approval(a));
        let input = json!({ "status": "review", "description": r.get("description"), "human_ask": ask, "human_ask_class": r.get("human_ask_class") });
        if host.wait_on_person(&input, owner_names).is_some_and(|reason| reason != "review") {
            continue;
        }
        let id = text(&r, "id").unwrap_or_default().to_string();
        let thread = rows(db, "SELECT author, content, kind FROM task_comments WHERE task_id = ? ORDER BY created_at, rowid", params![id])?;
        if host.agent_ask_in_thread(&thread) {
            continue;
        }
        found.push(StuckCard { id, status: "review".into(), hours, cause: "green-unqueued".into() });
    }
    Ok(found)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Voice {
    /// `cards`, `seats` or `proofs`.
    pub id: &'static str,
    pub red: bool,
    pub hours_lost: f64,
    pub detail: String,
    pub cause: Option<String>,
}

/// The words of a stuck cause, in the language of the board.
pub fn cause_text(cause: &str) -> &'static str {
    // allow-italian: the whole table is board text
    match cause {
        "person" => "in attesa di una persona",
        "hung-node" => "il nodo ha preso la corsa e non risponde più (appeso)",
        "chain-parked" => "la catena è bloccata da una card parcheggiata in backlog",
        "offline" => "la card è fissata a una macchina spenta",
        "seats" => "nessuna macchina dà posti",
        "memory" => "il pavimento di memoria tiene ferma la coda",
        "stay-local" => "il pin «solo Mac» tiene la card dove non c'è posto",
        "plan" => "il piano del provider è esaurito: le card non ripartono da sole",
        "spend" => "il tetto di spesa tiene ferma la coda",
        "resources" => "il pavimento di disco o di RAM tiene ferma la coda",
        "attempts" => "tentativi esauriti: la card aspetta che qualcuno la rimetta in coda",
        "parent-idle" => "il genitore è fermo e i sottotask non partono",
        "no-project" => "la card non ha un progetto in cui girare",
        "missed-run" => "la corsa programmata è passata senza partire",
        "working-idle" => "lavorazione ferma: nessun run aperto e nessuna attività da ore",
        "green-unqueued" => "card coi controlli verdi ferme in review senza ordine di unione",
        "unknown" => "nessun turno vivo e nessuna domanda aperta",
        _ => "",
    }
}

fn fmt_hours(h: f64) -> String {
    format!("{} h", num(round1(h)))
}

/// The cards that moved `card_moves` times inside the window: one card ping-ponging.
pub fn ping_pong_cards<'a>(moves: impl IntoIterator<Item = &'a Move>, t: &Thresholds) -> Vec<String> {
    let mut per_card: IndexMap<&str, Vec<Option<i64>>> = IndexMap::new();
    for m in moves {
        per_card.entry(&m.id).or_default().push(m.at);
    }
    let window = t.card_moves_window_min * 60_000.0;
    per_card
        .into_iter()
        .filter(|(_, ats)| {
            ats.iter().flatten().any(|a| ats.iter().flatten().filter(|b| *b >= a && (**b as f64) < *a as f64 + window).count() as f64 >= t.card_moves)
        })
        .map(|(id, _)| id.to_string())
        .collect()
}

/// The three voices from the samples, in any order.
pub fn voices(samples: &[Sample], settings: &TopicsCheckSettings) -> Vec<Voice> {
    let t = &settings.thresholds;
    let last = samples.iter().reduce(|a, s| if s.at > a.at { s } else { a });

    let stuck: &[StuckCard] = last.map_or(&[], |s| &s.stuck);
    let moves: &[Move] = last.map_or(&[], |s| &s.moves);
    let ping_pong = ping_pong_cards(moves.iter().filter(|m| m.cured != Some(true)), t);
    let to_silent = moves.iter().filter(|m| m.silent).count() as f64 >= t.total_moves;
    let bounces: Vec<&Move> = moves.iter().filter(|m| ping_pong.contains(&m.id) || (to_silent && m.silent)).collect();
    let stuck_hours = stuck.iter().fold(0.0, |s, c| s + c.hours);
    let bounce_hours = bounces.len() as f64 * BOUNCE_COST_HOURS;
    let mut parts = Vec::new();
    let mut cause: Option<String> = None;
    if !stuck.is_empty() {
        let green = stuck.iter().filter(|c| c.cause == "green-unqueued").count();
        let ready = if green > 0 { format!(" ({green} verdi da unire)") } else { String::new() }; // allow-italian
        parts.push(format!("{} card ferme{ready}", stuck.len())); // allow-italian
        let mut counts: IndexMap<&str, usize> = IndexMap::new();
        for c in stuck {
            *counts.entry(&c.cause).or_default() += 1;
        }
        let top = counts.iter().fold(("", 0), |best, (k, n)| if *n > best.1 { (*k, *n) } else { best });
        cause = Some(cause_text(top.0).to_string());
    }
    if !bounces.is_empty() {
        parts.push(format!("{} rimbalzi", bounces.len())); // allow-italian
        if cause.is_none() {
            let silent = bounces.iter().filter(|m| m.silent).count() * 2 > bounces.len();
            cause = Some(if silent { "le card vengono mandate a una macchina spenta" } else { "le card rimbalzano fra i nodi: segnala «solo Mac»" }.into()); // allow-italian
        }
    }
    let lost = stuck_hours + bounce_hours;
    let cards = Voice {
        id: "cards",
        red: !parts.is_empty(),
        hours_lost: lost,
        detail: if parts.is_empty() { "le card avanzano".into() } else { format!("{}: {} perse", parts.join(", "), fmt_hours(lost)) }, // allow-italian
        cause,
    };

    let window_start = (last.map_or(0, |s| s.at)) as f64 - t.seats_window_hours * HOUR_MS as f64;
    let in_window: Vec<&Sample> = samples.iter().filter(|s| s.at as f64 > window_start).collect();
    let mut promised: IndexMap<&str, i64> = IndexMap::new();
    for m in in_window.iter().flat_map(|s| &s.machines) {
        let best = promised.entry(&m.id).or_default();
        *best = (*best).max(m.slots.unwrap_or(0));
    }
    // (samples lost, of which a chosen machine off)
    let mut lost_by: IndexMap<&str, (usize, usize)> = IndexMap::new();
    for s in &in_window {
        // A card waiting in review wants no seat.
        if s.todo + s.stuck.iter().filter(|c| c.status != "review").count() == 0 {
            continue;
        }
        for m in &s.machines {
            let emptied = m.online && m.slots == Some(0) && promised.get(m.id.as_str()).copied().unwrap_or(0) > 0;
            let off_chosen = !m.online && m.cards > 0;
            if !emptied && !off_chosen {
                continue;
            }
            let entry = lost_by.entry(&m.id).or_default();
            entry.0 += 1;
            entry.1 += usize::from(off_chosen);
        }
    }
    let seat_hours = (lost_by.values().map(|e| e.0).sum::<usize>() as i64 * SAMPLE_INTERVAL_MS) as f64 / HOUR_MS as f64;
    let worst = lost_by.values().copied().reduce(|a, b| if b.0 > a.0 { b } else { a });
    let seats_red = seat_hours >= t.seats_red_hours;
    let seats = Voice {
        id: "seats",
        red: seats_red,
        hours_lost: seat_hours,
        detail: if seats_red { format!("{} su {} h", fmt_hours(seat_hours), num(t.seats_window_hours)) } else { "i nodi danno i posti promessi".into() }, // allow-italian
        cause: worst.filter(|_| seats_red).map(|w| {
            if w.1 * 2 > w.0 { "un nodo spento resta fra le macchine scelte" } else { "un nodo ha dichiarato posti e ne dà 0 mentre c'è coda" }.to_string() // allow-italian
        }),
    };

    let results: &[ProofResult] = last.and_then(|s| s.checks.as_deref()).unwrap_or(&[]);
    let red: Vec<&ProofResult> = results.iter().filter(|r| !r.ok).collect();
    let proofs = Voice {
        id: "proofs",
        red: !red.is_empty(),
        hours_lost: 0.0,
        detail: if settings.checks.is_empty() {
            "nessuna prova dichiarata".into() // allow-italian
        } else if red.is_empty() {
            format!("{} prove verdi", results.len()) // allow-italian
        } else {
            format!("{} prove su {} rosse", red.len(), results.len()) // allow-italian
        },
        cause: red.first().map(|r| format!("{}: {}", r.name, r.reason.as_deref().unwrap_or("esce con errore"))), // allow-italian
    };
    vec![cards, seats, proofs]
}

/// Runs the proofs of one tier, together, each under the wall-clock cap.
pub fn run_proofs<R: ProofRunner + ?Sized + Sync>(checks: &[CheckSpec], timeout_sec: f64, runner: &R, tier: &str) -> Vec<ProofResult> {
    let shell: [&str; 2] = if cfg!(windows) { ["cmd", "/c"] } else { ["sh", "-c"] };
    let one = |c: &CheckSpec| {
        let argv = [shell[0].to_string(), shell[1].to_string(), c.command.clone()];
        let r = runner.run_bounded(&argv, (timeout_sec * 1000.0) as i64);
        let reason = if r.timed_out {
            Some(format!("oltre {} s", num(timeout_sec))) // allow-italian
        } else if r.missing {
            Some("comando non avviabile".to_string()) // allow-italian
        } else {
            (r.code != 0).then(|| format!("esce con {}", r.code)) // allow-italian
        };
        ProofResult { name: c.name.clone(), ok: reason.is_none(), reason }
    };
    let one = &one;
    std::thread::scope(|scope| {
        let running: Vec<_> = checks.iter().filter(|c| c.tier == tier).map(|c| (c, scope.spawn(move || one(c)))).collect();
        running
            .into_iter()
            .map(|(c, handle)| handle.join().unwrap_or_else(|_| ProofResult { name: c.name.clone(), ok: false, reason: Some("comando non avviabile".into()) })) // allow-italian
            .collect()
    })
}

/// The samples taken at or after `since_ms`, oldest first.
pub fn read_samples(db: &Connection, since_ms: i64) -> Result<Vec<Sample>, String> {
    rows(db, READ_SAMPLES_SQL, params![since_ms])?
        .iter()
        .map(|r| serde_json::from_str(text(r, "sample_json").unwrap_or_default()).map_err(|e| e.to_string()))
        .collect()
}

/// `waiting` with no sample, `stale` past two intervals, else `live`.
pub fn round_state(last_at: Option<i64>, now: i64) -> (&'static str, Option<i64>) {
    let Some(at) = last_at else { return ("waiting", None) };
    let age = (now - at).max(0);
    (if age > 2 * SAMPLE_INTERVAL_MS { "stale" } else { "live" }, Some(age / 60_000))
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct CureSummary {
    pub cured: Vec<String>,
    pub investigated: Vec<String>,
    pub capped: Vec<String>,
    pub notes: Vec<String>,
}

pub fn summarize_cures(reports: &[CureReport]) -> CureSummary {
    let keys = |outcome: &str| reports.iter().filter(|r| r.outcome == outcome).map(|r| r.key.clone()).collect();
    CureSummary {
        cured: keys("cured"),
        investigated: keys("investigated"),
        capped: keys("capped"),
        notes: reports.iter().filter_map(|r| r.note.clone().filter(|n| !n.is_empty())).collect(),
    }
}

/// The oldest sample the voices can use.
fn oldest_used(now: i64, s: &TopicsCheckSettings) -> i64 {
    now - (s.thresholds.seats_window_hours * HOUR_MS as f64) as i64 - SAMPLE_INTERVAL_MS
}

/// What the view shows.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Current {
    pub at: Option<i64>,
    pub state: &'static str,
    pub age_min: Option<i64>,
    pub voices: Vec<Voice>,
    pub cures: CureSummary,
}

pub fn current(db: &Connection, now: i64, settings: &TopicsCheckSettings, host: &dyn CheckHost) -> Result<Current, String> {
    let last_at = row(db, "SELECT MAX(at) AS at FROM topics_check_samples", [])?.and_then(|r| r.get("at").and_then(Value::as_i64));
    let window = read_samples(db, oldest_used(now, settings))?;
    let (state, age_min) = round_state(last_at, now);
    let mut cures = summarize_cures(window.last().and_then(|s| s.cures.as_deref()).unwrap_or(&[]));
    let mut notes: Vec<String> = Vec::new();
    for note in cures.notes.drain(..).chain(host.paused_board_notes(db, now)) {
        if !notes.contains(&note) {
            notes.push(note);
        }
    }
    cures.notes = notes;
    Ok(Current { at: last_at, state, age_min, voices: voices(&window, settings), cures })
}

fn sample_json(sample: &Sample) -> Result<String, String> {
    serde_json::to_value(sample).map(|v| stringify(&v)).map_err(|e| e.to_string())
}

/// The cures of a round, run on the sample just stored.
pub type Cure<'a> = dyn FnMut(&Sample, &TopicsCheckSettings) -> Result<Vec<CureReport>, String> + 'a;

/// One round: sample, proofs, store, trim, cures, ping. The caller keeps one
/// round in flight at a time (it holds the writer connection).
pub fn tick<H: CheckHost + Sync>(db: &Connection, now: i64, settings: &TopicsCheckSettings, host: &H, cure: Option<&mut Cure>) -> Result<Vec<Voice>, String> {
    let said = |e: topics_server_core::rusqlite::Error| e.to_string();
    let mut sample = sample_topics(db, now, &settings.thresholds, host, None)?;
    sample.checks = Some(run_proofs(&settings.checks, settings.thresholds.check_timeout_sec, host, "5min"));
    db.execute("INSERT OR REPLACE INTO topics_check_samples (at, sample_json) VALUES (?, ?)", params![now, sample_json(&sample)?]).map_err(said)?;
    db.execute("DELETE FROM topics_check_samples WHERE at < ?", params![now - KEEP_SAMPLES_MS]).map_err(said)?;
    if let Some(cure) = cure {
        let stored = cure(&sample, settings).and_then(|reports| {
            if reports.is_empty() {
                return Ok(());
            }
            let with = Sample { cures: Some(reports), ..sample.clone() };
            db.execute("UPDATE topics_check_samples SET sample_json = ? WHERE at = ?", params![sample_json(&with)?, now]).map(drop).map_err(said)
        });
        if let Err(error) = stored {
            eprintln!("[topics-check] cures failed: {error}");
        }
    }
    if !settings.dead_man_url.is_empty() {
        if let Err(error) = host.ping(&settings.dead_man_url) {
            eprintln!("[topics-check] dead man's switch ping failed: {error}");
        }
    }
    Ok(voices(&read_samples(db, oldest_used(now, settings))?, settings))
}
