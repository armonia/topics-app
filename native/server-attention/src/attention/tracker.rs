//! What the session tracker tells the store (`server/attention/tracker-sync.ts`).

use std::collections::{HashMap, HashSet};

use serde_json::Value;

use super::background::{finished_tasks_of_transcript_line, queued_tasks_of_transcript_line, task_changes_of_hook, FinishedTask, TaskChange};
use super::compose::ProcessEnd;
use super::js::{iso, truthy};
use super::store::{AttentionStore, TurnEnd};
use crate::ports::MonitorEnds;

/// The tasks a hook starts or ends.
pub fn hook_tasks(store: &mut AttentionStore, subject: Option<&str>, payload: &Value, t: i64) {
    let Some(subject) = subject else { return };
    store.apply_task_changes(subject, &task_changes_of_hook(payload, &iso(t)));
}

fn phase(state: &Value) -> &str {
    state["phase"].as_str().unwrap_or("")
}

fn is_turn_work(state: &Value) -> bool {
    matches!(phase(state), "running" | "tool-running" | "awaiting-approval")
}

/// A terminal's turn opens: the first one after its cron takes it.
fn start_terminal_turn(store: &mut AttentionStore, subject: &str) {
    store.apply_task_changes(subject, &[TaskChange::RemoveOneShotCrons]);
    store.turn_started(subject, None, None);
}

/// Besides the phase: the wait it shows, and a terminal's turns. `prev` and
/// `next` are `ClaudeSessionState` objects.
#[allow(clippy::too_many_arguments)]
pub fn sync_attention(store: &mut AttentionStore, subject: Option<&str>, prev: &Value, next: &Value, event: Option<&str>, terminal: bool, t: i64) {
    let Some(subject) = subject else { return };
    let waiting = matches!(phase(next), "awaiting-approval" | "paused");
    let pending = &next["pendingApproval"];
    if waiting && truthy(Some(pending)) {
        let kind = if pending["kind"] == "plan" {
            "plan"
        } else if truthy(pending.get("question")) {
            "question"
        } else {
            "permission"
        };
        let requested = pending["requestedAt"].as_f64().unwrap_or(0.0) as i64;
        store.open_hold(subject, "phase", kind, &format!("phase:{requested}"), pending["prompt"].as_str(), Some(&iso(requested)));
    } else if !waiting {
        store.close_hold(subject, "phase");
    }
    if !terminal {
        return;
    }
    if event == Some("UserPromptSubmit") || (event.is_none() && phase(next) == "running" && phase(prev) != "running" && !is_turn_work(prev)) {
        start_terminal_turn(store, subject);
    } else if event == Some("Stop") {
        let id = format!("stop:{}:{t}", next["claudeSessionId"].as_str().unwrap_or("undefined"));
        store.turn_ended(subject, TurnEnd { turn_id: Some(id), outcome: Some("done".into()), at: Some(iso(t)), ..Default::default() });
    } else if event == Some("SessionEnd") {
        store.process_ended(subject, &ProcessEnd { cause: "session-end".into(), by_person: true, ..Default::default() });
    } else if is_turn_work(prev) && matches!(phase(next), "awaiting-user" | "dormant" | "completed" | "error") {
        // At rest with no Stop (an Esc interrupt): nothing to announce.
        store.turn_ended(subject, TurnEnd::default());
    }
}

/// A turn the transcript opened while the one before still reads at work.
pub fn transcript_turn_started(store: &mut AttentionStore, subject: &str, prev: &Value) {
    if is_turn_work(prev) {
        start_terminal_turn(store, subject);
    }
}

/// How long a queued notice keeps its task in flight from when its turn stopped.
pub const NOTICE_WAKE_MS: i64 = 60_000;
/// How long after a snapshot emptied a chat's map a parked turn waits.
pub const EMPTIED_QUIET_MS: i64 = 5_000;

struct Queued {
    task: FinishedTask,
    at: i64,
    late: bool,
}

/// The task ends a session's transcript reports, per subject (`createTranscriptEnds`).
#[derive(Default)]
pub struct TranscriptEnds {
    queued: HashMap<String, Vec<Queued>>,
    drained: HashSet<String>,
    emptied_at: HashMap<String, i64>,
}

