//! What the `checks` modules need from files owned by other crates.

use std::path::{Path, PathBuf};

use indexmap::IndexMap;
use serde_json::Value;
use topics_server_core::rusqlite::Connection;

use crate::checks::session_attribution::AttrRow;
use crate::checks::session_consumption::*;
use topics_server_core::server_jobs::ServerJob;
use crate::checks::shared_session_defaults::SessionDefaults;

/// The Claude session tracker, as far as parking a topic needs it.
pub trait ParkableTracker {
    fn claude_session_id(&self, session_key: &str) -> Result<Option<String>, String>;
    fn note_dormant(&self, claude_session_id: &str) -> Result<(), String>;
}

/// Topic store and autonomy rule, for switching a session to free.
pub trait FreeModeHost {
    /// `permissionModeAsks(permissionModeForAutonomy(level))` (`lib/autonomy-mode.ts`).
    fn permission_mode_asks(&self, level: &str) -> bool;
    /// `permission_policy::has_policy_columns` on the server's database.
    fn has_permission_policies(&self) -> bool;
    fn topic_by_session_key(&self, session_key: &str) -> Option<Value>;
    fn save_topic(&self, topic: &Value) -> Result<(), String>;
    fn broadcast(&self, frame: Value);
}

/// App settings and shared lists behind the session defaults.
pub trait DefaultsHost {
    /// `EFFORT_TIERS` (`shared/effort.ts`).
    fn effort_tiers(&self) -> Vec<String>;
    /// `SUBAGENT_MODELS` (`shared/subagent-models.ts`).
    fn subagent_models(&self) -> Vec<String>;
    /// `resolveTaskSubagentModel()` (`services/app-settings.ts`).
    fn task_subagent_model(&self) -> Option<String>;
    /// The five `projects.session_default_*` columns: their one writer is the projects owner.
    fn write_project_defaults(&self, project_id: &str, defaults: &SessionDefaults) -> Result<(), String>;
}

/// The topic store and the clock of the switch and create cores.
pub trait SessionControlHost {
    fn topic_by_id(&self, id: &str) -> Option<Value>;
    fn count_topics(&self) -> i64;
    /// `permission_policy::child_policy_pin` on the server's database.
    fn child_policy_pin(&self, parent_policy: Option<&str>, parent_project: Option<&str>, child_project: Option<&str>) -> Option<&'static str>;
    fn live_topics(&self) -> Vec<Value>;
    fn save_topic(&self, topic: &Value) -> Result<(), String>;
    fn slugify(&self, name: &str) -> String;
    fn broadcast(&self, frame: Value);
    /// `crypto.randomUUID()`.
    fn new_id(&self) -> String;
    fn now_iso(&self) -> String;
}

/// Topic persistence of the global orchestrator registry. The connection is the
/// one of the running transaction.
pub trait OrchestratorHost {
    fn topic_by_id(&self, db: &Connection, id: &str) -> Option<Value>;
    fn save_topic(&self, db: &Connection, topic: &Value) -> Result<(), String>;
    fn create_topic(&self) -> Result<Value, String>;
    fn now_iso(&self) -> String;
}

/// `ConsumptionDeps` of `services/session-consumption.ts`.
pub trait ConsumptionDeps {
    fn now(&self) -> i64;
    fn table(&self) -> Option<ConsumptionTable>;
    fn responsible_of(&self, pid: i64) -> Option<i64>;
    fn tasks(&self) -> Vec<ConsumptionTask>;
    fn terminals(&self) -> Vec<TerminalOwner>;
    fn cli_pids(&self) -> Vec<OwnedPid>;
    fn native_commands(&self) -> Vec<OwnedPid>;
    fn script_owners(&self) -> Vec<OwnedPid>;
    fn unowned_scripts(&self) -> Vec<i64>;
    fn usage_of(&self, session_key: &str) -> Option<UsageReading>;
    fn turn_started_at(&self, session_key: &str) -> Option<i64>;
    fn topics_by_session_key(&self, keys: &[String]) -> IndexMap<String, ConsumptionTopic>;
    fn project_name(&self, board_id: Option<&str>, path: Option<&str>) -> Option<String>;
    fn remote_machine_name(&self, machine_id: Option<&str>) -> Option<String>;
    /// `topicSessionKey` (`services/agent-census.ts`).
    fn topic_session_key(&self, topic_id: &str) -> String;
    /// `projectIdForPath` (`shared/board.ts`).
    fn project_id_for_path(&self, path: &str) -> String;
    /// The running sub-agents, each with the session that spawned it.
    fn subagents(&self) -> Vec<SubagentLink> {
        Vec::new()
    }
    /// What each chat left detached (`nohup`, `setsid`), given the registered heads.
    fn detached(&self, _rows: &[AttrRow], _heads: &[OwnedPid]) -> Vec<(String, Vec<i64>)> {
        Vec::new()
    }
    /// What the server started and is running now, with whose it is (`server_core::server_jobs`).
    fn server_jobs(&self) -> Vec<ServerJob> {
        Vec::new()
    }
    /// A card that is not in progress, asked when a job of its own is running.
    fn card_by_id(&self, _task_id: &str) -> Option<ConsumptionTask> {
        None
    }
}

