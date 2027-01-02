//! The provider contract (`server/providers/types.ts`): what a turn is asked
//! with, the events it streams back, and the [`Provider`] trait every engine
//! implements. The internal agent, Claude Code and the external agents build
//! on these types.
//!
//! JSON forms are the ones Bun writes: same keys, same order.

use std::collections::BTreeMap;
use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

// ---- messages and options ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChatRole {
    System,
    User,
    Assistant,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: ChatRole,
    pub content: String,
}

/// Tool arguments: always a JSON object.
pub type ToolArgs = Map<String, Value>;

/// Who asked to cancel a turn. There is no default on purpose.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AbortReason {
    User,
    Watchdog,
    ServerShutdown,
    Stall,
    Superseded,
    WallClock,
}

impl From<AbortReason> for StopCause {
    fn from(reason: AbortReason) -> Self {
        match reason {
            AbortReason::User => StopCause::User,
            AbortReason::Watchdog => StopCause::Watchdog,
            AbortReason::ServerShutdown => StopCause::ServerShutdown,
            AbortReason::Stall => StopCause::Stall,
            AbortReason::Superseded => StopCause::Superseded,
            AbortReason::WallClock => StopCause::WallClock,
        }
    }
}

/// What a single turn may carry besides the message.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SendOptions {
    /// Overrides the configured model for this request only.
    pub model: Option<String>,
    /// Prior turns, for providers with [`Capability::History`].
    pub history: Option<Vec<ChatMessage>>,
    /// The message with every context block in front, for a fresh CLI session.
    pub reset_fallback_content: Option<String>,
    /// The `<context>` of a message sent bare because it starts with a command.
    pub slash_context: Option<String>,
    /// The same, whole, for a fresh CLI session.
    pub reset_fallback_slash_context: Option<String>,
    /// Documents every chat of the project shares: they go in the system prompt.
    pub stable_context: Option<String>,
    /// How many of the thread's last user rows the message is made of; one when absent.
    pub message_rows: Option<usize>,
    /// Asked for, not granted: the provider serves it when its CLI can.
    pub fast_mode: bool,
    /// Anthropic-format tools, for passthrough providers only.
    pub tools: Option<Vec<Value>>,
    pub row_id: Option<String>,
    pub turn_id: Option<String>,
    /// The message carries no request of its own: it continues earlier work.
    pub continuation: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SendOutcome {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    /// Stopped while queued, nothing written.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub not_sent: Option<bool>,
}

// ---- how a turn ended (`stop-reason.ts`) ----

/// The five ACP stop reasons plus `error`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnEnd {
    EndTurn,
    MaxTokens,
    MaxTurnRequests,
    Refusal,
    Cancelled,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StopCause {
    User,
    Watchdog,
    WallClock,
    ServerShutdown,
    Stall,
    ToolBudget,
    SessionReset,
    ProcessDied,
    TurnInFlight,
    Superseded,
    ProviderError,
    RateLimit,
    Refusal,
    ApiUnavailable,
    BrokerDied,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnEndInfo {
    pub end: TurnEnd,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cause: Option<StopCause>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
}

// ---- events ----

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProviderUsage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_creation: Option<f64>,
    /// The share of `cache_creation` written with a one hour TTL.
    #[serde(rename = "cacheCreation1h", skip_serializing_if = "Option::is_none")]
    pub cache_creation_1h: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_read: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<f64>,
}

