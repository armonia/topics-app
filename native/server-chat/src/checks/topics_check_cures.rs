//! `server/services/topics-check-cures.ts`: the cures of the self-check round. A
//! recognised cause is healed by the cure the dispatcher already has; one with
//! no cure, or a cure that did not clear the red, opens one investigation card
//! per problem key under a daily cap. The board is written only through the host.

use std::collections::HashSet;

use indexmap::IndexMap;
use serde_json::{json, Value};
use topics_server_core::js::iso_time;
use topics_server_core::rusqlite::{params, Connection};

use super::topics_check::*;
use super::util::{parse_date, row, rows, text, truthy};
use crate::ports::CureHost;

const INVESTIGATION_KEY: &str = "topics-check:";
const UNKNOWN_CURE_AUTHOR: &str = "topics-check";
/// Fresh shots an "unknown" card gets before it is parked.
pub const UNKNOWN_RETRY_CAP: i64 = 2;
const INVESTIGATION_CREATOR: &str = "cron:topics-check";
/// Waits on purpose or a scarce resource: investigated once, never reopened.
const RECURRING_WAITS: [&str; 3] = ["resources", "chain-parked", "parent-idle"];

#[derive(Debug, Clone, PartialEq)]
pub struct Problem {
    pub key: String,
    pub cause: String,
    pub task_id: String,
    /// The key of the investigation card when several problems share one: the steps of the same idle parent.
    pub card_key: Option<String>,
}

impl Problem {
    fn investigation_key(&self) -> &str {
        self.card_key.as_deref().unwrap_or(&self.key)
    }
}

/// One key per problem; a bounce counts only moves inside the window and after the last cure.
pub fn problems_of(sample: &Sample, t: &Thresholds, cured_at: &IndexMap<String, i64>) -> Vec<Problem> {
    let mut out: Vec<Problem> = sample
        .stuck
        .iter()
        .filter(|c| c.cause != "person")
        .map(|c| Problem { key: format!("{}:{}", c.cause, c.id), cause: c.cause.clone(), task_id: c.id.clone(), card_key: None })
        .collect();
    let from = sample.at as f64 - t.card_moves_window_min * 60_000.0;
    let recent: Vec<&Move> = sample.moves.iter().filter(|m| m.at.is_some_and(|at| at as f64 >= from && at > cured_at.get(&m.id).copied().unwrap_or(0))).collect();
    out.extend(ping_pong_cards(recent, t).into_iter().map(|id| Problem { key: format!("bounce:{id}"), cause: "bounce".into(), task_id: id, card_key: None }));
    out
}

/// The readings and floors behind `resource_floor_active`; the floors are the
/// dispatcher's (`services/dispatch-capacity.ts`, the worktree setting).
pub struct FloorReading<'a> {
    pub disk_gb: Option<f64>,
    pub mem_gb: Option<f64>,
    pub disk_floor_gb: f64,
    pub runtime: &'a str,
    pub mem_floor_cli_gb: f64,
    pub mem_floor_native_gb: f64,
}

/// What the memory window of the dispatcher says, against the floor in force.
pub struct MemoryReading {
    pub measurable: bool,
    /// The lowest reading of the last 2 minutes; `None` while the window fills.
    pub held_gb: Option<f64>,
    /// The memory floor of the runtime in force.
    pub floor_gb: f64,
    /// What one more agent reserves.
    pub reservation_gb: f64,
    pub agents_working: usize,
}

/// Why a card waiting for memory needs no investigation right now; `None` opens it.
pub fn memory_silence_reason(r: &MemoryReading) -> Option<String> {
    if !r.measurable {
        return None;
    }
    let Some(held) = r.held_gb else {
        return Some("Memoria: nessuna indagine per ora, la finestra di 2 minuti non è ancora piena. Ricontrollo al giro dopo.".into()); // allow-italian: self-check row
    };
    let line = r.floor_gb + r.reservation_gb * (1 + r.agents_working) as f64;
    (held < line).then(|| {
        format!(
            "Memoria: nessuna indagine, il minimo degli ultimi 2 minuti è {held:.1} GB, sotto i {line:.1} GB (pavimento, una card in più e {} agenti al lavoro). L'attesa è normale.", // allow-italian: self-check row
            r.agents_working
        )
    })
}

