//! What this crate needs from files that belong to other cards. Each part of the
//! crate declares its own traits in its own section; the host implements them.

// ---- shell and guards ------------------------------------------------------

/// `liveCheckoutRefusal` of `server/lib/live-checkout-branch-guard.ts`.
pub trait LiveCheckout: std::fmt::Debug + Send + Sync {
    /// Why a `bash` in `cwd` would move the HEAD of `production_root`, if it would.
    fn refusal(&self, command: &str, cwd: &str, production_root: &str) -> Option<String>;
}

/// What `host-guards.ts` reads from the server.
pub trait HostFacts {
    /// `PRODUCTION_CHECKOUT_ROOT`.
    fn production_root(&self) -> Option<String>;
    /// `worktreeRootDir()`.
    fn worktree_root(&self) -> String;
    /// The `agentDeletableFolders` setting as stored.
    fn deletable_folders_setting(&self) -> Option<String>;
    /// `resolveAppDataDir()`.
    fn app_data_dir(&self) -> String;
}

/// `isProtectedRoot` of `server/lib/protected-app-data.ts`.
pub trait ProtectedRoots {
    fn is_protected_root(&self, root: &str, workspace: &str, home: &str) -> bool;
}

/// What `production-isolation.ts` takes from the worktree, chat and process code.
#[async_trait::async_trait]
pub trait ChatCheckouts: Send + Sync {
    /// `ensureScratchDir(kind, root)`.
    fn ensure_scratch_dir(&self, kind: &str, root: Option<&str>) -> String;
    /// `scratchId(key)`.
    fn scratch_id(&self, key: &str) -> String;
    /// `git -C cwd args`, bounded at 120 s: exit code and stderr.
    async fn git(&self, cwd: &str, args: &[&str]) -> (i32, String);
    /// `isNativeChatLive`.
    fn is_live(&self, name: &str) -> bool;
    /// `lastNativeChatClaim`, 0 when never.
    fn last_claim(&self, name: &str) -> i64;
    /// `claimNativeChat`.
    fn claim(&self, id: &str);
    /// `withNativeChatLock`: held until the guard is dropped.
    async fn lock(&self, id: &str) -> Box<dyn Send>;
    /// `reasonToKeep` with `defaultRunGit`; `refreshed` memoizes the fetch per repository.
    async fn reason_to_keep(&self, from: &str, since: i64, repo: &str, refreshed: &mut std::collections::HashMap<String, bool>) -> Option<String>;
    /// `worktreeRepoOf`.
    fn worktree_repo_of(&self, dir: &str) -> Option<String>;
}



// ---- tools -----------------------------------------------------------------

/// `killProcessTree` of `server/lib/process-tree.ts`.
pub trait ProcessTree: Send + Sync {
    /// Stops the command and everything it started, without blocking.
    fn kill_tree(&self, pid: u32);
}

/// The Topics tools (`server/mcp/topics-mcp-server.ts`).
#[async_trait::async_trait]
pub trait TopicsHandlers: Send + Sync {
    /// `toolsForProfile`, with `inputSchema` already as `input_schema`.
    fn tools_for_profile(&self, profile: Option<&str>, cwd: Option<&str>) -> Vec<crate::api::ToolSpec>;
    /// The keys of `TOOL_HANDLERS`.
    fn tool_names(&self) -> Vec<String>;
    /// `isToolAllowedForProfile`.
    fn is_allowed_for_profile(&self, profile: Option<&str>, name: &str) -> bool;
    /// `TOOL_HANDLERS[name](args, input)`; `Err` is the message of what it threw.
    async fn call(
        &self,
        name: &str,
        args: crate::tools::topics::TopicsArgs,
        input: &serde_json::Map<String, serde_json::Value>,
    ) -> Result<String, String>;
}

/// A place in the machine-wide line of heavy commands, freed on drop.
pub trait HeavyLease: Send {
    /// The line the command's result carries about the wait in the queue.
    fn note(&self) -> Option<&str> {
        None
    }
}

#[async_trait::async_trait]
pub trait HeavySlots: Send + Sync {
    /// `isHeavyCommand` and `acquireHeavySlotForCommand`: `None` when the command
    /// just runs (light, queue off, broker unreachable, abort).
    async fn acquire(&self, command: &str, signal: Option<crate::api::AbortSignal>) -> Option<Box<dyn HeavyLease>>;
}

/// `NativeCommandEntry` of `lib/native-command-registry.ts`.
pub struct NativeCommand {
    pub session_key: String,
    pub pid: u32,
    pub command: String,
    pub started_at: i64,
    pub on_freeze: Box<dyn Fn() + Send + Sync>,
    pub on_thaw: Box<dyn Fn(u64, topics_server_shared::server::freeze_cause::FreezeCause) + Send + Sync>,
}