/// The trailing payload of `done` and `aborted`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DoneMessage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<ProviderUsage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_end: Option<TurnEndInfo>,
    /// Keys a provider adds of its own.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// The usage of one model call (or of one tool's share of it).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CallUsage {
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub cache_read: f64,
    pub cache_creation: f64,
    #[serde(rename = "cacheCreation1h")]
    pub cache_creation_1h: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fast_mode: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryInfo {
    pub attempt: u32,
    pub max_attempts: u32,
    pub delay_ms: f64,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SubAgentAction {
    pub index: u32,
    #[serde(rename = "toolName")]
    pub tool_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SubAgentSnapshot {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sub_agent_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub actions: Vec<SubAgentAction>,
    pub finished: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
}

/// The form a paused tool asks for.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum UserInputSchema {
    Questions {
        questions: Vec<Value>,
    },
    Elicitation {
        #[serde(rename = "requestedSchema", default)]
        requested_schema: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    Raw {
        #[serde(rename = "rawInput", default)]
        raw_input: Value,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CompactionTrigger {
    Auto,
    Manual,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactionMarker {
    pub trigger: CompactionTrigger,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_tokens: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub post_tokens: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CommandOutcome {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CommandAnswer {
    pub command: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<CommandOutcome>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanStatus {
    Pending,
    InProgress,
    Completed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PlanStep {
    pub content: String,
    pub status: PlanStatus,
}

/// One callback of `StreamHandler`, as a value. The variant's JSON name is the
/// callback's name without `on`.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum StreamEvent {
    /// The new piece and the text of the turn so far.
    TextDelta { text: String, full_text: String },
    ThinkingDelta { text: String },
    ThinkingStart,
    ThinkingEnd,
    ToolStart {
        tool_call_id: String,
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        args: Option<ToolArgs>,
    },
    /// The tool is running now, not only announced.
    ToolExecStart { tool_call_id: String },
    ToolUpdate { tool_call_id: String, partial_result: String },
    ToolArgsUpdate {
        tool_call_id: String,
        args: ToolArgs,
        /// The input is still streaming.
        #[serde(skip_serializing_if = "Option::is_none")]
        partial: Option<bool>,
    },
    ToolActivity { tool_call_id: String },
    Retry(RetryInfo),
    Refused { reason: String },
    ToolResult {
        tool_call_id: String,
        result: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        is_error: Option<bool>,
    },
    ToolUsage { tool_call_id: String, usage: CallUsage },
    SubAgentUpdate { parent_tool_call_id: String, snapshot: SubAgentSnapshot },
    UserInputRequired { tool_call_id: String, tool_name: String, schema: UserInputSchema },
    Compaction { marker: CompactionMarker },
    CommandAnswer(CommandAnswer),
    ContextSize {
        tokens: f64,
        #[serde(skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        /// The window the provider states; it beats any table.
        #[serde(skip_serializing_if = "Option::is_none")]
        window_tokens: Option<f64>,
    },
    /// Once per model call: whoever listens adds them up.
    CallUsage { usage: CallUsage },
    /// A snapshot of the whole plan: replace, never append.
    Plan { steps: Vec<PlanStep> },
    Done {
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<DoneMessage>,
    },
    Error { error: String },
    Aborted {
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<DoneMessage>,
    },
}

/// Who listens to a turn. A closure does.
///
/// `wants_*` answers the places where Bun asks whether an optional callback
/// exists before choosing what to do.
pub trait StreamSink: Send + Sync {
    fn event(&self, event: StreamEvent);

    fn wants_command_answer(&self) -> bool {
        true
    }

    fn wants_user_input(&self) -> bool {
        true
    }
}

impl<F: Fn(StreamEvent) + Send + Sync> StreamSink for F {
    fn event(&self, event: StreamEvent) {
        self(event)
    }
}

/// A handler is compared by identity (`Arc::ptr_eq`) when it is unregistered.
pub type Handler = Arc<dyn StreamSink>;

// ---- one-shot completion ----

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CompletionOptions {
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub timeout_ms: Option<u64>,
    pub isolated: Option<bool>,
    /// The result is a chat reply the user reads.
    pub user_facing: Option<bool>,
    /// What the call is for (`card-title`, `chat-name`, ...), for the ledger.
    pub purpose: Option<String>,
    pub session_key: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CompletionUsage {
    pub prompt_tokens: f64,
    pub completion_tokens: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_read_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_creation_tokens: Option<f64>,
    #[serde(rename = "cacheCreation1hTokens", skip_serializing_if = "Option::is_none")]
    pub cache_creation_1h_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CompletionResult {
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<CompletionUsage>,
    /// Set when the call failed: `content` is then not an answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

// ---- what a provider is ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Capability {
    Streaming,
    CodingTasks,
    Tools,
    Thinking,
    Sessions,
    Abort,
    ToolPhases,
    History,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ContextStrategy {
    HistoryAware,
    InlineSystem,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProviderStatus {
    Ready,
    Loading,
    Error,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Requirement {
    pub key: String,
    pub label: String,
    pub present: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    pub name: String,
    pub status: ProviderStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_default: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models_count: Option<u32>,
    pub requirements: Vec<Requirement>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

/// The answer of `reattach`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReattachState {
    Completed,
    Live,
    AwaitingInput,
    Dead,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BrokerTurnState {
    Open,
    Idle,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ConfigRefresh {
    Applied,
    DeferredTurn,
    DeferredBackground,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderError(pub String);

impl std::fmt::Display for ProviderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ProviderError {}

/// What `streamHTTP` answers: the response to hand on to the client.
pub struct HttpStream {
    pub status: u16,
    pub headers: Vec<(&'static str, &'static str)>,
    pub body: futures_util::stream::BoxStream<'static, Result<Vec<u8>, ProviderError>>,
}

/// The declared windows as the snapshot writes them.
pub fn windows_value(windows: BTreeMap<String, f64>) -> Value {
    Value::Object(windows.into_iter().map(|(k, v)| (k, Value::from(v))).collect())
}

/// `AIProvider`. The methods Bun declares optional have the default of a
/// provider that does not implement them; [`Provider::reattaches`] and
/// [`Provider::resumes_tool_responses`] say whether one does, where the caller
/// decides on it.
#[async_trait]
pub trait Provider: Send + Sync {
    fn name(&self) -> &str;
    fn capabilities(&self) -> &[Capability];
    fn context_strategy(&self) -> Option<ContextStrategy> {
        None
    }
    fn connected(&self) -> bool;

    fn start(&self);
    /// Returns once the children it owns have exited.
    async fn stop(&self) {}

    /// Sends one turn and streams it to `handler`. When it returns depends on
    /// the provider, as in Bun: the OpenAI ones return once the stream has
    /// ended. A caller that must not block spawns it and reads the events.
    async fn send_chat(&self, session_key: &str, message: &str, handler: Handler, options: SendOptions) -> Result<SendOutcome, ProviderError>;

    async fn complete(&self, messages: Vec<ChatMessage>, options: CompletionOptions) -> Result<CompletionResult, ProviderError>;

    /// The answer as server-sent events, for when the chat cannot use the
    /// callbacks. `None`: the provider has no such form. Dropping the body
    /// cancels the request.
    async fn stream_http(&self, _messages: Vec<ChatMessage>) -> Option<Result<HttpStream, ProviderError>> {
        None
    }

    fn register_stream_handler(&self, _session_key: &str, _run_id: Option<&str>, _handler: Handler) {}
    /// Unregisters only if `handler` is still the owner, when given.
    fn unregister_stream_handler(&self, _session_key: &str, _handler: Option<&Handler>) {}

    async fn abort(&self, _session_key: &str, _run_id: Option<&str>, _reason: AbortReason) -> Result<(), ProviderError> {
        Ok(())
    }

    /// Does the turn run in a child that survives a server restart?
    fn reattaches(&self) -> bool {
        false
    }
    async fn reattach(&self, _session_key: &str, _handler: Handler, _row_id: Option<&str>) -> Result<ReattachState, ProviderError> {
        Ok(ReattachState::Dead)
    }

    /// Can a turn the engine opened by itself be taken over (`adoptWokenTurn`)?
    fn adopts_woken_turns(&self) -> bool {
        false
    }
    /// Takes that turn over, with the events held since it started. `false`:
    /// somebody else took it, or its process is gone.
    fn adopt_woken_turn(&self, _session_key: &str, _handler: Handler, _row_id: Option<&str>) -> bool {
        false
    }

    /// `None`: the provider cannot tell.
    fn is_turn_process_alive(&self, _session_key: &str) -> Option<bool> {
        None
    }
    /// `resyncStream`: hears a live turn again from the last byte read. `true`
    /// once re-attached; a provider without the call has nothing to re-attach.
    async fn resync_stream(&self, _session_key: &str) -> bool {
        false
    }

    /// Work a closed turn left running in the session's process.
    fn has_background_work(&self, _session_key: &str) -> bool {
        false
    }

    fn refresh_session_config(&self, _session_key: &str, _owed: &[String]) -> Option<ConfigRefresh> {
        None
    }

    fn resumes_tool_responses(&self) -> bool {
        false
    }
    async fn resume_with_tool_response(&self, _session_key: &str, _tool_call_id: &str, _response: Value) -> Result<(), ProviderError> {
        Err(ProviderError("tool responses are not supported".into()))
    }
    fn clear_pending_input(&self, _session_key: &str, _tool_call_id: &str) -> bool {
        false
    }
    fn pending_input_since(&self, _session_key: &str) -> Option<i64> {
        None
    }
    /// `None`: the provider has no authoritative source.
    async fn broker_turn_state(&self, _session_key: &str, _park: bool) -> Option<BrokerTurnState> {
        None
    }

    async fn reset_session(&self, _session_key: &str) -> Result<(), ProviderError> {
        Ok(())
    }
    fn context_epoch(&self, _session_key: &str) -> Option<u64> {
        None
    }

    async fn diagnose(&self) -> Option<Diagnostic> {
        None
    }
    async fn list_models(&self) -> Option<Result<Vec<String>, ProviderError>> {
        None
    }
    fn effort_tier(&self) -> Option<String> {
        None
    }
    fn default_model(&self) -> Option<String> {
        None
    }
    fn completion_model(&self, _options: &CompletionOptions) -> Option<String> {
        None
    }
    /// Model id to context window, only what the provider declares.
    fn model_context_windows(&self) -> BTreeMap<String, f64> {
        BTreeMap::new()
    }

    // ---- what the registry and the snapshot ask (`index.ts`, `snapshot-manager.ts`) ----

    /// `None`: the provider has no such probe.
    fn owns_session(&self, _session_key: &str) -> Option<bool> {
        None
    }
    /// A send in flight or queued, for providers that can tell.
    async fn has_pending_send(&self, _session_key: &str) -> bool {
        false
    }
    /// `diagnose` for a provider whose probe can fail.
    async fn try_diagnose(&self) -> Option<Result<Diagnostic, ProviderError>> {
        self.diagnose().await.map(Ok)
    }
    /// The label somebody typed for a configured endpoint.
    fn label(&self) -> Option<String> {
        None
    }
    fn fast_mode(&self) -> Option<Value> {
        None
    }
    fn languages(&self) -> Option<Value> {
        None
    }
    /// The declared windows as they are written in the snapshot.
    fn declared_context_windows(&self) -> Option<Value> {
        let windows = self.model_context_windows();
        (!windows.is_empty()).then(|| windows_value(windows))
    }
    fn model_info(&self, _models: &[String]) -> Option<Value> {
        None
    }
    fn subscription(&self) -> Option<Value> {
        None
    }
    async fn refresh_subscription(&self) {}
}
