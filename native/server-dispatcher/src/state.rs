//! The state every part shares (`task-dispatcher-core.ts`). Maps keep the
//! insertion order of a JS `Map` (delete with `shift_remove`). Never hold a
//! borrow across an await or a port call.

use std::cell::{Cell, RefCell};

use indexmap::{IndexMap, IndexSet};

use crate::engine::Timer;
use crate::types::{LiveTurn, Pending, RunSlot, TaskLedger};

pub type Map<V> = RefCell<IndexMap<String, V>>;
pub type Set = RefCell<IndexSet<String>>;

#[derive(Debug, Clone, PartialEq)]
pub struct HeldWrite {
    pub at: i64,
    pub key: String,
    pub reason: Option<String>,
}

pub struct SlotWait {
    pub timer: Timer,
    pub message: String,
    pub comment_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CommandWait {
    pub session_key: String,
    pub since: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FloorSent {
    pub key: String,
    pub reason: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MemoryHeld {
    pub project_id: String,
    pub round: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OverflowOrigin {
    pub ok: bool,
    pub github: bool,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OverflowBranch {
    pub branch: String,
    pub ok: bool,
    pub reason: String,
    pub at: i64,
}

/// The mutable counters (`shared` in the TS).
pub struct Shared {
    pub board_cursor: usize,
    pub resume_stagger: u64,
    pub last_admission_at: f64,
    pub last_admission_block: Option<String>,
    pub floor_exempt_pending: bool,
    pub budget_exempt_pending: bool,
    pub admission_hold_episodes: u64,
    pub admission_held_ms: i64,
    pub admission_hold_since: Option<i64>,
    pub admission_last_seen_at: i64,
    pub last_memory_start_gb: Option<f64>,
    pub last_pressure_axis: Option<String>,
    pub first_agent_exempt_noted: bool,
    /// `admitting` or `holding` (`BudgetGateState`).
    pub budget_gate: String,
    pub hold_announced: i64,
    pub plan_window_announced: i64,
    pub memory_seat_task_id: Option<String>,
    pub next_run_id: u64,
    pub reserved_slots: i64,
    pub draining: Option<String>,
    pub usage_ticker: Option<Timer>,
}

pub struct Core {
    pub admission_counting_since: i64,
    pub grace_ms: u64,
    pub liveness_grace_ms: i64,
    pub grace_timers: Map<Timer>,
    pub waiting_for_slot: Map<String>,
    pub held_written: Map<HeldWrite>,
    pub provider_errors: Map<u32>,
    pub in_flight: Map<RunSlot>,
    pub slot_waits: Map<SlotWait>,
    pub held_off_noted: Set,
    pub retry_waits: Map<Timer>,
    pub command_waits: Map<CommandWait>,
    pub externally_held_noted: Set,
    pub heavy_held_noted: Set,
    pub cap_held_noted: Set,
    pub spend_held_noted: Set,
    pub project_pause_held_noted: Set,
    pub remote_claim_declined_noted: Set,
    pub floor_held_noted: Map<String>,
    pub floor_block_sent: Map<FloorSent>,
    pub plan_held_noted: Set,
    pub heavy_hold_since: Map<i64>,
    pub memory_held_cards: Map<MemoryHeld>,
    pub overflow_rounds: Map<u64>,
    pub overflow_origin: Map<OverflowOrigin>,
    pub overflow_origin_pending: Set,
    pub overflow_branch: Map<OverflowBranch>,
    pub overflow_branch_pending: Set,
    pub fan_out_blocked_noted: Set,
    pub pending_resume: Map<Vec<Pending>>,
    /// The answers the card's latest turn started with, by their ids: still owed at its end, they are not sent again at once.
    pub carried_answers: Map<String>,
    pub usage_ledgers: Map<TaskLedger>,
    pub live_turns: Map<LiveTurn>,
    pub recently_ended: Map<i64>,
    /// The human-hold subscription was dropped (`shutdown`).
    pub human_hold_off: Cell<bool>,
    pub shared: RefCell<Shared>,
    pub heat_gate: RefCell<crate::heat_card_gate::HeatCardGate>,
}

/// A card whose turn just ended is not an orphan for this long.
pub const RECONCILE_GRACE_MS: i64 = 60_000;

impl Core {
    pub fn new(now: i64, grace_ms: u64, liveness_grace_ms: i64) -> Self {
        Core {
            admission_counting_since: now,
            grace_ms,
            liveness_grace_ms,
            grace_timers: Default::default(),
            waiting_for_slot: Default::default(),
            held_written: Default::default(),
            provider_errors: Default::default(),
            in_flight: Default::default(),
            slot_waits: Default::default(),
            held_off_noted: Default::default(),
            retry_waits: Default::default(),
            command_waits: Default::default(),
            externally_held_noted: Default::default(),
            heavy_held_noted: Default::default(),
            cap_held_noted: Default::default(),
            spend_held_noted: Default::default(),
            project_pause_held_noted: Default::default(),
            remote_claim_declined_noted: Default::default(),
            floor_held_noted: Default::default(),
            floor_block_sent: Default::default(),
            plan_held_noted: Default::default(),
            heavy_hold_since: Default::default(),
            memory_held_cards: Default::default(),
            overflow_rounds: Default::default(),
            overflow_origin: Default::default(),
            overflow_origin_pending: Default::default(),
            overflow_branch: Default::default(),
            overflow_branch_pending: Default::default(),
            fan_out_blocked_noted: Default::default(),
            pending_resume: Default::default(),
            carried_answers: Default::default(),
            usage_ledgers: Default::default(),
            live_turns: Default::default(),
            recently_ended: Default::default(),
            human_hold_off: Cell::new(false),
            heat_gate: Default::default(),
            shared: RefCell::new(Shared {
                board_cursor: 0,
                resume_stagger: 0,
                last_admission_at: f64::NEG_INFINITY,
                last_admission_block: None,
                floor_exempt_pending: false,
                budget_exempt_pending: false,
                admission_hold_episodes: 0,
                admission_held_ms: 0,
                admission_hold_since: None,
                admission_last_seen_at: now,
                last_memory_start_gb: None,
                last_pressure_axis: None,
                first_agent_exempt_noted: false,
                budget_gate: "admitting".into(),
                hold_announced: 0,
                plan_window_announced: 0,
                memory_seat_task_id: None,
                next_run_id: 1,
                reserved_slots: 0,
                draining: None,
                usage_ticker: None,
            }),
        }
    }
}
