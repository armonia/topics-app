//! Why a card is not moving (`shared/board-queue-reason.ts`): one key and its
//! values, in the order the dispatcher itself decides. The words live in the
//! catalogues of whoever draws the chip.

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::dates;
use super::text::{compare, filled};
use crate::js_compat::{round, utf16_prefix};
use crate::ports::CardWords;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum QueueReasonKind {
    CloudPace,
    CloudRefused,
    NodeWaking,
    Slot,
    Blocked,
    Deferred,
    Attempts,
    DispatchOff,
    NoProject,
    ParentTurn,
    ParentIdle,
    HeavyHold,
    HeavyBusy,
    ResourceFloor,
    ResourcePressure,
    SpendCap,
    NodeUnreachable,
    #[serde(rename = "project-paused")]
    ProjectPaused,
    PlanWindow,
    ChecklistFrozen,
    ChildrenParked,
    Parked,
    NoAgent,
    Unknown,
}

/// `queued` moves by itself in order, `waiting` starts again by itself,
/// `stalled` needs a person.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum QueueTone {
    Queued,
    Waiting,
    Stalled,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct QueueReason {
    pub kind: QueueReasonKind,
    pub tone: QueueTone,
    /// Base key: `<key>.head`, `<key>.detail` and `<key>.title` are the chip.
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<Map<String, Value>>,
}

/// The base keys each kind can emit: the catalogue tests walk them.
pub fn queue_reason_message_keys(kind: QueueReasonKind) -> &'static [&'static str] {
    use QueueReasonKind::*;
    match kind {
        Slot => &["board.queue.slot.first", "board.queue.slot.ahead"],
        Blocked => &["board.queue.blocked.named", "board.queue.blocked.anon"],
        Deferred => &["board.queue.deferred.soon", "board.queue.deferred.soonBecause", "board.queue.deferred.later", "board.queue.deferred.laterBecause"],
        Attempts => &["board.queue.attempts"],
        DispatchOff => &["board.queue.dispatchOff"],
        NoProject => &["board.queue.noProject"],
        ParentTurn => &["board.queue.parentTurn"],
        ParentIdle => &["board.queue.parentIdle"],
        HeavyHold => &["board.queue.heavyHold.alone", "board.queue.heavyHold.blocking"],
        HeavyBusy => &["board.queue.heavyBusy"],
        ResourceFloor => &["board.queue.resourceFloor", "board.queue.memory.measured", "board.queue.memory.measuring"],
        ResourcePressure => &["board.queue.resourcePressure", "board.queue.machineTurns"],
        SpendCap => &["board.queue.spendCap"],
        NodeUnreachable => &["board.queue.nodeUnreachable"],
        ProjectPaused => &["board.queue.projectPaused"],
        PlanWindow => &["board.queue.planWindow"],
        ChecklistFrozen => &["board.queue.checklistFrozen.one", "board.queue.checklistFrozen.many"],
        ChildrenParked => &["board.queue.childrenParked.one", "board.queue.childrenParked.many"],
        Parked => &["board.queue.parked.backlog", "board.queue.parked.backlogBecause", "board.queue.parked.review", "board.queue.parked.reviewBecause"],
        NoAgent => &[
            "board.queue.noAgent",
            "board.queue.noAgent.minutes",
            "board.queue.noAgent.hours",
            "board.queue.noAgent.node",
            "board.queue.noAgent.cloud",
            "board.queue.noAgent.pr",
        ],
        NodeWaking => &["board.queue.nodeWaking"],
        CloudPace => &["board.queue.cloudPace"],
        CloudRefused => &["board.queue.cloudRefused"],
        Unknown => &["board.queue.unknown"],
    }
}

/// The `dispatch_error` a silent node writes on the card.
pub const NODE_UNREACHABLE_ERROR: &str = "node_unreachable";
/// The code a card held by the memory queue carries in `dispatch_error`.
pub const WAITING_MEMORY_REASON: &str = "waiting-memory";
/// Up to here a deferral is said in minutes, past it on the clock.
const NEAR_DEFERRAL_MIN: f64 = 90.0;