pub trait CommandRegistry: Send + Sync {
    /// `registerNativeCommand`; the answer deregisters.
    fn register(&self, command: NativeCommand) -> Box<dyn FnOnce() + Send>;
    /// `pid:start` of what this chat and its sub-agents left running (`lib/chat-processes.ts`).
    fn owned_processes(&self, _session_key: &str) -> Vec<String> {
        Vec::new()
    }
    fn record_processes(&self, _session_key: &str, _list: &[crate::chat_procs::ChatProcess]) {}
}

/// The hold in force (`lib/provider-hold.ts`).
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderHold {
    pub until_ms: i64,
    pub window: String,
    pub reason: String,
    pub since_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
}

/// The server's in-memory provider state (`lib/provider-hold.ts`).
pub trait ProviderMemo: Send + Sync {
    fn provider_hold(&self, now_ms: i64) -> Option<ProviderHold>;
    fn set_provider_hold(&self, until_ms: i64, window: &str, reason: &str, now_ms: i64);
    fn clear_provider_hold(&self);
    /// `planUsage()?.observedAtMs`.
    fn plan_usage_observed_at(&self) -> Option<i64>;
    fn record_plan_usage(&self, usage: serde_json::Value, at_ms: i64);
    fn last_api_answer_ms(&self) -> i64;
    fn lift_api_down_hold(&self, at_ms: i64);
}

/// Where this server answers and keeps its state.
pub trait ServerAddress: Send + Sync {
    /// `topicsAppBaseUrl()`.
    fn base_url(&self) -> String;
    /// `topicsHome()`.
    fn topics_home(&self) -> String;
}



// ---- engine (loop, compaction, history) ------------------------------------

/// `ThinkingConfig` of `lib/native-parity.ts`.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ThinkingConfig {
    /// The `thinking` field of the request body, when there is one.
    pub thinking: Option<serde_json::Value>,
    /// The `output_config` field of the request body, when there is one.
    pub output_config: Option<serde_json::Value>,
    /// The floor for `max_tokens`: a legacy budget has to fit under the cap.
    pub min_max_tokens: u64,
}

/// The functions of files outside this crate that the loop, the compaction and
/// the history call. Each names the TypeScript function it stands for.
pub trait EngineHost: Send + Sync {
    /// `thinkingConfigFor` of `lib/native-parity.ts`.
    fn thinking_config(&self, model: &str, effort: Option<&str>) -> ThinkingConfig;
    /// `modelMaxOutputTokens` of `lib/native-parity.ts`.
    fn model_max_output_tokens(&self, model: &str) -> u64;
    /// `DEFAULT_MAX_TOKENS` of `lib/native-parity.ts`.
    fn default_max_tokens(&self) -> u64 {
        64_000
    }
    /// `applyPromptCache` of `providers/prompt-cache.ts`: marks `body` in place.
    fn apply_prompt_cache(&self, body: &mut serde_json::Value, one_shot: bool);
    /// `contextWindowFor` of `shared/context-window.ts`; `None` when not `known`.
    fn context_window_for(&self, model: &str) -> Option<u64>;
    /// Width and height from `imageShapeFromBuffer` (`services/image-shape.ts`).
    fn image_size(&self, head: &[u8]) -> Option<(u64, u64)>;
    /// `redactSecrets` of `lib/secret-redaction.ts`.
    fn redact_secrets(&self, text: &str) -> String;
    /// `redactDeep` of `lib/secret-redaction.ts`.
    fn redact_deep(&self, value: serde_json::Value) -> serde_json::Value;
    /// `toolCallResultText` of `shared/lean-tool-call.ts`.
    fn tool_call_result_text(&self, call: &serde_json::Value) -> Option<String>;
    /// `isCreditExhausted` of `shared/credit-exhausted.ts`.
    fn is_credit_exhausted(&self, status: u16, body: &str) -> bool;
    /// `detectUserInputRequest` of `providers/ask-user-detector.ts`.
    fn detect_user_input_request(&self, name: &str, input: &serde_json::Value) -> Option<serde_json::Value>;
    /// `extractPartialToolArgs` of `providers/partial-tool-input.ts`: what a call still being written can show.
    fn extract_partial_tool_args(&self, name: &str, buffer: &str) -> Option<serde_json::Map<String, serde_json::Value>>;
    /// `PARTIAL_ARGS_EMIT_MS` of `providers/partial-tool-input.ts`.
    fn partial_args_emit_ms(&self) -> u64 {
        50
    }
    /// `providerHold() !== null` of `lib/provider-hold.ts`.
    fn provider_held(&self) -> bool;
    /// `liftApiDownHold` of `lib/provider-hold.ts`.
    fn lift_api_down_hold(&self);
}