/// The pieces of the live wiring that other crates own.
pub trait ConsumptionSources {
    fn now(&self) -> i64;
    fn table(&self) -> Option<ConsumptionTable>;
    fn responsible_of(&self, pid: i64) -> Option<i64>;
    /// The task service's list of in-progress root cards, as JSON tasks.
    fn in_progress_tasks(&self) -> Vec<Value>;
    fn local_machine_id(&self) -> Option<String>;
    fn terminals(&self) -> Vec<TerminalOwner>;
    fn cli_pids(&self) -> Vec<OwnedPid>;
    fn native_commands(&self) -> Vec<OwnedPid>;
    fn script_owners(&self) -> Vec<OwnedPid>;
    fn unowned_scripts(&self) -> Vec<i64>;
    fn native_usage(&self, session_key: &str) -> Option<UsageReading>;
    fn transcript_usage(&self, session_key: &str) -> Option<UsageReading>;
    /// Every project as (path, name).
    fn projects(&self) -> Vec<(String, String)>;
    fn project_label(&self, board_id: &str, names: &IndexMap<String, String>) -> Option<String>;
    fn machine_name(&self, machine_id: &str) -> Option<String>;
    fn topic_session_key(&self, topic_id: &str) -> String;
    fn project_id_for_path(&self, path: &str) -> String;
    /// The running sub-agents, each with the session that spawned it.
    fn subagents(&self) -> Vec<SubagentLink> {
        Vec::new()
    }
    /// What each chat left detached (`nohup`, `setsid`), given the registered heads.
    fn detached(&self, _rows: &[AttrRow], _heads: &[OwnedPid]) -> Vec<(String, Vec<i64>)> {
        Vec::new()
    }
    /// What the server started and is running now, with whose it is (`server_core::server_jobs`).
    fn server_jobs(&self) -> Vec<ServerJob> {
        Vec::new()
    }
    /// One card as a JSON task, whatever column it is in.
    fn task_by_id(&self, _task_id: &str) -> Option<Value> {
        None
    }
}

/// Settings and the atomic writer behind the hook scripts.
pub trait HookScriptHost {
    /// `resolveClaudeWorktreeHooks()`: `off` switches the worktree pair off.
    fn claude_worktree_hooks(&self) -> String;
    /// `writeFileAtomic` (`lib/atomic-write.ts`).
    fn write_file_atomic(&self, path: &Path, content: &str, mode: u32) -> Result<(), String>;
}

/// Environment, settings and shared texts behind the agent prompt.
pub trait PromptHost {
    fn env(&self, name: &str) -> Option<String>;
    fn home_dir(&self) -> PathBuf;
    fn warn_deprecated_env(&self, old: &str, new: &str);
    fn setting_claude_effort(&self) -> Option<String>;
    fn setting_codex_effort(&self) -> Option<String>;
    fn effort_tiers(&self) -> Vec<String>;
    fn codex_efforts(&self) -> Vec<String>;
    fn muse_efforts(&self) -> Vec<String>;
    /// `BIND_LOOPBACK_NOTE` (`shared/background-work.ts`).
    fn bind_loopback_note(&self) -> String;
    fn run_script_bind_note(&self, how: &str) -> String;
    fn delegation_policy(&self) -> String;
    fn has_command_shell(&self, platform: &str) -> bool;
}

/// Texts and numbers of the board that the self-check compares against.
#[derive(Debug, Clone)]
pub struct BoardConstants {
    /// `NODE_UNREACHABLE_ERROR` (`shared/board.ts`).
    pub node_unreachable_error: String,
    /// `WAITING_MEMORY_REASON` (`shared/board.ts`).
    pub waiting_memory_reason: String,
    /// `PLAN_SPENT_NOTE` (`services/task-dispatcher-support.ts`).
    pub plan_spent_note: String,
    /// `EMPTY_RUN_PIN_MS` (`services/task-dispatcher-remote-node-empty.ts`).
    pub empty_run_pin_ms: i64,
}

#[derive(Debug, Clone, Default)]
pub struct QueueReason {
    pub kind: String,
    pub tone: String,
}

/// The board's own reading of a batch of cards (`createTasksShared`).
#[derive(Debug, Clone, Default)]
pub struct BoardBatch {
    pub reasons: IndexMap<String, QueueReason>,
    pub parent_status: IndexMap<String, String>,
}