/// Is a machine floor holding cards right now? The memory floor is the one of
/// the runtime in force.
pub fn resource_floor_active(r: &FloorReading) -> bool {
    let floor = if r.runtime == "cli" { r.mem_floor_cli_gb } else { r.mem_floor_native_gb };
    r.disk_gb.is_some_and(|d| d < r.disk_floor_gb) || r.mem_gb.is_some_and(|m| m < floor)
}

struct CardState {
    task: Value,
    run_open: bool,
    bound: bool,
    person_pin: bool,
    stay_local: bool,
    waiting_on_someone_else: bool,
    /// Delivered and waiting for CI: not stuck until the ceiling written on the card has passed.
    awaits_ci: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Opened {
    /// `opened`, `capped` or `off`.
    pub outcome: &'static str,
    pub card_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct PerfCard<'a> {
    pub key: &'a str,
    pub title: &'a str,
    pub body: &'a str,
}

/// Lives as long as the server: it remembers what it cured last round.
#[derive(Default)]
pub struct Cures {
    cured: HashSet<String>,
}

fn task_text<'a>(task: &'a Value, key: &str) -> &'a str {
    text(task, key).unwrap_or_default()
}

fn has(task: &Value, key: &str) -> bool {
    task.get(key).is_some_and(truthy)
}

fn note(host: &dyn CureHost, task_id: &str, content: &str) -> Result<(), String> {
    host.add_comment(json!({ "taskId": task_id, "author": "system", "kind": "service", "content": content }))
}

fn today(host: &dyn CureHost) -> String {
    iso_time(host.now()).chars().take(10).collect()
}

fn read(db: &Connection, host: &dyn CureHost, task_id: &str) -> Result<Option<CardState>, String> {
    let Some(task) = host.get(task_id) else { return Ok(None) };
    let found = row(
        db,
        "SELECT node_run_open AS open, archived, delegated_start_capability_id AS delegated, claude_task_id AS cid, overflowed_at AS overflowed, stay_local_until AS stayLocalUntil, review_wait_until AS reviewWait FROM tasks WHERE id = ?",
        params![task_id],
    )?;
    let Some(found) = found.filter(|r| !has(r, "archived")) else { return Ok(None) };
    let person_assignee = task_text(&task, "status") == "in_progress" && text(&task, "assignedTo").is_some_and(|a| !a.is_empty() && !is_agent_assignee(a));
    let expired = text(&found, "stayLocalUntil").filter(|u| !u.is_empty()).and_then(parse_date).is_some_and(|u| u <= host.now());
    let awaits_ci = task_text(&task, "status") == "in_progress" && text(&found, "reviewWait").and_then(parse_date).is_some_and(|u| u > host.now());
    Ok(Some(CardState {
        awaits_ci,
        run_open: found.get("open").and_then(Value::as_i64) == Some(1),
        bound: has(&found, "delegated") || text(&found, "cid").is_some_and(|c| c.starts_with("node-run:")),
        person_pin: has(&task, "machineId") && !has(&found, "overflowed"),
        stay_local: has(&task, "stayLocal") && !expired,
        waiting_on_someone_else: host.is_agent_working(text(&task, "dispatchState")) || has(&task, "waitOnPerson") || task_text(&task, "stage") == "human_review" || person_assignee,
        task,
    }))
}

/// Did the system's own last move put the card on the machine it sits on now?
fn system_placed(db: &Connection, task: &Value) -> Result<bool, String> {
    let Some(machine_id) = text(task, "machineId").filter(|m| !m.is_empty()) else { return Ok(false) };
    let last = row(db, "SELECT content FROM task_comments WHERE task_id = ? AND content LIKE 'Spostata %' ORDER BY created_at DESC, rowid DESC LIMIT 1", params![task_text(task, "id")])?; // allow-italian
    let to = last.as_ref().and_then(|l| text(l, "content")).map(move_target).unwrap_or("");
    if to.is_empty() {
        return Ok(false);
    }
    let machine = row(db, "SELECT name FROM machines WHERE id = ?", params![machine_id])?;
    Ok(machine.as_ref().and_then(|m| text(m, "name")) == Some(to))
}