/// `createDelegationTracker(..).observe` of `lib/delegation-policy.ts`; the
/// caller keeps one per session.
pub trait DelegationTracker: Send {
    fn observe(&mut self, tool_names: &[String], context_tokens: u64) -> Option<String>;
}

/// `HookOutcome` of `services/lifecycle-hooks.ts`.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct HookOutcome {
    pub ok: bool,
    /// Why a `pre-tool` hook refused, when `ok` is false.
    pub reason: String,
    pub additional_context: Option<String>,
    pub updated_input: Option<serde_json::Map<String, serde_json::Value>>,
}

/// `LifecycleHookRunner` of `services/lifecycle-hooks.ts`.
#[async_trait::async_trait]
pub trait HookRunner: Send + Sync {
    /// `declares("session-start")`.
    fn declares_session_start(&self) -> bool {
        false
    }
    async fn run(&self, event: &str, payload: serde_json::Value) -> HookOutcome;
    /// `ROUTE_HOOKED_TOOLS`: tools whose hooks the route already runs.
    fn route_hooked(&self, tool: &str) -> bool {
        matches!(tool, "run_command" | "run_script")
    }
}

/// `AppContext.loadActiveThread(sessionKey, { withBlocks: true })`: the rows as
/// the store returns them.
pub trait ThreadStore: Send + Sync {
    fn load_active_thread(&self, session_key: &str) -> Result<Vec<serde_json::Value>, String>;

    /// Whether the rows of the messages a turn carries are left out already: then
    /// only the newest row is the message being sent.
    fn leaves_out_waiting(&self) -> bool {
        false
    }

    /// What the person wrote in this chat, by the sender recorded on each row.
    /// `None`: the store cannot say (no rows), and a compaction reads it off the
    /// messages it removes. Read at every turn: a store loads it lean.
    fn person_words(&self, session_key: &str) -> Option<Vec<crate::engine::PersonWord>> {
        let rows = self.load_active_thread(session_key).ok().filter(|rows| !rows.is_empty())?;
        Some(crate::engine::history_source::person_words(&rows))
    }
}



// ---- access and MCP --------------------------------------------------------

/// The plan's hold and usage memo (`server/lib/provider-hold.ts`).
pub trait ProviderHolds: Send + Sync {
    fn provider_hold(&self, now_ms: i64) -> Option<HoldView>;
    fn set_provider_hold(&self, until_ms: f64, window: &str, reason: &str, now_ms: i64);
    fn clear_provider_hold(&self);
    /// `usage` is `{ fiveHour, sevenDay }` as `parseUsage` shapes it.
    fn record_plan_usage(&self, usage: &serde_json::Value, now_ms: i64);
}

#[derive(Debug, Clone, PartialEq)]
pub struct HoldView {
    /// `five_hour`, `seven_day`, `usage_limit` or `api-down`.
    pub window: String,
    pub until_ms: f64,
    pub since_ms: f64,
}

/// `shared/claude-model-id.ts`.
pub trait ClaudeModels: Send + Sync {
    /// `parseClaudeModelId`: family and `major * 100 + minor`.
    fn parse(&self, id: &str) -> Option<(String, u32)>;
    /// `CLAUDE_NEWEST[family]`.
    fn newest_tested(&self, family: &str) -> Option<String>;
}

/// `writeFileAtomic` (`scripts/lib/state/atomic-write.ts`): temp beside the target,
/// `mode` set before the rename, temp removed on failure.
pub trait AtomicFiles: Send + Sync {
    fn write(&self, path: &std::path::Path, data: &[u8], mode: u32) -> std::io::Result<()>;
}

