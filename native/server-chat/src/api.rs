//! The public surface of the crate: the life of a turn (open, chunks arriving,
//! close, interruption, queue, resume after a restart) and what the other
//! slices call. The shared types are defined here; the rest is re-exported from
//! the module that implements it. What the crate needs back is in `ports`.

use serde_json::Value;

/// A content block of a message row, kept as the JSON it is stored as.
pub type Block = Value;

/// Who holds a session's turn open.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TurnSource {
    Route,
    Cli,
    Boot,
}

/// What a window needs to know about one session's turn (`turn:state`).
#[derive(Debug, Clone, PartialEq)]
pub struct TurnState {
    pub session_key: String,
    pub boot: String,
    pub as_of: u64,
    pub turn_id: u64,
    pub open: bool,
    pub stopped: bool,
    pub awaits_human: bool,
    pub last_stop: Option<u64>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct TurnEnd {
    pub stopped: bool,
    pub awaits_human: bool,
}

/// What the server needs to write the row of a message queued into a running turn.
#[derive(Debug, Clone, PartialEq)]
pub struct SteerItem {
    pub id: String,
    pub text: String,
    pub meta: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SteerOutcome {
    Taken,
    Returned,
    Held,
    Unknown,
}

/// May this turn start? (`services/turn-gate.ts`)
#[derive(Debug, Clone, PartialEq)]
pub struct GateAnswer {
    pub allowed: bool,
    pub reason: Option<&'static str>,
    pub message: Option<String>,
}

/// What the boot sweep does with a chat (`lib/ripresa-boot.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResumeVerdict {
    Resend,
    Capped,
    No,
    Unanswered,
}

// A turn: open, pieces arriving, close, interruption, queue.
pub use crate::turn::headless_turns::{run_headless_reattach, run_headless_turn, run_headless_woken, HeadlessOptions};
pub use crate::turn::stray_turn_answer::{write_stray_answer, StrayAnswer, StrayAnswers};
pub use crate::turn::stream_catchup_frame::{build_stream_catchup_frame, in_step, CatchupStream};
pub use crate::turn::turn_body_flush::{is_open_tool, Registration, TurnBodyFlushers, TurnWriter};
pub use crate::turn::turn_body_persist::{LiveBody, TurnBodyPersist};
pub use crate::turn::turn_deadline::{Tick, TurnDeadline};
pub use crate::turn::turn_ended::TurnEnded;
pub use crate::turn::turn_gate::{turn_gate, turn_gate_for_topic, GateScope, HeldTurns, TurnOrigin};
pub use crate::turn::turn_ledger::{TurnLedger, TurnSnapshot};
pub use crate::turn::turn_steer::{model_words, Forward, Sending, SteerSink, SteerState, SteerTarget, TurnSteer};

// Resume after a restart, sweeps, and what waits for a person.
pub use crate::resume::boot_partial_sweep::{insert_assistant_notice, insert_restart_notification, KeptPartials};
pub use crate::resume::permission_bridge::PermissionBridge;
pub use crate::resume::resume_gate::{ResumeGate, ResumeRefusal};
pub use crate::resume::resume_sweep_clock::{nudge_resume_soon, ResumeSweepClock};
pub use crate::resume::ripresa_boot::{resume_interrupted_turns, resume_verdict, Ceilings, ResumeSweeper, RowToJudge, Sweep};
pub use crate::resume::stale_stream_sweep::{foreground_tool_hold, sweep_stale_streams, SweepOutcome, SweepState};
pub use crate::resume::stale_streams::run_stale_pass;
pub use crate::resume::{declared_wait, open_questions, question_outlives_asker};

// Chats, transcripts and external sessions.
pub use crate::external::archive_topic::{archive_topic_fully, reopen_topic_fully, ArchiveResult};
pub use crate::external::chat_fork::{cli_fork_blocker, copy_thread_for_fork, fork_point_index, fork_start_for, ForkOrigin};
pub use crate::external::chat_fork_store;
pub use crate::external::chat_move::{has_move_grant, move_chat, set_move_grant, MoveActor, MoveError, Moved};
pub use crate::external::chat_tools::{insert_chat_tools, limited_chat_keys, read_chat_tools, requested_chat_tools};
pub use crate::external::chat_turn_origin::{attended_by_steer, chat_turn_origin, is_machine_body, steered_mark, ChatOrigin};
pub use crate::external::claude_transcript_path::{claude_transcript_path, find_claude_transcript, is_transcript_orphaned};
pub use crate::external::external_sessions::{CensusHost, CensusOptions, ExternalSessionsService};
pub use crate::external::shared_chat_find::{append_chat_find, ChatFindResult};
pub use crate::external::shared_chat_move::ChatDestination;
pub use crate::external::topic_changes::{compute_topic_changes, resolve_topic_change_target, revs_of_target};
pub use crate::external::transcript_keeper::{keep_live_transcripts, restore_swept_transcript};

// Self-check, session settings and consumption, agent prompt.
pub use crate::checks::session_consumption::{ConsumptionReading, SessionConsumptionService};
pub use crate::checks::topics_agent_prompt::topics_agent_system_prompt;
pub use crate::checks::topics_check;
pub use crate::checks::topics_check_cures::Cures;
pub use crate::checks::topics_check_cures;
pub use crate::checks::topics_check_daily;
pub use crate::checks::topics_check_perf;
pub use crate::checks::topics_check_daily::run_daily;
