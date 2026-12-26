//! Native sub-agents: their runtime, their chats and their spend.
//!
//! A host builds one [`Runtime`] and one [`NativeSubagents`] on it, declares
//! [`OWNED_TABLES`] to the database, and implements the ports.

mod clock;
mod native;
mod place;
mod runtime;
mod spend;
mod turnstile;
pub mod types;

pub use clock::{parse_iso, Clock, Sleep, TokioClock};
pub use native::{
    ChatOutput, EngineLaunch, LiveChild, NativeSpawn, NativeSubagents, Profile, RouteAnswer, Sent, Timings, ENDED_CHILD_SWEEP_MS,
    SUBAGENT_WAIT_DEADLINE_MS,
};
pub use place::{
    child_runtime_for, engine_model_of, native_child_place, native_turn_outcome, outside_cwd_preamble, placeable_under_known_project,
    read_git_common_dir, ChildRuntime, Place,
};
pub use runtime::{ForegroundLeg, ReadEvent, ReadOutput, Runtime, FOREGROUND_WAIT_MS, MAX_AGENT_DEPTH, RESUME_WINDOW_MS, RETIRE_IDLE_MS};
pub use spend::{caps, process_env, record_remote_child_spend, CapUnit, CapVerdict, Env, RemoteRunUsage, Spend, SpendCaps, OWNED_TABLES, PARENT_WINDOW_MS, USD_PER_POINT};
