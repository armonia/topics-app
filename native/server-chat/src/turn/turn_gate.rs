//! `services/turn-gate.ts`: the one door for "may this turn start?". Fail open:
//! a pause that cannot be read blocks nobody.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use topics_server_core::rusqlite::{params, Connection, OptionalExtension};

pub use crate::api::GateAnswer;
use crate::ports::QuotaBrake;

/// Who is starting the turn. `Automation` carries the source's name
/// (`goal-nudge`, `boot-resume`, `agent-spawn`, ...).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnOrigin {
    Person,
    Automation(String),
}

#[derive(Debug, Default, Clone)]
pub struct GateScope<'a> {
    pub folder: Option<&'a str>,
    pub session_key: Option<&'a str>,
    pub target_folder: Option<&'a str>,
}

fn allowed() -> GateAnswer {
    GateAnswer { allowed: true, reason: None, message: None }
}

pub fn turn_gate(db: &Connection, brake: &dyn QuotaBrake, origin: &TurnOrigin, project_id: Option<&str>, now_ms: i64, scope: &GateScope<'_>) -> GateAnswer {
    let TurnOrigin::Automation(source) = origin else { return allowed() };
    if project_id.is_some_and(|p| !p.is_empty() && brake.project_is_paused(db, p, now_ms)) {
        return GateAnswer { allowed: false, reason: Some("project-paused"), message: None };
    }
    // The weekly budget stops what starts or feeds a sub-agent.
    if matches!(source.as_str(), "agent-spawn" | "child-send") {
        let folder = brake.budget_folder_for_launch(db, scope.session_key, scope.folder, scope.target_folder);
        if let Some((name, refusal)) = brake.weekly_budget_overrun(db, folder.as_deref(), now_ms) {
            if !brake.take_pass(db, &name, now_ms) {
                return GateAnswer { allowed: false, reason: Some("project-over-budget"), message: Some(refusal) };
            }
        }
    }
    allowed()
}

fn topic_folder(db: &Connection, topic_id: &str) -> Result<Option<String>, String> {
    db.query_row("SELECT project_path FROM topics WHERE id = ?1", params![topic_id], |r| r.get::<_, Option<String>>(0))
        .optional()
        .map(|row| row.flatten().filter(|p| !p.is_empty()))
        .map_err(|e| e.to_string())
}

pub fn project_folder_of_topic(db: &Connection, topic_id: Option<&str>) -> Option<String> {
    let id = topic_id.filter(|t| !t.is_empty())?;
    topic_folder(db, id).unwrap_or(None)
}

pub fn project_id_of_topic(db: &Connection, brake: &dyn QuotaBrake, topic_id: Option<&str>) -> Option<String> {
    let folder = project_folder_of_topic(db, topic_id)?;
    brake.project_id_of_folder(db, &folder).unwrap_or(None)
}

pub fn turn_gate_for_topic(db: &Connection, brake: &dyn QuotaBrake, origin: &TurnOrigin, topic_id: Option<&str>, now_ms: i64) -> GateAnswer {
    if *origin == TurnOrigin::Person {
        return allowed();
    }
    let project = project_id_of_topic(db, brake, topic_id);
    turn_gate(db, brake, origin, project.as_deref(), now_ms, &GateScope::default())
}

type Thunk = Box<dyn FnOnce() -> Result<(), String> + Send>;
type Resumed = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Default)]
struct Held {
    /// Per project, in the order first parked; a repeated key replaces.
    turns: HashMap<String, Vec<(String, Thunk)>>,
    next: u64,
    listeners: Vec<(u64, Resumed)>,
}

/// What a gate holds, in memory. Clones share it.
#[derive(Clone, Default)]
pub struct HeldTurns {
    inner: Arc<Mutex<Held>>,
}

impl HeldTurns {
    /// `run` should only start the turn, not wait for its end.
    pub fn hold_until_resumed(&self, project_id: &str, key: &str, run: impl FnOnce() -> Result<(), String> + Send + 'static) {
        let mut held = super::lock(&self.inner);
        let turns = held.turns.entry(project_id.to_string()).or_default();
        match turns.iter_mut().find(|t| t.0 == key) {
            Some(turn) => turn.1 = Box::new(run),
            None => turns.push((key.to_string(), Box::new(run))),
        }
    }

    pub fn held_count(&self, project_id: &str) -> usize {
        super::lock(&self.inner).turns.get(project_id).map_or(0, Vec::len)
    }

    /// Runs and clears everything parked; how many succeeded.
    pub fn release(&self, project_id: &str) -> usize {
        let turns = super::lock(&self.inner).turns.remove(project_id).unwrap_or_default();
        let mut done = HashSet::new();
        for (key, run) in turns {
            match run() {
                Ok(()) => {
                    done.insert(key);
                }
                Err(error) => eprintln!("[turn-gate] held run failed: {error}"),
            }
        }
        done.len()
    }

    pub fn on_project_resumed(&self, listener: impl Fn(&str) + Send + Sync + 'static) -> u64 {
        let mut held = super::lock(&self.inner);
        held.next += 1;
        let id = held.next;
        held.listeners.push((id, Arc::new(listener)));
        id
    }

    pub fn unsubscribe(&self, id: u64) {
        super::lock(&self.inner).listeners.retain(|l| l.0 != id);
    }

    /// Called on every closing of a pause.
    pub fn fire_project_resumed(&self, project_id: &str) {
        self.release(project_id);
        let listeners: Vec<Resumed> = super::lock(&self.inner).listeners.iter().map(|l| l.1.clone()).collect();
        for listener in listeners {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| listener(project_id)));
        }
    }
}