/// When a person last put the card back into todo.
fn person_reopened_at(db: &Connection, host: &dyn CureHost, task_id: &str) -> Result<Option<String>, String> {
    let found = rows(db, "SELECT author, content, created_at FROM task_comments WHERE task_id = ? AND kind = 'status' ORDER BY created_at DESC", params![task_id])?;
    Ok(found
        .iter()
        .find(|r| {
            let author = task_text(r, "author");
            host.status_event_enters(task_text(r, "content"), "todo") && !["system", "dispatcher", UNKNOWN_CURE_AUTHOR].contains(&author)
        })
        .and_then(|r| text(r, "created_at").map(str::to_string)))
}

fn unknown_retries(db: &Connection, host: &dyn CureHost, task_id: &str) -> Result<i64, String> {
    let since = person_reopened_at(db, host, task_id)?.unwrap_or_default();
    let found = row(db, "SELECT COUNT(*) AS n FROM task_comments WHERE task_id = ? AND author = ? AND content LIKE 'Rimessa in coda%' AND created_at > ?", params![task_id, UNKNOWN_CURE_AUTHOR, since])?; // allow-italian
    Ok(found.and_then(|r| r.get("n").and_then(Value::as_i64)).unwrap_or(0))
}

/// The cure of one cause; `false` when there is none or it had nothing to do.
// The notes and reasons below are board text, in the language of the app.
fn cure(db: &Connection, host: &dyn CureHost, p: &Problem, state: &CardState) -> Result<bool, String> {
    let CardState { task, run_open, bound, person_pin, stay_local, waiting_on_someone_else, awaits_ci: _ } = state;
    let (run_open, bound, person_pin, stay_local, waiting) = (*run_open, *bound, *person_pin, *stay_local, *waiting_on_someone_else);
    let id = task_text(task, "id").to_string();
    let status = task_text(task, "status");
    let patch = |patch: Value| host.update(json!({ "taskId": id, "actor": "agent", "by": "topics-check", "patch": patch }));
    Ok(match p.cause.as_str() {
        "offline" | "seats" => {
            if status == "todo" && !run_open && !bound && has(task, "machineId") {
                return Ok(host.reassign(task));
            }
            if p.cause != "offline" || status != "in_progress" || !run_open || bound || person_pin || !has(task, "machineId") || has(task, "waitOnPerson") || task_text(task, "stage") == "human_review" {
                return Ok(false);
            }
            host.close_node_run(&id)?;
            let requeued = host.release(json!({
                "taskId": id, "requeue": true, "by": UNKNOWN_CURE_AUTHOR,
                "reason": "La macchina è spenta e la corsa non risponde più: chiudo la corsa e rimetto la card in coda.", // allow-italian
            }))?;
            host.emit_task(&requeued);
            host.reassign(&host.get(&id).unwrap_or(requeued));
            true
        }
        "hung-node" => {
            let Some(machine) = text(task, "machineId").filter(|m| !m.is_empty()) else { return Ok(false) };
            for _ in 0..host.wake_fail_threshold() {
                host.breaker_failure(machine);
            }
            note(host, &id, "Il nodo non risponde più: non gli mando altre card finché la finestra non si chiude da sola.")?; // allow-italian
            true
        }
        "missed-run" => {
            if status != "todo" || run_open || bound || waiting || !has(task, "scheduled") {
                return Ok(false);
            }
            let freed = patch(json!({ "scheduled": null }))?;
            host.emit_task(&freed);
            note(host, &id, "La corsa programmata è passata senza partire: tolgo il programma e la rimetto in coda.")?; // allow-italian
            true
        }
        "bounce" => {
            if status != "todo" || run_open || bound || person_pin || has(task, "stayLocal") {
                return Ok(false);
            }
            let until = iso_time(host.now() + host.board().empty_run_pin_ms);
            let pinned = patch(json!({ "machineId": null, "stayLocal": true, "stayLocalUntil": until }))?;
            host.emit_task(&pinned);
            note(host, &id, BOUNCE_CURE_NOTE)?;
            true
        }
        "parent-idle" => {
            let Some(parent_id) = text(task, "parentTaskId").filter(|p| !p.is_empty()) else { return Ok(false) };
            if (status != "todo" && status != "in_progress") || run_open || bound || has(task, "blockedByTaskId") || waiting {
                return Ok(false);
            }
            if let Some(parent) = host.get(parent_id) {
                let state = task_text(&parent, "status");
                let gave_up = state == "todo" && task_text(&parent, "dispatchState") == "failed";
                if !["review", "done", "backlog"].contains(&state) && !gave_up {
                    return Ok(false);
                }
            }
            let freed = patch(json!({ "parentTaskId": null }))?;
            host.emit_task(&freed);
            note(host, &id, "Il genitore non è più al lavoro: questo passo diventa una card a sé, così la coda lo prende.")?; // allow-italian
            true
        }
        "unknown" => {
            if status != "in_progress" || run_open || bound || person_pin || stay_local || waiting {
                return Ok(false);
            }
            let tries = unknown_retries(db, host, &id)?;
            let released = if tries < UNKNOWN_RETRY_CAP {
                host.release(json!({
                    "taskId": id, "requeue": true, "by": UNKNOWN_CURE_AUTHOR,
                    "reason": format!("Rimessa in coda (giro {} di {UNKNOWN_RETRY_CAP}): nessun turno vivo e nessuna domanda aperta, forse una ripartenza basta.", tries + 1), // allow-italian
                }))?
            } else {
                host.release(json!({
                    "taskId": id, "requeue": false, "by": UNKNOWN_CURE_AUTHOR, "parkState": host.parked_stopped(),
                    "reason": format!("Tolta dalla coda dopo {UNKNOWN_RETRY_CAP} tentativi a vuoto: nessun turno vivo e nessuna domanda aperta, serve un occhio umano."), // allow-italian
                }))?
            };
            host.emit_task(&released);
            true
        }
        _ => false,
    })
}

