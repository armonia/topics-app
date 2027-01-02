//! What `nodes` needs from other slices and areas.

use std::collections::HashSet;
use std::future::Future;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};
use topics_server_core::rusqlite;

use crate::api::processes::{BoundedResult, SpawnOptions};
use crate::nodes::child_spawn::ChildSpawnInput;
use crate::nodes::run_rules::ThreadComment;
use crate::nodes::ui_state_cleanup::RewrittenRow;

/// Processes area: `runBounded`.
pub trait Runner: Send + Sync {
    fn run(&self, argv: Vec<String>, options: SpawnOptions) -> impl Future<Output = BoundedResult> + Send;
}

/// Primary role, machine capabilities and small shared rules, for the node client.
pub trait NodeWiring: Send + Sync {
    /// `Date.now()`.
    fn now_ms(&self) -> i64;
    /// `getPrimaryRole()?.outgoingHeaders()`.
    fn outgoing_headers(&self) -> Vec<(String, String)>;
    /// `getPrimaryRole()?.pairingHeaders()`.
    fn pairing_headers(&self) -> Vec<(String, String)>;
    /// `reportStaleAnswer(url, body)`.
    fn report_stale_answer(&self, url: &str, body: &Value);
    /// `noteNodeAnswer(url, headers)`; names in lower case.
    fn note_node_answer(&self, url: &str, headers: &[(String, String)]);
    /// `CLAUDE_CODING_PROVIDERS`.
    fn coding_providers(&self) -> Vec<String>;
    /// `capabilitiesFromWire`; `Null` when the node does not say.
    fn capabilities_from_wire(&self, raw: &Value) -> Value;
    /// `requiresFromWire`.
    fn requires_from_wire(&self, raw: &Value) -> Option<Vec<String>>;
    /// `stripCtrl`.
    fn strip_ctrl(&self, raw: &Value) -> Option<String>;
}

#[derive(Debug, Clone, Default)]
pub struct MachineRow {
    pub id: String,
    pub name: String,
    pub base_url: Option<String>,
    pub hostname: Option<String>,
}

/// The machine store, for the heartbeat probe.
pub trait NodeRegistry: Send + Sync {
    fn list(&self) -> Result<Vec<MachineRow>, String>;
    /// `readNodeToken`.
    fn token_of(&self, machine_id: &str) -> Option<String>;
    fn is_cloud(&self, base_url: &str) -> bool;
    fn touch(&self, machine_id: &str) -> Result<Option<MachineRow>, String>;
    fn record_reported(&self, machine_id: &str, input: Value) -> Result<Option<MachineRow>, String>;
    fn rename_host(&self, machine_id: &str, hostname: &str) -> Result<Option<MachineRow>, String>;
    fn record_worktree_report(&self, machine_id: &str, report: Value) -> Result<(), String>;
    /// A node answered: tell whoever looks at the list.
    fn refreshed(&self, machine: &MachineRow) -> Result<(), String>;
    fn log(&self, message: &str);
}

/// Board and prompt rules owned by the tasks and chat slices.
pub trait ThreadWords {
    /// `isPersonSpeech`.
    fn is_person_speech(&self, comment: &ThreadComment) -> bool;
    /// `isMachineNote`.
    fn is_machine_note(&self, content: &str) -> bool;
    /// Status `backlog`, or dispatch state `PARKED_STOPPED`.
    fn is_parked(&self, task: &TaskState) -> bool;
    /// `[acceptanceBarLine(bar), ACCEPTANCE_BAR_RULE]` joined by a blank line.
    fn acceptance_bar_block(&self, bar: &str) -> String;
    /// `isSystemSendBack`.
    fn is_system_send_back(&self, content: &str) -> bool;
    /// `isAgentAuthor`.
    fn is_agent_author(&self, author: &str) -> bool;
    /// `parseStatusEvent`: does this status row move the card into or out of review?
    fn crosses_review(&self, content: &str) -> bool;
    /// `languageDirective`.
    fn language_directive(&self, lang: &str) -> String;
}