/// How a proof command ended (`runBounded`, `lib/machine-security-env.ts`).
#[derive(Debug, Clone, Default)]
pub struct ProofRun {
    pub code: i64,
    pub timed_out: bool,
    pub missing: bool,
}

pub trait ProofRunner {
    fn run_bounded(&self, argv: &[String], timeout_ms: i64) -> ProofRun;
}

/// What the five-minute round asks the rest of the server.
pub trait CheckHost: ProofRunner {
    fn board(&self) -> BoardConstants;
    fn status_event_enters(&self, content: &str, status: &str) -> bool;
    /// `resolveOwnerNames()` (`services/app-settings.ts`).
    fn owner_names(&self) -> Vec<String>;
    /// `waitOnPerson(row, [], { ownerNames })?.reason` (`shared/waits-on-person.ts`).
    fn wait_on_person(&self, row: &Value, owner_names: &[String]) -> Option<String>;
    /// `isAgentWorking(state)` (`shared/board.ts`).
    fn agent_is_working(&self, dispatch_state: Option<&str>) -> bool;
    /// `asksOnlyApproval` (`shared/workflow.ts`).
    fn asks_only_approval(&self, text: &str) -> bool;
    /// `agentAskInThread(comments) !== null` (`shared/workflow.ts`).
    fn agent_asks_in_thread(&self, comments: &[Value]) -> bool;
    fn queue_reasons(&self, db: &Connection, rows: &[Value], now_iso: &str) -> Result<BoardBatch, String>;
    fn local_hostname(&self) -> String;
    /// `pausedBoardNotes` (`services/topics-check-silent-nodes.ts`).
    fn paused_board_notes(&self, db: &Connection, at: i64) -> Vec<String>;
    /// The dead man's switch: one bounded GET.
    fn ping(&self, url: &str) -> Result<(), String>;
}

/// The task service and the dispatcher, as the cures use them. Tasks are the
/// JSON the service answers. Every write to the board goes through here.
pub trait CureHost {
    fn now(&self) -> i64;
    fn board(&self) -> BoardConstants;
    fn status_event_enters(&self, content: &str, status: &str) -> bool;
    /// `isAgentWorking(state)` and `PARKED_STOPPED` (`shared/board.ts`).
    fn is_agent_working(&self, dispatch_state: Option<&str>) -> bool;
    fn parked_stopped(&self) -> String;
    fn get(&self, task_id: &str) -> Option<Value>;
    fn update(&self, input: Value) -> Result<Value, String>;
    fn release(&self, input: Value) -> Result<Value, String>;
    fn create(&self, input: Value) -> Result<Value, String>;
    fn add_comment(&self, input: Value) -> Result<(), String>;
    /// `UPDATE tasks SET node_run_open = 0`: the task owner's write.
    fn close_node_run(&self, task_id: &str) -> Result<(), String>;
    /// `gateAutomationCard` (`services/card-dedupe.ts`): the task it merged into, if any.
    fn gate_automation_card(&self, input: Value) -> Result<Option<Value>, String>;
    /// The dispatcher's `reassignFromForbidden` with the card's board settings.
    fn reassign(&self, task: &Value) -> bool;
    fn emit_task(&self, task: &Value);
    fn breaker_failure(&self, machine_id: &str);
    fn breaker_is_open(&self, machine_id: &str) -> bool;
    fn wake_fail_threshold(&self) -> u32;
    /// See `resource_floor_active`.
    fn resource_floor_active(&self) -> bool;
    /// `memory_silence_reason` on the dispatcher's readings of now.
    fn memory_silence(&self) -> Option<String>;
    /// `createSilentNodeCure(...).run` (`services/topics-check-silent-nodes.ts`).
    fn run_silent_node_cure(&self, sample: &crate::checks::topics_check::Sample) -> Result<Vec<crate::checks::topics_check::CureReport>, String>;
}

/// What the daily reading asks the rest of the server.
pub trait DailyHost: ProofRunner {
    fn now(&self) -> i64;
    /// The `topicsCheck` app setting, raw.
    fn topics_check_setting(&self) -> Option<String>;
    fn output_language(&self) -> Option<String>;
    /// `zonedParts(ms).hour` and `dayOf(ms)` in the user's zone.
    fn zoned_hour_day(&self, ms: i64) -> (u32, String);
    /// The connected provider's name, if one is connected.
    fn provider(&self) -> Option<String>;
    /// One isolated completion (`purpose: "topics-check"`).
    fn complete(&self, prompt: &str, model: Option<&str>, timeout_ms: i64) -> Result<String, String>;
    fn topics_home(&self) -> PathBuf;
    /// One GET of the GitHub REST API: path in, body out.
    fn github_get(&self, path: &str) -> Result<String, String>;
}