/// One open card per problem key is enough; a card closed today is not reopened today.
fn investigated(db: &Connection, host: &dyn CureHost, p: &Problem, board_id: &str) -> Result<bool, String> {
    let key_at = (INVESTIGATION_KEY.len() + "YYYY-MM-DD:".len() + 1) as i64;
    Ok(row(
        db,
        "SELECT 1 FROM tasks WHERE project_id = ? AND claude_task_id LIKE ? AND substr(claude_task_id, ?) = ? AND ((status != 'done' AND COALESCE(archived, 0) = 0) OR substr(created_at, 1, 10) = ?)",
        params![board_id, format!("{INVESTIGATION_KEY}%"), key_at, p.investigation_key(), today(host)],
    )?
    .is_some())
}

fn opened_today(db: &Connection, board_id: &str, day: &str) -> Result<i64, String> {
    let found = row(db, "SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? AND claude_task_id LIKE ? AND substr(created_at, 1, 10) = ?", params![board_id, format!("{INVESTIGATION_KEY}%"), day])?;
    Ok(found.and_then(|r| r.get("n").and_then(Value::as_i64)).unwrap_or(0))
}

fn investigate(db: &Connection, host: &dyn CureHost, p: &Problem, inv: &InvestigationSettings) -> Result<&'static str, String> {
    let Some(board) = inv.board_id.as_deref().filter(|b| !b.is_empty()) else { return Ok("off") };
    let day = today(host);
    if investigated(db, host, p, board)? {
        return Ok("skipped");
    }
    // A closed investigation of a wait does not start an agent again: the recurrence is written on it.
    if RECURRING_WAITS.contains(&p.cause.as_str()) {
        let closed = row(db, "SELECT id FROM tasks WHERE project_id = ? AND fingerprint = ? ORDER BY created_at DESC LIMIT 1", params![board, format!("{INVESTIGATION_KEY}{}", p.investigation_key())])?;
        if let Some(closed) = closed {
            host.add_comment(json!({
                "taskId": task_text(&closed, "id"), "author": "topics-check", "kind": "service", "once": true, "replaces": "Ricomparso:", // allow-italian
                "content": format!("Ricomparso: la card {} è di nuovo ferma per lo stesso motivo. Nessun agente nuovo.", p.task_id), // allow-italian: board comment
            }))?;
            return Ok("skipped");
        }
    }
    if opened_today(db, board, &day)? >= inv.per_day {
        return Ok("capped");
    }
    let what = if p.cause == "bounce" { "la card rimbalza fra i nodi" } else { cause_text(&p.cause) }; // allow-italian
    let title = format!("Verifica: {what}"); // allow-italian
    let description = format!("Problema {}: la card {} resta rossa nella Verifica e la cura nota non c'è o non l'ha tolta.", p.investigation_key(), p.task_id); // allow-italian
    let fingerprint = format!("{INVESTIGATION_KEY}{}", p.investigation_key());
    let idempotency = format!("{INVESTIGATION_KEY}{day}:{}", p.investigation_key());
    let merged = host.gate_automation_card(json!({
        "projectId": board, "text": title, "description": description, "createdBy": INVESTIGATION_CREATOR, "fingerprint": fingerprint,
        "idempotencyKey": idempotency, "allowDuplicate": true,
    }))?;
    if merged.is_some() {
        return Ok("skipped");
    }
    let card = host.create(json!({
        "projectId": board, "status": "backlog", "idempotencyKey": idempotency,
        "text": title, "description": description, "createdBy": INVESTIGATION_CREATOR, "fingerprint": fingerprint,
    }))?;
    note(host, &p.task_id, &format!("Indagine aperta: card {}.", task_text(&card, "id")))?; // allow-italian
    Ok("investigated")
}