/// The macOS `security` command. `status: None` is a deadline or a missing binary.
#[derive(Debug, Clone, Default)]
pub struct SecurityOutput {
    pub status: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

#[async_trait::async_trait]
pub trait SecurityCli: Send + Sync {
    /// 5 s deadline (`spawnSync`).
    fn run_sync(&self, args: &[String]) -> SecurityOutput;
    /// `run_sync` with `input` on stdin: how a secret stays out of argv.
    fn run_sync_with_input(&self, args: &[String], input: &str) -> SecurityOutput;
    /// 5 s deadline without blocking the runtime (`scripts/lib/git/bounded-spawn.ts`).
    async fn run(&self, args: &[String]) -> SecurityOutput;
}

/// `resolveInheritedMcp` (`server/providers/mcp-inheritance.ts`).
pub trait McpInheritance: Send + Sync {
    fn resolve(&self) -> ResolvedMcpFleet;
}

#[derive(Debug, Clone, Default)]
pub struct ResolvedMcpFleet {
    /// `None` when nothing must be scoped. Definitions as written in the config.
    pub servers: Option<serde_json::Map<String, serde_json::Value>>,
    /// `(name, detail)`.
    pub excluded: Vec<(String, String)>,
    pub source: Option<String>,
}

/// `withoutGatewayToken()` (`scripts/lib/bridge/child-env.ts`): the environment a
/// stdio MCP server starts from.
pub trait McpChildEnv: Send + Sync {
    fn vars(&self) -> Vec<(std::ffi::OsString, std::ffi::OsString)>;
}


// ---- session (provider, detached turns) ------------------------------------

/// What the broker is asked to start (`SpawnOpts` of `ai-bridge-client.ts`).
#[derive(Debug, Clone, Default)]
pub struct SpawnRequest {
    pub cli_path: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub env: std::collections::BTreeMap<String, String>,
    pub pool: Option<HostPool>,
}

/// How turn hosts are shared.
#[derive(Debug, Clone, PartialEq)]
pub struct HostPool {
    pub key: String,
    pub max: f64,
    pub lifetime: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub enum SpawnError {
    /// `BridgeSpawnRefused`: the broker is up and will not start it.
    Refused(String),
    /// The broker itself is out of reach.
    Broker(String),
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Attached {
    pub alive: bool,
    pub missing: bool,
    pub exit_code: Option<i64>,
    /// The bytes the broker has stored, also when it could not read them back.
    pub end_offset: u64,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct BrokerSession {
    pub id: String,
    pub alive: bool,
    pub end_offset: u64,
    pub created_at: Option<i64>,
}

/// The frames of one session, as the broker hands them over. Called in the
/// order they arrive; an implementation must not call back while holding a
/// lock the caller of `write` or `kill` needs.
pub trait BrokerSink: Send + Sync {
    fn on_data(&self, chunk: &[u8], offset: u64);
    fn on_stderr(&self, chunk: &[u8]);
    fn on_exit(&self, code: Option<i64>, end_offset: Option<u64>);
}

/// The server's AI broker client (`lib/ai-bridge-client.ts`).
#[async_trait::async_trait]
pub trait Broker: Send + Sync {
    async fn ensure_connected(&self) -> Result<(), String>;
    fn register_handlers(&self, id: &str, sink: std::sync::Arc<dyn BrokerSink>);
    fn unregister(&self, id: &str);
    /// The pid; `None` when the broker acked without a process.
    async fn spawn(&self, id: &str, request: SpawnRequest) -> Result<Option<u32>, SpawnError>;
    fn write(&self, id: &str, line: &str) -> Result<(), String>;
    fn kill(&self, id: &str);
    fn detach(&self, id: &str);
    /// `attachWhole`: replays the store from `offset` into the sink, then follows.
    async fn attach_whole(&self, id: &str, offset: u64, tries: Option<u32>) -> Result<Attached, String>;
    /// `attach` in one attempt: a probe, which never recycles the socket every other turn is on.
    async fn attach_probe(&self, id: &str, offset: u64) -> Result<Attached, String> {
        self.attach_whole(id, offset, Some(1)).await
    }
    async fn has_live_session(&self, id: &str) -> Result<bool, String>;
    async fn list(&self) -> Result<Vec<BrokerSession>, String>;
    /// The pid of the process under `id`; `None` where the broker cannot say.
    async fn pid_of(&self, _id: &str) -> Option<u32> {
        None
    }
    /// The answer removes the hook.
    fn on_reconnect(&self, hook: Box<dyn Fn() + Send + Sync>) -> Box<dyn FnOnce() + Send>;
}

/// One turn's steering target (`openSteerTarget` of `lib/turn-steer.ts`).
pub trait SteerTarget: Send + Sync {
    /// What waits and what comes later goes to `forward`.
    fn forward_to(&self, forward: Box<dyn Fn(serde_json::Value) + Send + Sync>);
    fn close(&self, stopped_by_person: bool, journal_lost: bool);
}

/// The registry's part in one turn: who owns the workspace decides the MCP
/// filter and the compaction ceiling.
pub struct AgentTurnProfile {
    /// `compactAtTokensFor`; `None` on a continuation and for the coordinator.
    pub compact_at_tokens: Option<f64>,
    /// `turnToolSpecsFor(workspace, agents, settings, status, specs)`, composed at every round.
    #[allow(clippy::type_complexity)]
    pub filter: std::sync::Arc<dyn Fn(&serde_json::Value, Vec<crate::api::ToolSpec>) -> Vec<crate::api::ToolSpec> + Send + Sync>,
}

/// A sub-agent's profile (`lib/subagent-tool-policy.ts`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SubagentPolicy {
    pub allowed: Option<Vec<String>>,
    pub no_delegation: bool,
}

/// What the provider calls in files outside this crate. Each method names the
/// TypeScript function it stands for.
#[async_trait::async_trait]
pub trait SessionHost: Send + Sync {
    // lib/topics-agent-prompt.ts, lib/delegation-policy.ts, services/app-settings.ts, lib/native-parity.ts
    /// `CLAUDE_NEWEST.sonnet`, the model a turn found again is priced with when nobody knows it.
    fn newest_sonnet(&self) -> String;
    fn language_directive(&self) -> String;
    fn language_reminder(&self) -> String;
    fn delegation_policy(&self) -> String;
    /// `createDelegationTracker(undefined, from).state()`.
    fn delegation_state(&self, from: Option<&serde_json::Value>) -> serde_json::Value;
    fn resolve_claude_effort(&self, topic_effort: Option<&str>) -> Option<String>;
    fn resolve_claude_model(&self) -> Option<String>;
    /// `clampMaxTokens(resolveClaudeMaxTokens())`.
    fn turn_max_tokens(&self) -> u64;
    /// `nativeModelId` of `shared/task-coding-models.ts`.
    fn native_model_id(&self, model: &str) -> String;
    // lib/agent-workspace.ts, production-isolation.ts, host-guards.ts, permissions.ts
    /// `getTopicWorkspaceForSession`.
    fn topic_workspace(&self, session_key: &str) -> Option<String>;
    /// `sessionWorkspace(bound, sessionKey, PRODUCTION_CHECKOUT_ROOT)`.
    fn session_workspace(&self, bound: Option<&str>, session_key: &str) -> Option<String>;
    /// `ensureIsolatedWorkspace`; `Err` is the message of what it threw.
    async fn ensure_isolated_workspace(&self, bound: Option<&str>, session_key: &str) -> Result<(), String>;
    /// `hostGuards()` as the spec carries it.
    fn host_guards(&self) -> serde_json::Value;
    /// `levelFor`.
    fn level_for(&self, raw: Option<&str>) -> String;
    // services/global-orchestrator-session.ts, lib/session-token.ts
    fn is_global_orchestrator_session(&self, session_key: &str) -> Result<bool, String>;
    fn is_eligible_global_orchestrator_session(&self, session_key: &str) -> Result<bool, String>;
    fn issue_session_token_file(&self, topics_home: &str, session_key: &str) -> Result<(), String>;
    // agents/*, lib/agent-*-settings.ts, lib/subagent-tool-policy.ts
    fn agent_turn(&self, workspace: Option<&str>, fleet_allowed: bool, global_orchestrator: bool, continuation: bool) -> AgentTurnProfile;
    fn subagent_policy(&self, session_key: &str) -> Option<SubagentPolicy>;
    /// A chat made with a list of tools of its own (CHAT-FORK-06). Not a
    /// sub-agent, which has a policy too.
    fn is_limited_chat(&self, _session_key: &str) -> bool {
        false
    }
    /// The model chosen for the chat.
    fn topic_model(&self, _session_key: &str) -> Option<String> {
        None
    }
    fn tool_allowed_by_policy(&self, policy: &SubagentPolicy, name: &str) -> bool;
    // provider-hold, registries, pricing, turn-steer, stray answers, boot
    /// `providerHold()` as JSON, `null` when none.
    fn provider_hold(&self) -> serde_json::Value;
    fn open_steer_target(&self, session_key: &str) -> std::sync::Arc<dyn SteerTarget>;
    fn steer_taken(&self, session_key: &str, items: &serde_json::Value);
    fn steer_left_by_host(&self, session_key: &str, items: &serde_json::Value, stopped_by_person: bool);
    fn record_turn_usage(&self, session_key: &str, usage: crate::tools::deps::RoundUsage, model: &str);
    /// `recordTurnEnd(sessionKey, info)`.
    fn record_turn_end(&self, session_key: &str, info: serde_json::Value);
    /// `recordUnlessDeposited`: an end already recorded for this turn stays.
    fn record_turn_end_unless_deposited(&self, session_key: &str, info: serde_json::Value) {
        self.record_turn_end(session_key, info);
    }
    /// The level the policy in force maps to for this chat (`legacyAutonomyForPolicy`);
    /// `None` on a database without policies, where the stored level decides.
    fn policy_autonomy(&self, _session_key: &str) -> Option<String> {
        None
    }
    /// `apiCallCostUsd`.
    fn api_call_cost_usd(&self, model: &str, usage: crate::tools::deps::RoundUsage) -> Option<f64>;
    fn final_text_of_history(&self, history: Option<&[serde_json::Value]>) -> Option<String>;
    fn deliver_stray_answer(&self, session_key: &str, text: &str, started_at: Option<i64>);
    /// `deadStoreIsOpenRowsTurn`.
    fn dead_store_is_open_rows_turn(&self, end_offset: u64, created_at: Option<i64>, row_since: Option<i64>) -> bool;
    /// `detectUserInputRequest` of `providers/ask-user-detector.ts`.
    fn detect_user_input_request(&self, name: &str, input: &serde_json::Value) -> Option<serde_json::Value>;
    /// `aiBridgeEnabled()`.
    fn ai_bridge_enabled(&self) -> bool;
    /// `quietSkip("MCP fleet warm-up")`.
    fn quiet_skip(&self, what: &str) -> bool;
    /// `readClaudeSubscription()` as JSON.
    fn claude_subscription(&self) -> serde_json::Value;
    /// `refreshClaudeSubscription()`.
    async fn refresh_claude_subscription(&self) {}
}



// ---- sub-agents ------------------------------------------------------------

use std::collections::HashSet;
use std::future::Future;
use std::pin::Pin;

use serde_json::Value;
use topics_server_agents_around::agents::subagent_births::ChildRoom;

use crate::subagent::types::{ChildRef, ExitInfo, NewSubagent, Outcome, StoredMessage, SubAgentResult, SubagentRow, Topic, UsageRow};

pub type PortFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

/// A refusal of the host's database or chat layer. `busy` is SQLite's "locked
/// by another connection": transient, so whoever can tries again.
#[derive(Debug, Clone, PartialEq)]
pub struct HostError {
    pub busy: bool,
    pub message: String,
}

impl std::fmt::Display for HostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// `lib/subagent-store.ts`, the one writer of `subagents` and of the two turn
/// tables. Like it, no method fails: a read that cannot answer says nothing is
/// there. `set_state`, `add_pending_result` and `clear_pending_result` announce
/// the change to the parent chat, as the TypeScript ones do.
pub trait SubagentStore: Send + Sync {
    fn get(&self, id: &str) -> Option<SubagentRow>;
    fn by_session_key(&self, session_key: &str) -> Option<SubagentRow>;
    /// Running children, oldest first: of one parent, or all.
    fn running(&self, parent_session_key: Option<&str>) -> Vec<SubagentRow>;
    /// Native children that are not `running` and have a chat.
    fn ended_native(&self) -> Vec<SubagentRow>;
    /// Topic ids with a chat tab open in a saved layout; `None` when unreadable.
    fn open_chat_tabs(&self) -> Option<HashSet<String>>;
    fn insert(&self, row: &NewSubagent);
    fn move_to_engine(&self, id: &str, session_key: &str, tools: Option<&[String]>, model: Option<&str>);
    fn runtime_reason(&self, id: &str) -> Option<String>;
    fn is_engaged(&self, id: &str) -> bool;
    fn is_adopted(&self, id: &str) -> bool;
    fn depth(&self, session_key: &str) -> u32;
    fn set_state(&self, id: &str, state: &str);
    fn mark_turn_reported(&self, id: &str, turn: i64);
    /// `false`: this turn was reported already.
    fn claim_turn_report(&self, id: &str, turn_id: &str, status: &str) -> bool;
    fn record_turn_started(&self, id: &str, turn_id: &str);
    fn last_unreported_turn(&self, id: &str) -> Option<String>;
    fn turn_was_reported(&self, id: &str, turn_id: &str) -> bool;
    fn last_reported_status(&self, id: &str) -> Option<String>;
    /// `subagent_started_turns.started_at`: `None` when it cannot be read,
    /// `Some(None)` when there is no row.
    fn turn_started_at(&self, id: &str, turn_id: &str) -> Option<Option<String>>;
    fn add_pending_result(&self, id: &str, result: &SubAgentResult);
    fn mark_pending_row_written(&self, id: &str, turn: i64, status: &str);
    fn clear_pending_result(&self, id: &str, turn: i64, status: &str);
    fn parent_has_pending_results(&self, parent_session_key: &str) -> bool;
    fn all_pending_results(&self) -> Vec<(SubagentRow, Vec<SubAgentResult>)>;
    /// `subagents.queued_prompt`: kept until the chat opens the turn it asks for.
    fn set_queued_prompt(&self, id: &str, prompt: Option<&str>);
    fn queued_prompt(&self, id: &str) -> Option<String>;
}

/// What the chat route answered to a child's turn.
pub struct RouteResponse {
    pub status: u16,
    /// The `error` string of a JSON refusal.
    pub error: Option<String>,
    /// Resolves when the stream of the turn is over; `Err` when reading it failed.
    pub stream: Option<PortFuture<Result<(), String>>>,
}

/// The server, as `NativeSubagentDeps` lends it, plus the few functions of
/// other files a native child needs.
pub trait NativeHost: Send + Sync {
    /// `POST /api/chat` with one user message; `Ok(None)`: no route answered.
    /// `sender`: who wrote it, declared by the server on the request.
    fn send_turn(&self, session_key: &str, text: &str, client_message_id: &str, sender: Option<&serde_json::Value>) -> PortFuture<Result<Option<RouteResponse>, String>>;
    /// [`Self::send_turn`] for a task sent again after a restart: a turn already
    /// open on the chat is waited out, whether the task had to queue or not.
    fn send_queued_turn(&self, session_key: &str, text: &str, client_message_id: &str) -> PortFuture<Result<Option<RouteResponse>, String>> {
        self.send_turn(session_key, text, client_message_id, None)
    }
    /// `POST /api/chat/abort` signed as the person's Stop (`internalAbortRequest`).
    fn abort_turn(&self, session_key: &str) -> PortFuture<Result<(), String>>;
    fn is_busy(&self, session_key: &str) -> bool;
    fn topic_by_session_key(&self, session_key: &str) -> Result<Option<Topic>, HostError>;
    /// Persist a chat and tell the windows.
    fn save_topic(&self, topic: &Topic, created: bool) -> Result<(), HostError>;
    /// What a child born from `parent` in `child_project` is pinned to (`childPolicyPin`) and
    /// the level that goes with it; `None` on a database without policies.
    fn child_policy(&self, _parent: &Topic, _child_project: Option<&str>) -> Option<(Option<&'static str>, &'static str)> {
        None
    }
    fn load_messages(&self, session_key: &str) -> Vec<StoredMessage>;
    /// The engine can take a turn now.
    fn engine_ready(&self) -> bool;
    /// `None`: the host has no archive door, the flag is saved instead.
    fn archive(&self, _topic: &Topic) -> Option<Result<(), HostError>> {
        None
    }
    fn reopen(&self, _topic: &Topic) -> Option<Result<(), HostError>> {
        None
    }
    /// Brings back the checkout of an archived chat, if it was taken away. It
    /// can take minutes (the project's line of worktrees), so it is called
    /// BEFORE the sub-agents' turn is taken; [`Self::reopen`] then finds it there.
    fn restore_folder(&self, _topic: &Topic) -> Result<(), HostError> {
        Ok(())
    }
    fn background_work(&self, _session_key: &str) -> bool {
        false
    }
    /// The chat asked to be woken for an event (a pull request, a file, a
    /// process) that has not come yet, or whose wake is on its way.
    fn open_waits(&self, _session_key: &str) -> bool {
        false
    }
    fn stop_background_work(&self, _session_key: &str) {}
    fn stop_orphan_servers(&self, _session_key: &str) {}
    fn cut_turn_resumable(&self, _session_key: &str) -> PortFuture<bool> {
        Box::pin(std::future::ready(false))
    }
    fn log(&self, _message: &str) {}
    /// Close the PTY of a CLI child (the terminal router's door).
    fn stop_cli_child(&self, _id: &str) {}
    /// `subagent-migration.ts#migratedChildPromptFor`.
    fn migrated_prompt(&self, row: &SubagentRow, input: &str) -> PortFuture<Result<String, String>>;
    /// `agent-profiles.ts#profileInstructions` of the profile at `path`.
    fn profile_instructions(&self, path: &str) -> Option<String>;
    /// `subagent-tool-policy.ts#engineToolsOfProfile`.
    fn engine_tools(&self, tools: Option<&[String]>) -> Option<Vec<String>>;
}

/// The terminal router and the other services `subagent-runtime.ts` leans on.
pub trait RuntimeHost: Send + Sync {
    fn live_children(&self) -> Vec<ChildRef>;
    /// The child's real transcript id, once it can be found.
    fn adopt_transcript_id(&self, _child: &mut ChildRef) {}
    fn read_lines(&self, child: &ChildRef) -> PortFuture<Option<Vec<String>>>;
    fn branch_of(&self, cwd: &str) -> Option<String>;
    /// Close the child's PTY through the idle park's gates; `before_kill` runs
    /// once the gates said yes.
    fn park(&self, child: &ChildRef, idle_ms: i64, before_kill: &dyn Fn()) -> bool;
    fn broadcast(&self);
    /// A handler for results of chat parents is wired.
    fn has_result_handler(&self) -> bool;
    fn deliver_result(&self, info: ExitInfo) -> Result<(), String>;
    /// `subagent-wait-events.ts`: the parent's sub-agents changed.
    fn wait_changed(&self, _parent_session_key: &str) {}
    /// The machine's room for one more child; `None`: it cannot be measured. It
    /// waits for the dispatcher: never call it while holding the turn.
    fn machine_room(&self) -> Option<ChildRoom>;
    /// `admitLocalChild` on the room just read: why not, or `None` after taking
    /// the reservation.
    fn admit_local_child(&self, parent_session_key: &str, live_here: usize, room: Option<&ChildRoom>) -> Option<String>;
    /// The default model of a provider (the first registered when `None`).
    fn default_model(&self, _provider: Option<&str>) -> Option<String> {
        None
    }
    /// `subagent-stale-sweep.ts`: results owed long enough to be sent again,
    /// with their parent chats.
    fn stale_results(&self) -> Vec<(SubAgentResult, String)> {
        Vec::new()
    }
    fn reset_stale_sweep(&self) {}
    /// `terminal_sessions` rows of dormant sub-agents: id and `created_at`.
    fn dormant_child_rows(&self) -> Vec<(String, Option<String>)> {
        Vec::new()
    }
    fn delete_terminal_row(&self, _id: &str) {}
}

/// One line of a CLI transcript as `parseJsonlLine` classifies it.
#[derive(Debug, Clone, Default)]
pub struct TranscriptEvent {
    /// `assistant`, `tool_use`, ...
    pub kind: String,
    pub raw: Value,
    pub name: Option<String>,
    pub input: Option<Value>,
}

/// The transcript of a child folded as far as it was read (`TranscriptTally`
/// over a `FileTail`).
pub trait ChildTally: Send {
    /// Bytes read so far.
    fn offset(&self) -> u64;
    /// Fold what was appended since the last read.
    fn read_appended(&mut self);
    fn prompts(&self) -> i64;
    fn model(&self) -> Option<String>;
    fn awaits_background(&self) -> bool;
    fn forget_turns(&mut self, up_to: i64);
    /// `pendingTallyTurns`.
    fn pending_turns(&self, turns_reported: i64, seeded_at: Option<f64>, now: i64, undelivered_reported: bool) -> Vec<(i64, Outcome)>;
    fn turn_duration_ms(&self, turn: i64) -> Option<i64>;
}

/// The arguments of `endingChildTurn`.
#[derive(Debug, Clone, Copy)]
pub struct Ending<'a> {
    pub turns_reported: i64,
    pub undelivered_reported: bool,
    /// `exited`, `stopped`, `closed`, `swept`, `lost` or `reloaded`.
    pub ending: &'a str,
    pub exit_code: Option<i64>,
}

/// `subagent-result.ts`, `claude-transcript-path.ts` and the line parsing of
/// `claude-session-state.ts`.
pub trait ChildTranscripts: Send + Sync {
    fn path(&self, cwd: &str, claude_session_id: &str) -> String;
    fn open(&self, path: &str) -> Box<dyn ChildTally>;
    fn ending_turn(&self, lines: Option<&[String]>, ending: Ending<'_>) -> Option<(i64, Outcome)>;
    fn child_model(&self, lines: &[String]) -> Option<String>;
    fn turn_duration_ms(&self, lines: &[String], turn: i64) -> Option<i64>;
    fn parse_line(&self, line: &str) -> Option<TranscriptEvent>;
    /// The last `max_bytes` of a file (`readFileEnd`).
    fn read_end(&self, path: &str, max_bytes: u64) -> Option<String>;
}

/// What the spend accounting needs of the usage card.
pub trait SpendHost: Send + Sync {
    /// Insert into `usage_records`.
    fn file_usage_row(&self, row: &UsageRow) -> Result<(), HostError>;
    /// The shared project quota reading: `(points7d, weighted7d)` per project,
    /// `None` while there is none.
    fn quota_reading(&self) -> Option<Vec<(Option<f64>, f64)>>;
    /// Points of the week per dollar of list price in that reading
    /// (`lastPointsPerUsd`), `None` while there is none or the week did not rise.
    fn points_per_usd(&self) -> Option<f64>;
}