/// The block that stops the whole machine, with the sentence it composed.
#[derive(Debug, Clone, Deserialize)]
pub struct DispatchBlock {
    /// `resources`, `pressure`, `spend`, `plan` or `paused`.
    pub kind: String,
    pub reason: String,
    /// The computer is hot: the card draws its own line, with «Resume now».
    #[serde(default)]
    pub heat: bool,
    /// The turn ceiling is full: the noun of the computer the card names.
    #[serde(default)]
    pub machine: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeWaking {
    pub node: String,
    pub next_at: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CloudRefusal {
    pub repo: String,
    pub until: String,
}

/// The line one more card needs, and the lowest free reading of the window.
#[derive(Debug, Clone, Copy, Deserialize)]
pub struct MemoryWait {
    #[serde(rename = "needGB")]
    pub need_gb: f64,
    #[serde(rename = "freeGB")]
    pub free_gb: Option<f64>,
}

/// Where a card works when no agent of this machine is in it: `node`, `cloud` or `pr`.
#[derive(Debug, Clone, Deserialize)]
pub struct Elsewhere {
    #[serde(rename = "where")]
    pub place: String,
    pub label: String,
}

/// What the row of the card cannot say.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct QueueContext {
    pub now: String,
    pub auto_dispatch: bool,
    pub node_name: Option<String>,
    pub retry_cap: f64,
    /// Eligible cards served before this one, on every board.
    pub ahead: f64,
    pub heavy_held: bool,
    pub heavy_in_flight: bool,
    pub behind: Option<f64>,
    pub dispatch_block: Option<DispatchBlock>,
    pub node_waking: Option<NodeWaking>,
    pub cloud_pace_hold: Option<String>,
    pub cloud_refusal: Option<CloudRefusal>,
    pub project_paused: bool,
    pub memory_wait: Option<MemoryWait>,
    pub elsewhere: Option<Elsewhere>,
    pub parent_status: Option<String>,
    pub projectless: bool,
    pub open_subtasks: f64,
}

/// What is read of the blocking card.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Blocker {
    pub text: String,
    pub status: String,
    pub archived: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct QueueTask {
    pub status: String,
    pub parent_task_id: Option<String>,
    pub dispatch_state: Option<String>,
    pub dispatch_attempts: f64,
    pub dispatch_deferred_until: Option<String>,
    pub dispatch_error: Option<String>,
    /// A scheduled run outside Topics works this card.
    pub scheduled_by: Option<String>,
    /// Who brought the card to review when it was not the agent.
    pub delivered_reason: Option<String>,
    pub blocked_by_task_id: Option<String>,
    pub blocked_by_pr: Option<i64>,
    pub blocked_by: Option<Blocker>,
    pub assigned_to: Option<String>,
    pub machine_id: Option<String>,
    pub updated_at: Option<String>,
}

fn said(kind: QueueReasonKind, tone: QueueTone, key: impl Into<String>, params: Value) -> Option<QueueReason> {
    let params = match params {
        Value::Object(map) => Some(map),
        _ => None,
    };
    Some(QueueReason { kind, tone, key: key.into(), params })
}

/// The chip of a card held by its project's pause.
pub fn project_paused_reason() -> QueueReason {
    QueueReason { kind: QueueReasonKind::ProjectPaused, tone: QueueTone::Waiting, key: "board.queue.projectPaused".into(), params: None }
}

/// The hole, declared: a reason the server could not compute is never "in queue".
pub fn queue_reason_unknown() -> QueueReason {
    QueueReason { kind: QueueReasonKind::Unknown, tone: QueueTone::Stalled, key: "board.queue.unknown".into(), params: None }
}

/// Outside Todo nobody honours a promise to start again. Silent without one.
fn out_of_queue_promise(task: &QueueTask, base: &str) -> Option<QueueReason> {
    if task.dispatch_state.as_deref() != Some("waiting") && filled(task.dispatch_deferred_until.as_deref()).is_none() {
        return None;
    }
    match filled(task.dispatch_error.as_deref()) {
        Some(reason) => said(QueueReasonKind::Parked, QueueTone::Stalled, format!("{base}Because"), json!({ "reason": reason })),
        None => said(QueueReasonKind::Parked, QueueTone::Stalled, base, Value::Null),
    }
}

/// Why this card is still, or nothing when the question does not arise.
/// `format_time` writes a time; `None` is the clock of this machine.
pub fn derive_queue_reason(task: &QueueTask, ctx: &QueueContext, words: &dyn CardWords, format_time: Option<&dyn Fn(&str) -> String>) -> Option<QueueReason> {
    use QueueReasonKind::*;
    use QueueTone::*;
    let clock = |iso: &str| format_time.map_or_else(|| dates::format_clock(iso), |f| f(iso));
    let state = task.dispatch_state.as_deref();
    let error = filled(task.dispatch_error.as_deref());
    let parent = filled(task.parent_task_id.as_deref());

    match task.status.as_str() {
        "review" => return review_reason(task, ctx.open_subtasks),
        "done" => return None,
        _ if matches!(state, Some("starting" | "working")) => return None,
        "backlog" | "in_progress" => return outside_todo(task, ctx, words),
        "todo" => {}
        _ => return None,
    }

    // Planned work, not queued work: no queue sentence would be true here.
    if filled(task.scheduled_by.as_deref()).is_some() {
        return None;
    }
    if parent.is_some() {
        return if ctx.parent_status.as_deref() == Some("in_progress") {
            said(ParentTurn, Waiting, "board.queue.parentTurn", Value::Null)
        } else {
            said(ParentIdle, Stalled, "board.queue.parentIdle", Value::Null)
        };
    }
    if ctx.projectless {
        return said(NoProject, Stalled, "board.queue.noProject", Value::Null);
    }
    // Before the generic deferral, which would print a clock on a card that does
    // not start again by itself.
    if let Some(machine) = filled(task.machine_id.as_deref()).filter(|_| error == Some(NODE_UNREACHABLE_ERROR)) {
        return said(NodeUnreachable, Stalled, "board.queue.nodeUnreachable", json!({ "node": ctx.node_name.as_deref().unwrap_or(machine) }));
    }
    // Before the window: a wait for a pull request ends with the merge, not with the clock.
    if let Some(pr) = task.blocked_by_pr.filter(|pr| *pr != 0) {
        let name = format!("PR #{pr}");
        return said(Blocked, Waiting, "board.queue.blocked.named", json!({ "id": name, "who": name }));
    }
    if let Some(until) = filled(task.dispatch_deferred_until.as_deref()).filter(|until| compare(until, &ctx.now).is_gt()) {
        return deferred(until, &ctx.now, error, &clock);
    }
    if let Some(blocker_id) = filled(task.blocked_by_task_id.as_deref()) {
        let id = utf16_prefix(blocker_id, 8);
        match &task.blocked_by {
            Some(b) if b.status == "done" || b.archived => {}
            Some(b) => return said(Blocked, Waiting, "board.queue.blocked.named", json!({ "id": id, "who": b.text })),
            None => return said(Blocked, Waiting, "board.queue.blocked.anon", json!({ "id": id })),
        }
    }
    if task.dispatch_attempts >= ctx.retry_cap {
        return said(Attempts, Stalled, "board.queue.attempts", json!({ "attempts": task.dispatch_attempts, "cap": ctx.retry_cap }));
    }
    // After the reasons of the card: written first it would cover them all.
    if !ctx.auto_dispatch {
        return said(DispatchOff, Stalled, "board.queue.dispatchOff", Value::Null);
    }
    if ctx.project_paused {
        return Some(project_paused_reason());
    }
    // A held heavy card is the plug of the queue, not one waiting its turn.
    if ctx.heavy_held {
        let behind = ctx.behind.unwrap_or(0.0);
        let key = if behind == 0.0 { "board.queue.heavyHold.alone" } else { "board.queue.heavyHold.blocking" };
        return said(HeavyHold, Waiting, key, json!({ "behind": behind }));
    }
    if ctx.heavy_in_flight {
        return said(HeavyBusy, Waiting, "board.queue.heavyBusy", Value::Null);
    }
    if let Some(block) = &ctx.dispatch_block {
        return machine_block_reason(block, ctx.memory_wait);
    }
    if let Some(waking) = &ctx.node_waking {
        return said(NodeWaking, Waiting, "board.queue.nodeWaking", json!({ "node": waking.node, "clock": clock(&waking.next_at) }));
    }
    // Before the pace: while the repository is refused the cloud is no choice at any pace.
    if let Some(refusal) = &ctx.cloud_refusal {
        return said(CloudRefused, Waiting, "board.queue.cloudRefused", json!({ "repo": refusal.repo, "clock": clock(&refusal.until) }));
    }
    if let Some(why) = filled(ctx.cloud_pace_hold.as_deref()) {
        return said(CloudPace, Waiting, "board.queue.cloudPace", json!({ "why": why }));
    }
    let key = if ctx.ahead == 0.0 { "board.queue.slot.first" } else { "board.queue.slot.ahead" };
    said(Slot, Queued, key, json!({ "ahead": ctx.ahead }))
}

/// In review with open steps: approving is refused, and nobody works the steps.
/// A card already asking keeps its question, except the system one about them.
fn review_reason(task: &QueueTask, open: f64) -> Option<QueueReason> {
    if open <= 0.0 {
        return out_of_queue_promise(task, "board.queue.parked.review");
    }
    let (kind, base) = if task.dispatch_state.as_deref() == Some("needs_input") {
        if task.delivered_reason.as_deref() != Some("parked_children") {
            return None;
        }
        (QueueReasonKind::ChildrenParked, "board.queue.childrenParked")
    } else {
        (QueueReasonKind::ChecklistFrozen, "board.queue.checklistFrozen")
    };
    said(kind, QueueTone::Stalled, format!("{base}.{}", if open == 1.0 { "one" } else { "many" }), json!({ "n": open }))
}

/// Backlog and In progress: the tick claims neither, so nothing here starts again by itself.
fn outside_todo(task: &QueueTask, ctx: &QueueContext, words: &dyn CardWords) -> Option<QueueReason> {
    let in_progress = task.status == "in_progress";
    let state = task.dispatch_state.as_deref();
    let is_step = filled(task.parent_task_id.as_deref()).is_some();
    // A resume held by the machine wears the chip of an agent about to start.
    if let Some(block) = ctx.dispatch_block.as_ref().filter(|_| in_progress && state == Some("queued") && !is_step) {
        return machine_block_reason(block, ctx.memory_wait);
    }
    // A step has its own sentence elsewhere (`deriveSubtaskWork`).
    if words.is_agent_working(state) || is_step {
        return None;
    }
    if !in_progress {
        return out_of_queue_promise(task, "board.queue.parked.backlog");
    }
    // The agent's own name is not somebody working it.
    if filled(task.assigned_to.as_deref()).is_some_and(|a| !["agent", "agents", "agente", "agenti", "ai", "bot"].iter().any(|w| a.eq_ignore_ascii_case(w))) { // allow-italian
        return None;
    }
    no_agent_reason(task.updated_at.as_deref(), ctx)
}

fn deferred(until: &str, now: &str, error: Option<&str>, clock: &dyn Fn(&str) -> String) -> Option<QueueReason> {
    let minutes = dates::parse(until).zip(dates::parse(now)).map(|(end, start)| round((end - start) as f64 / 60_000.0).max(1.0));
    let mut params = Map::new();
    let mut key = String::from("board.queue.deferred.");
    match minutes.filter(|min| *min <= NEAR_DEFERRAL_MIN) {
        Some(min) => {
            key.push_str("soon");
            params.insert("min".into(), json!(min));
        }
        None => {
            key.push_str("later");
            params.insert("clock".into(), json!(clock(until)));
        }
    }
    if let Some(reason) = error {
        key.push_str("Because");
        params.insert("reason".into(), json!(reason));
    }
    said(QueueReasonKind::Deferred, QueueTone::Waiting, key, Value::Object(params))
}

/// One mapping for every column a block of the whole machine can hold.
fn machine_block_reason(block: &DispatchBlock, memory: Option<MemoryWait>) -> Option<QueueReason> {
    use QueueReasonKind::*;
    use QueueTone::*;
    // The memory queue says its two numbers, never its code.
    if block.kind == "resources" && block.reason == WAITING_MEMORY_REASON {
        let numbers = memory.and_then(|m| Some((m.need_gb, m.free_gb?))).filter(|(need, free)| need.is_finite() && free.is_finite());
        return match numbers {
            Some((need, free)) => said(
                ResourceFloor,
                Waiting,
                "board.queue.memory.measured",
                json!({ "need": round_gb(need), "free": round_gb(free), "missing": round_gb((need - free).max(0.0)) }),
            ),
            None => said(ResourceFloor, Waiting, "board.queue.memory.measuring", Value::Null),
        };
    }
    if block.heat && block.kind != "paused" {
        return said(ResourcePressure, Waiting, "board.queue.heat", Value::Null);
    }
    if let Some(machine) = filled(block.machine.as_deref()).filter(|_| block.kind != "paused") {
        return said(ResourcePressure, Waiting, "board.queue.machineTurns", json!({ "machine": machine }));
    }
    let (kind, tone, key) = match block.kind.as_str() {
        "paused" => return Some(project_paused_reason()),
        "spend" => (SpendCap, Stalled, "board.queue.spendCap"),
        "pressure" => (ResourcePressure, Waiting, "board.queue.resourcePressure"),
        "plan" => (PlanWindow, Waiting, "board.queue.planWindow"),
        _ => (ResourceFloor, Stalled, "board.queue.resourceFloor"),
    };
    said(kind, tone, key, json!({ "reason": block.reason }))
}

fn round_gb(gb: f64) -> f64 {
    round(gb * 10.0) / 10.0
}

/// In progress with no agent of this machine: where it works, or for how long nothing moved.
fn no_agent_reason(updated_at: Option<&str>, ctx: &QueueContext) -> Option<QueueReason> {
    let kind = QueueReasonKind::NoAgent;
    if let Some(away) = &ctx.elsewhere {
        return said(kind, QueueTone::Waiting, format!("board.queue.noAgent.{}", away.place), json!({ "where": away.label }));
    }
    let still = filled(updated_at).and_then(dates::parse).zip(dates::parse(&ctx.now)).map(|(since, now)| now - since).filter(|ms| *ms >= 0);
    let Some(ms) = still else { return said(kind, QueueTone::Stalled, "board.queue.noAgent", Value::Null) };
    let minutes = round(ms as f64 / 60_000.0).max(1.0);
    if minutes < 60.0 {
        said(kind, QueueTone::Stalled, "board.queue.noAgent.minutes", json!({ "n": minutes }))
    } else {
        said(kind, QueueTone::Stalled, "board.queue.noAgent.hours", json!({ "n": round(minutes / 60.0) }))
    }
}