fn card_id(task: &Value) -> Option<String> {
    text(task, "id").map(str::to_string)
}

/// The card of a red daily reading: same board, key prefix and daily cap.
pub fn open_daily(db: &Connection, host: &dyn CureHost, inv: &InvestigationSettings, title: &str, body: &str) -> Result<Opened, String> {
    let Some(board) = inv.board_id.as_deref().filter(|b| !b.is_empty()) else { return Ok(Opened { outcome: "off", card_id: None }) };
    let day = today(host);
    if opened_today(db, board, &day)? >= inv.per_day {
        return Ok(Opened { outcome: "capped", card_id: None });
    }
    let fingerprint = format!("{INVESTIGATION_KEY}daily:{title}");
    let gate = json!({ "projectId": board, "text": title, "description": body, "createdBy": INVESTIGATION_CREATOR, "fingerprint": fingerprint });
    if let Some(merged) = host.gate_automation_card(gate)? {
        return Ok(Opened { outcome: "opened", card_id: card_id(&merged) });
    }
    let card = host.create(json!({
        "projectId": board, "status": "backlog", "idempotencyKey": format!("{INVESTIGATION_KEY}{day}:daily"),
        "text": title, "description": body, "createdBy": INVESTIGATION_CREATOR, "fingerprint": fingerprint,
    }))?;
    host.emit_task(&card);
    Ok(Opened { outcome: "opened", card_id: card_id(&card) })
}

/// The cure card of a red performance voice: one per key, straight into Todo.
pub fn open_perf(db: &Connection, host: &dyn CureHost, inv: &InvestigationSettings, f: &PerfCard) -> Result<Opened, String> {
    let Some(board) = inv.board_id.as_deref().filter(|b| !b.is_empty()) else { return Ok(Opened { outcome: "off", card_id: None }) };
    let day = today(host);
    let fingerprint = format!("{INVESTIGATION_KEY}{}", f.key);
    let gate = json!({ "projectId": board, "text": f.title, "description": f.body, "createdBy": INVESTIGATION_CREATOR, "fingerprint": fingerprint });
    if let Some(merged) = host.gate_automation_card(gate)? {
        return Ok(Opened { outcome: "opened", card_id: card_id(&merged) });
    }
    if opened_today(db, board, &day)? >= inv.per_day {
        return Ok(Opened { outcome: "capped", card_id: None });
    }
    let card = host.create(json!({
        "projectId": board, "status": "todo", "idempotencyKey": format!("{INVESTIGATION_KEY}{day}:{}", f.key),
        "text": f.title, "description": f.body, "createdBy": INVESTIGATION_CREATOR, "fingerprint": fingerprint,
    }))?;
    host.emit_task(&card);
    Ok(Opened { outcome: "opened", card_id: card_id(&card) })
}

fn report(key: &str, outcome: &str) -> CureReport {
    CureReport { key: key.to_string(), outcome: outcome.to_string(), note: None }
}