impl TranscriptEnds {
    fn finish(&mut self, store: &mut AttentionStore, subject: &str, tasks: &[FinishedTask], late: bool) {
        if tasks.is_empty() {
            return;
        }
        let before = store.counting_tasks(subject);
        let ids: Vec<String> = tasks.iter().flat_map(|f| [Some(f.id.clone()), f.tool_use_id.clone().filter(|t| !t.is_empty())]).flatten().collect();
        store.finish_background_tasks(subject, &ids, late);
        if before > 0 && store.counting_tasks(subject) == 0 {
            self.drained.insert(subject.to_string());
        }
    }

    fn settle(&mut self, subject: &str, ids: &[String]) {
        if let Some(notices) = self.queued.get_mut(subject) {
            notices.retain(|q| !ids.contains(&q.task.id));
            if notices.is_empty() {
                self.queued.remove(subject);
            }
        }
    }

    /// A transcript line the CLI wrote at `at`; `late`: a reattach's catch-up.
    pub fn read(&mut self, store: &mut AttentionStore, monitors: &dyn MonitorEnds, subject: &str, line: &str, at: i64, late: bool) {
        let queued = queued_tasks_of_transcript_line(line, monitors);
        if !queued.is_empty() {
            let notices = self.queued.entry(subject.to_string()).or_default();
            for task in queued {
                if !notices.iter().any(|q| q.task.id == task.id) {
                    notices.push(Queued { task, at, late });
                }
            }
        }
        let finished = finished_tasks_of_transcript_line(line, monitors);
        let of_before = |f: &FinishedTask| late || self.queued.get(subject).is_some_and(|n| n.iter().any(|q| q.task.id == f.id && q.late));
        let (before, live): (Vec<_>, Vec<_>) = finished.iter().cloned().partition(of_before);
        self.finish(store, subject, &before, true);
        self.finish(store, subject, &live, false);
        let ids: Vec<String> = finished.into_iter().map(|f| f.id).collect();
        self.settle(subject, &ids);
    }

    /// The notices still held `NOTICE_WAKE_MS` after their turn stopped leave.
    pub fn expire(&mut self, store: &mut AttentionStore, subject: &str, state: &Value, t: i64) {
        if matches!(phase(state), "running" | "tool-running" | "awaiting-approval" | "paused") {
            return;
        }
        let Some(notices) = self.queued.get(subject) else { return };
        let stopped = state["phaseUpdatedAt"].as_f64().map(|p| p as i64);
        let expired: Vec<(FinishedTask, bool)> = notices
            .iter()
            .filter(|n| {
                let from = if n.late { Some(n.at) } else { stopped.map(|s| s.max(n.at)) };
                from.is_some_and(|from| t - from >= NOTICE_WAKE_MS)
            })
            .map(|n| (n.task.clone(), n.late))
            .collect();
        self.settle(subject, &expired.iter().map(|(f, _)| f.id.clone()).collect::<Vec<_>>());
        for late in [true, false] {
            let of: Vec<FinishedTask> = expired.iter().filter(|(_, l)| *l == late).map(|(f, _)| f.clone()).collect();
            self.finish(store, subject, &of, late);
        }
    }

    /// A chat's whole-map rewrite took out the last counting task.
    pub fn emptied(&mut self, subject: &str, at: i64) {
        self.emptied_at.insert(subject.to_string(), at);
    }

    /// A transcript row woke the parked turn.
    pub fn woke(&mut self, subject: &str) {
        self.emptied_at.remove(subject);
    }

    pub fn drained(&self, subject: &str, t: i64) -> bool {
        self.drained.contains(subject)
            || (self.emptied_at.get(subject).is_some_and(|at| t - at >= EMPTIED_QUIET_MS) && self.queued.get(subject).is_none_or(Vec::is_empty))
    }

    /// A turn that parks starts over.
    pub fn parked(&mut self, subject: &str) {
        self.drained.remove(subject);
        self.emptied_at.remove(subject);
    }
}