#[derive(Debug, Clone, Default)]
pub struct TaskState {
    pub status: String,
    pub dispatch_state: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct NodeSlot {
    pub base_url: String,
    pub token: String,
    pub run_id: String,
    pub delegated: bool,
    pub briefed_at: Option<String>,
}

/// The dispatcher, for the late-comment gate.
pub trait LateCommentHost: Send + Sync {
    type Words: ThreadWords;
    fn words(&self) -> &Self::Words;
    /// The node slot the card is in flight on.
    fn slot(&self, task_id: &str) -> Option<NodeSlot>;
    fn task(&self, task_id: &str) -> Option<TaskState>;
    fn comments(&self, task_id: &str) -> Vec<ThreadComment>;
    fn cancel_run(&self, slot: &NodeSlot) -> impl Future<Output = Result<(), String>> + Send;
    /// Forgets the last node run and the in-flight entry.
    fn forget_run(&self, task_id: &str);
    /// `releaseAndEmit({requeue: true, rollbackAttempt: true})`.
    fn release_and_requeue(&self, task_id: &str) -> Result<(), String>;
    fn add_replacing_note(&self, task_id: &str, replaces: &str, content: &str);
    fn log(&self, message: &str);
}

#[derive(Debug, Clone)]
pub struct ChildNode {
    pub machine_id: String,
    pub name: String,
}

/// The sub-agent lane, for a child sent to a node.
pub trait ChildSpawnPorts: Send + Sync {
    /// `decideRemoteSpawn(...)`; `Err` is why the child stays here.
    fn decide_remote(&self, input: &ChildSpawnInput) -> Result<(), String>;
    /// `pickNodeForChild` among the nodes not in `asked`, on the seats as they are now.
    fn pick_node(&self, asked: &[String]) -> Option<ChildNode>;
    /// `false`: the seat went to another spawn since it was picked.
    fn hold_seat(&self, machine_id: &str) -> bool;
    /// Why the parent may not start a child now (`spawnCapVerdict`); `Err` when it cannot be told.
    fn refusal(&self) -> Result<Option<String>, String>;
    fn is_plain_branch_name(&self, branch: &str) -> bool;
    fn newest_of_family(&self, family: &str, available: &[String]) -> Option<String>;
    fn long_variant_of(&self, id: &str, available: &[String]) -> String;
    fn base_url_of(&self, machine_id: &str) -> Option<String>;
    fn token_of(&self, machine_id: &str) -> Option<String>;
    fn node_models(&self, base_url: &str, token: &str) -> impl Future<Output = Option<Vec<String>>> + Send;
    /// `snapshotParentAsBundle`.
    fn snapshot_bundle(&self, repo: &str, branch: &str, margin: u32, start_from: Option<&str>) -> impl Future<Output = Option<Vec<u8>>> + Send;
    /// `startRemoteChildRun`: `Ok(Ok(run_id))`, `Ok(Err(reason))`, or `Err` when it throws.
    fn start_run(&self, node: &ChildNode, body: Map<String, Value>) -> impl Future<Output = Result<Result<String, String>, String>> + Send;
    fn warn(&self, message: &str);
}

#[derive(Debug, Clone, Copy)]
pub struct Volume {
    pub free_gb: f64,
    pub pct: Option<f64>,
}

/// Worktree and primary facts, for the disk service.
pub trait DiskHost: Send + Sync {
    /// `readVolume`.
    fn volume(&self, home: &Path) -> Option<Volume>;
    /// The floor that stops new worktrees.
    fn low_below_gb(&self) -> f64;
    /// `getPrimaryRole()?.isPrimary()`.
    fn is_primary(&self) -> Option<bool>;
    /// The throwaway folders the temp rule judges.
    fn temp_folders(&self) -> Vec<PathBuf>;
    fn now_ms(&self) -> i64;
    /// Who holds what on this machine now; `None` when it cannot be read whole.
    fn read_use(&self) -> impl Future<Output = Option<crate::nodes::disk_use::MachineUse>> + Send;
}

#[derive(Debug, Clone, Default)]
pub struct ScanWindow {
    pub since: String,
    pub sessions: Vec<String>,
}

/// A `messages` row with its JSON columns decoded (`decodeCol`).
#[derive(Debug, Clone, Default)]
pub struct OrphanRow {
    pub id: String,
    pub session_key: Option<String>,
    pub tool_calls: Option<String>,
    pub blocks: Option<String>,
    pub end_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OwedAnswer {
    pub session_key: String,
    pub tool_call_id: String,
    /// The chat slice's own shape, passed back to its relay.
    pub payload: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OwedMark {
    pub tool_call_id: String,
    pub session_key: String,
    pub row_id: String,
    pub at: i64,
}

/// `messages` and `owed_answers`, which the chat slice writes. The row queries
/// are those of `boot-orphan-tools.ts`, with `NOT_ARCHIVED_SQL`.
pub trait OrphanStore: Send + Sync {
    /// Closed rows of the last 30 days (or of the window) that carry tools.
    fn candidates(&self, window: Option<&ScanWindow>, each: &mut dyn FnMut(OrphanRow)) -> Result<(), String>;
    fn content_of(&self, id: &str) -> Result<Option<String>, String>;
    /// One transaction: the row (`None` columns are left as they are, JSON ones
    /// encoded with `encodeCol`) and the owed marks.
    fn rewrite(&self, id: &str, content: Option<&str>, tool_calls: Option<&str>, blocks: Option<&str>, owed: &[OwedMark]) -> Result<(), String>;
    fn mark_owed(&self, mark: &OwedMark) -> Result<(), String>;
    /// `owedAnswerOf`.
    fn owed_answer_of(&self, tool_call: &Value, session_key: Option<&str>, row_id: &str) -> Option<OwedAnswer>;
    /// Assistant rows with no prose, not cut by a restart, that carry tools.
    fn silent_rows(&self, window: Option<&ScanWindow>, each: &mut dyn FnMut(OrphanRow)) -> Result<(), String>;
    fn set_content(&self, id: &str, content: &str) -> Result<(), String>;
    /// `bonificaTurniMuti`.
    fn explain_mute_turns(&self, marker: &str, window: Option<&ScanWindow>) -> Result<(), String>;
}

#[derive(Debug, Clone, Default)]
pub struct BrokerSession {
    pub id: String,
    pub alive: bool,
}

#[derive(Debug, Clone, Default)]
pub struct NativeClassification {
    pub alive: Vec<String>,
    pub ended_while_down: Vec<String>,
    pub kill: Vec<String>,
}

/// The chat and project slices, for the boot sweeps.
pub trait BootPorts: Send + Sync {
    type Store: OrphanStore;
    fn orphan_store(&self) -> &Self::Store;
    /// `backfillProjectParents`, with its own log lines.
    fn backfill_project_parents(&self);
    /// `aiBridgeEnabled() || nativeDetachedEnabled()`.
    fn turns_detach(&self) -> bool;
    fn broker_sessions(&self) -> impl Future<Output = Result<Vec<BrokerSession>, String>> + Send;
    /// `classifyNativeBootSessions` over the `native:` ids.
    fn classify_native(&self, sessions: &[BrokerSession]) -> NativeClassification;
    fn forget_native(&self, id: &str);
    /// Sessions with a `partial = 1` row.
    fn mid_turn_sessions(&self) -> Vec<String>;
    /// `runBootPartialSweep`: `(cleared, kept)`.
    fn partial_sweep(&self, list_confirmed: bool, live: &HashSet<String>) -> Result<(usize, usize), String>;
    /// `turnLedger.set(sk, "boot", held)`.
    fn set_boot_hold(&self, session_key: &str, held: bool);
    fn hold_answer_relay(&self);
    /// `readState()?.startedAt` in ms.
    fn previous_start_ms(&self) -> Option<i64>;
    fn load_owed_answers(&self) -> Vec<OwedAnswer>;
    fn enqueue_owed_answer(&self, owed: OwedAnswer);
}

#[derive(Debug, Clone)]
pub struct PendingResult {
    /// `resultKey(r)`.
    pub key: String,
    pub parent_session_key: String,
    pub result: Value,
}

/// The sub-agent store.
pub trait PendingResults {
    /// `allPendingResults`, one entry per result.
    fn all_pending(&self) -> Vec<PendingResult>;
    fn deliver(&self, pending: &PendingResult);
}

/// The tasks slice, for the stay-local sweep.
pub trait PinWriter {
    /// `namesMacOnlyPaths`.
    fn names_mac_only_paths(&self, text: &str, description: &str) -> bool;
    /// Clears `stay_local` on a still-permanent pin and stamps `updated_at`.
    fn clear_pin(&self, task_id: &str, stamp: &str) -> rusqlite::Result<()>;
    /// A `system` comment of kind `service`.
    fn add_service_comment(&self, id: &str, task_id: &str, content: &str, stamp: &str) -> rusqlite::Result<()>;
    fn cleared(&self, task_id: &str);
}

/// The boards and tasks slices, for the silent-node cure.
pub trait SilentNodeWriter {
    /// Sets the board's machine only if it has none; true when it did.
    fn restore_board_machine(&self, project_id: &str, machine_id: &str) -> rusqlite::Result<bool>;
    fn clear_board_machine(&self, project_id: &str) -> rusqlite::Result<()>;
    /// `svc.update` as the `topics-check` agent, then `emit`.
    fn set_card_machine(&self, task_id: &str, machine_id: Option<&str>) -> rusqlite::Result<()>;
    /// A `system` service comment.
    fn note(&self, task_id: &str, content: &str) -> rusqlite::Result<()>;
}

/// The owner of `ui_state`. Each call is one immediate transaction that numbers
/// `server_seq` from `MAX(server_seq) + 1`.
pub trait UiStateWriter {
    /// Upsert with `payload_version = 2`.
    fn upsert(&self, rows: &[RewrittenRow]) -> rusqlite::Result<()>;
    /// Update of the value only.
    fn update(&self, rows: &[RewrittenRow]) -> rusqlite::Result<()>;
}