impl Cures {
    /// One round over the last sample. A failure on one problem never stops the others.
    pub fn run(&mut self, db: &Connection, host: &dyn CureHost, sample: &Sample, t: &Thresholds, inv: &InvestigationSettings) -> Result<Vec<CureReport>, String> {
        let mut reports = host.run_silent_node_cure(sample).unwrap_or_else(|error| {
            eprintln!("[topics-check] silent-node cure failed: {error}");
            Vec::new()
        });
        let detached: HashSet<String> = reports.iter().filter_map(|r| r.key.strip_prefix("silent-node:card:")).map(str::to_string).collect();
        let pin = host.board().empty_run_pin_ms;
        let mut cured_at = IndexMap::new();
        for m in &sample.moves {
            if !cured_at.contains_key(&m.id) {
                let at = bounce_cured_at(db, &m.id, pin)?;
                if at > 0 {
                    cured_at.insert(m.id.clone(), at);
                }
            }
        }
        let mut seen: HashSet<String> = HashSet::new();
        let mut problems: Vec<(Problem, CardState)> = Vec::new();
        for raw in problems_of(sample, t, &cured_at) {
            let cause = raw.cause.clone();
            if detached.contains(&raw.task_id) && ["offline", "seats", "hung-node"].contains(&cause.as_str()) {
                continue;
            }
            if cause == "working-idle" || (cause == "resources" && !host.resource_floor_active()) {
                continue;
            }
            // The Mac really is short of memory: nothing to fix. One line says so.
            if let Some(silence) = (cause == "memory").then(|| host.memory_silence()).flatten() {
                if !reports.iter().any(|r| r.note.as_deref() == Some(silence.as_str())) {
                    reports.push(CureReport { note: Some(silence), ..report(&raw.key, "skipped") });
                }
                continue;
            }
            let Some(mut state) = read(db, host, &raw.task_id)? else { continue };
            if state.awaits_ci {
                continue;
            }
            if cause == "bounce" && task_text(&state.task, "status") != "todo" {
                continue;
            }
            if cause == "resources" && has_recorded_todo_wait(task_text(&state.task, "status"), text(&state.task, "dispatchState"), text(&state.task, "dispatchError")) {
                continue;
            }
            if cause == "bounce" && state.person_pin && system_placed(db, &state.task)? {
                state.person_pin = false;
            }
            let machine = text(&state.task, "machineId").filter(|m| !m.is_empty());
            // The green cards nobody lands are one problem: whoever takes it goes through the whole review column.
            let key = match (cause.as_str(), machine) {
                ("green-unqueued", _) => cause.clone(),
                ("hung-node", Some(m)) => format!("hung-node:{m}"),
                ("memory" | "resources", _) => format!("{cause}:{}", text(&state.task, "machineId").unwrap_or("local")),
                _ => raw.key.clone(),
            };
            if !seen.insert(key.clone()) {
                continue;
            }
            let parent = (cause == "parent-idle").then(|| text(&state.task, "parentTaskId")).flatten().filter(|p| !p.is_empty());
            let card_key = parent.map(|p| format!("parent-idle:{p}"));
            problems.push((Problem { key, card_key, ..raw }, state));
        }
        self.cured.retain(|k| seen.contains(k));
        for (p, state) in &problems {
            let outcome = self.settle(db, host, p, state, inv);
            match outcome {
                Ok(outcome) => reports.push(report(&p.key, outcome)),
                Err(error) => {
                    eprintln!("[topics-check] cure failed: {} {error}", p.key);
                    reports.push(report(&p.key, "skipped"));
                }
            }
        }
        Ok(reports)
    }

    fn settle(&mut self, db: &Connection, host: &dyn CureHost, p: &Problem, state: &CardState, inv: &InvestigationSettings) -> Result<&'static str, String> {
        let machine = text(&state.task, "machineId").filter(|m| !m.is_empty());
        if p.cause == "hung-node" && machine.is_some_and(|m| host.breaker_is_open(m)) {
            return Ok("skipped");
        }
        // Decisions of a person: a spent plan, spent attempts, a card on no project.
        if p.cause == "plan" || p.cause == "attempts" || p.cause == "no-project" {
            return Ok("skipped");
        }
        let open = match inv.board_id.as_deref().filter(|b| !b.is_empty()) {
            Some(board) => investigated(db, host, p, board)?,
            None => false,
        };
        if !self.cured.contains(&p.key) && cure(db, host, p, state)? {
            self.cured.insert(p.key.clone());
            return Ok("cured");
        }
        if open {
            return Ok("skipped");
        }
        let outcome = investigate(db, host, p, inv)?;
        if outcome == "off" {
            self.cured.remove(&p.key);
        }
        Ok(outcome)
    }
}
