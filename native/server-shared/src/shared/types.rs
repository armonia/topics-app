//! `shared/types.ts`: the types the server and the client both read, with the
//! wire names of the TypeScript. A `number` is an `f64` (write the value with
//! `topics_server_core::js::stringify`), an optional field is skipped when
//! absent, `field?: T | null` keeps absent and `null` apart. A struct writes its
//! keys in the order the interface declares them, unknown keys after.
//!
//! Also here: the string helpers that behave like JavaScript's, used by the other
//! modules of this group.

use indexmap::IndexMap;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};

/// A closed union of strings. The first value is the `Default`.
macro_rules! wire_enum {
    ($(#[$meta:meta])* $name:ident { $first:ident = $first_wire:literal, $($variant:ident = $wire:literal,)* }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
        pub enum $name {
            #[default]
            #[serde(rename = $first_wire)]
            $first,
            $(#[serde(rename = $wire)] $variant,)*
        }

        impl $name {
            pub const ALL: &'static [$name] = &[$name::$first, $($name::$variant,)*];

            pub fn as_str(self) -> &'static str {
                match self {
                    $name::$first => $first_wire,
                    $($name::$variant => $wire,)*
                }
            }

            pub fn parse(text: &str) -> Option<$name> {
                Self::ALL.iter().copied().find(|v| v.as_str() == text)
            }
        }
    };
}
pub(crate) use wire_enum;

/// A key that is there, `null` included (`field?: T | null`, `field?: unknown`).
pub(crate) fn present<'de, T: Deserialize<'de>, D: Deserializer<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

/// What JavaScript's `\s` and `String.prototype.trim` call white space.
pub(crate) fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

/// The same set, as a character class for a regular expression.
pub(crate) const JS_SPACE: &str = r"[\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]";

pub(crate) fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// `text.length`.
pub(crate) fn js_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `text.slice(0, end)`. A surrogate pair cut in half becomes U+FFFD.
pub(crate) fn js_head(text: &str, end: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(end).collect();
    String::from_utf16_lossy(&units)
}

wire_enum! {
    OutputLanguage {
        Auto = "auto",
        It = "it",
        En = "en",
    }
}

pub const OUTPUT_LANGUAGES: &[OutputLanguage] = OutputLanguage::ALL;
pub const DISCORD_DETAIL_LEVELS: &[DiscordDetailLevel] = DiscordDetailLevel::ALL;
pub const AGENT_RUNTIMES: &[AgentRuntime] = AgentRuntime::ALL;
pub const DEFAULT_AGENT_RUNTIME: AgentRuntime = AgentRuntime::Topics;
pub const SEND_NOW_STOP_CAUSE: &str = "send-now";
pub const GOAL_STATUSES: &[GoalStatus] = GoalStatus::ALL;
pub const GOAL_STEP_STATUSES: &[GoalStepStatus] = GoalStepStatus::ALL;
pub const GOAL_LOOP_STATES: &[GoalLoopState] = GoalLoopState::ALL;

wire_enum! {
    DiscordDetailLevel {
        Minimal = "minimal",
        Activity = "activity",
        Detailed = "detailed",
    }
}

wire_enum! {
    AgentRuntime {
        Cli = "cli",
        Jcode = "jcode",
        Topics = "topics",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct DiscordTimestamps {
    pub start: f64,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct DiscordAssets {
    pub large_image: String,
    pub large_text: String,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct DiscordActivity {
    pub details: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timestamps: Option<DiscordTimestamps>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assets: Option<DiscordAssets>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    DiscordConnectionState {
        Off = "off",
        Connecting = "connecting",
        Connected = "connected",
        NoDiscord = "no_discord",
        Error = "error",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct DiscordUser {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub global_name: Option<String>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct DiscordPresenceStatus {
    pub enabled: bool,
    pub level: DiscordDetailLevel,
    pub connection: DiscordConnectionState,
    pub user: Option<DiscordUser>,
    #[serde(rename = "lastError")]
    pub last_error: Option<String>,
    #[serde(rename = "lastPublishedAt")]
    pub last_published_at: Option<f64>,
    #[serde(rename = "applicationName")]
    pub application_name: Option<String>,
    pub activity: Option<DiscordActivity>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ProfileSessions {
    pub total: f64,
    pub open: f64,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ProfileMessages {
    pub total: f64,
    pub assistant: f64,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ProfileTokens {
    pub total: f64,
    pub chat: f64,
    pub agents: f64,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ProfileCost {
    #[serde(rename = "measuredUsd")]
    pub measured_usd: f64,
    #[serde(rename = "uncertainRows")]
    pub uncertain_rows: f64,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ProfileTasks {
    pub total: f64,
    pub done: f64,
    #[serde(rename = "inProgress")]
    pub in_progress: f64,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ProfileDay {
    pub date: String,
    pub tokens: f64,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ProfileActivity {
    #[serde(rename = "firstSeen")]
    pub first_seen: Option<String>,
    #[serde(rename = "activeDays")]
    pub active_days: f64,
    #[serde(rename = "streakDays")]
    pub streak_days: f64,
    pub last30: Vec<ProfileDay>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ProfileStats {
    pub sessions: ProfileSessions,
    pub messages: ProfileMessages,
    pub tokens: ProfileTokens,
    pub cost: ProfileCost,
    pub tasks: ProfileTasks,
    pub projects: f64,
    #[serde(rename = "agentHours")]
    pub agent_hours: f64,
    pub activity: ProfileActivity,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    ToolCallStatus {
        Pending = "pending",
        Running = "running",
        WaitingForInput = "waiting_for_input",
        AwaitingPermission = "awaiting_permission",
        Success = "success",
        Error = "error",
    }
}

/// Is the ball in the person's court on this row?
pub fn is_awaiting_human(status: Option<ToolCallStatus>) -> bool {
    matches!(status, Some(ToolCallStatus::WaitingForInput | ToolCallStatus::AwaitingPermission))
}

wire_enum! {
    PermissionDecision {
        Allow = "allow",
        AllowAlways = "allow_always",
        AllowAlwaysProject = "allow_always_project",
        Deny = "deny",
        AllowFree = "allow_free",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ToolPermissionRequest {
    #[serde(rename = "toolName")]
    pub tool_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<Map<String, Value>>,
    #[serde(rename = "requestedAt")]
    pub requested_at: f64,
    /// Why the reviewer put this request in front of the person, when it did.
    #[serde(rename = "reviewerNote", default, skip_serializing_if = "Option::is_none")]
    pub reviewer_note: Option<String>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ToolPermissionOutcome {
    pub decision: PermissionDecision,
    #[serde(rename = "decidedAt")]
    pub decided_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PresenceTab {
    pub id: String,
    pub r#type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ToolGrant {
    pub pattern: String,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "createdBySession")]
    pub created_by_session: Option<String>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    ApprovableVerdict {
        Approvable = "approvable",
        NotFound = "not_found",
        NotInReview = "not_in_review",
        OtherProject = "other_project",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ApprovableCardView {
    #[serde(rename = "taskId")]
    pub task_id: String,
    pub verdict: ApprovableVerdict,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AskUserQuestionOption {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approve_task_ids: Option<Vec<String>>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AskUserQuestionItem {
    pub question: String,
    pub header: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub class: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub images: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmation: Option<bool>,
    pub options: Vec<AskUserQuestionOption>,
    #[serde(rename = "multiSelect", default, skip_serializing_if = "Option::is_none")]
    pub multi_select: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actions: Option<bool>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// An unknown `kind`, or a shape this build cannot read, stays as it came (`Other`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum UserInputSchema {
    #[serde(rename = "questions")]
    Questions {
        questions: Vec<AskUserQuestionItem>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "elicitation")]
    Elicitation {
        #[serde(rename = "requestedSchema")]
        requested_schema: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "raw")]
    Raw {
        #[serde(rename = "rawInput")]
        raw_input: Value,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(untagged)]
    Other(Value),
}

/// An unknown `kind`, or a shape this build cannot read, stays as it came (`Other`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum ToolUserResponse {
    #[serde(rename = "questions")]
    Questions {
        answers: Map<String, Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        metadata: Option<Map<String, Value>>,
        #[serde(rename = "submittedAt")]
        submitted_at: String,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "elicitation")]
    Elicitation {
        value: Value,
        #[serde(rename = "submittedAt")]
        submitted_at: String,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "raw")]
    Raw {
        text: String,
        #[serde(rename = "submittedAt")]
        submitted_at: String,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(untagged)]
    Other(Value),
}

wire_enum! {
    ProviderStatus {
        Ready = "ready",
        Loading = "loading",
        Error = "error",
        Unavailable = "unavailable",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ProviderRequirement {
    pub key: String,
    pub label: String,
    pub present: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    FastModeState {
        Off = "off",
        On = "on",
        Cooldown = "cooldown",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ProviderFastMode {
    pub state: FastModeState,
    pub reason: Option<String>,
    #[serde(rename = "costMultiplier")]
    pub cost_multiplier: Option<f64>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    LanguageSource {
        Declared = "declared",
        Probed = "probed",
        Unknown = "unknown",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ProviderLanguages {
    pub supported: Option<Vec<String>>,
    pub source: LanguageSource,
    #[serde(rename = "checkedAt", default, skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<String>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ProviderSubscription {
    pub r#type: Option<String>,
    pub tier: Option<String>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ProviderSnapshotEntry {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub status: ProviderStatus,
    #[serde(rename = "isDefault")]
    pub is_default: bool,
    #[serde(rename = "binaryPath", default, skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub models: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<String>>,
    #[serde(rename = "defaultModel", default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    pub requirements: Vec<ProviderRequirement>,
    #[serde(rename = "lastError", default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(rename = "effortTier", default, skip_serializing_if = "Option::is_none")]
    pub effort_tier: Option<String>,
    #[serde(rename = "fastMode", default, skip_serializing_if = "Option::is_none")]
    pub fast_mode: Option<ProviderFastMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub languages: Option<ProviderLanguages>,
    #[serde(rename = "modelContextWindows", default, skip_serializing_if = "Option::is_none")]
    pub model_context_windows: Option<Map<String, Value>>,
    #[serde(rename = "modelInfo", default, skip_serializing_if = "Option::is_none")]
    pub model_info: Option<IndexMap<String, ModelInfo>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subscription: Option<ProviderSubscription>,
    #[serde(rename = "fetchedAt")]
    pub fetched_at: String,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    ModelGeneration {
        Current = "current",
        Older = "older",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ModelInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(rename = "retiresAt", default, skip_serializing_if = "Option::is_none")]
    pub retires_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replacement: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<ModelGeneration>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ProvidersSnapshot {
    pub providers: Vec<ProviderSnapshotEntry>,
    #[serde(rename = "defaultProvider")]
    pub default_provider: Option<String>,
    #[serde(rename = "generatedAt")]
    pub generated_at: String,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    ClaudeSessionPhase {
        Starting = "starting",
        Running = "running",
        ToolRunning = "tool-running",
        AwaitingUser = "awaiting-user",
        AwaitingApproval = "awaiting-approval",
        Paused = "paused",
        Completed = "completed",
        Error = "error",
        Dormant = "dormant",
        Watching = "watching",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ClaudeSessionError {
    pub code: String,
    pub message: String,
    #[serde(rename = "failedAt")]
    pub failed_at: f64,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct UsageCost {
    pub amount: f64,
    pub currency: String,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    AcpSessionUpdate {
        UsageUpdate = "usage_update",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AcpUsageUpdate {
    #[serde(rename = "sessionUpdate")]
    pub session_update: AcpSessionUpdate,
    pub used: f64,
    pub size: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<UsageCost>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TurnCostProbe {
    #[serde(rename = "toolCalls")]
    pub tool_calls: f64,
    #[serde(rename = "contextTokens")]
    pub context_tokens: f64,
    #[serde(rename = "projectedTokens")]
    pub projected_tokens: f64,
    #[serde(rename = "promptTokens")]
    pub prompt_tokens: f64,
    #[serde(rename = "completionTokens")]
    pub completion_tokens: f64,
    #[serde(rename = "costUsd")]
    pub cost_usd: f64,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SessionCostProbe {
    #[serde(rename = "contextTokens")]
    pub context_tokens: f64,
    #[serde(rename = "windowTokens")]
    pub window_tokens: f64,
    #[serde(rename = "perCallUsd")]
    pub per_call_usd: f64,
    #[serde(rename = "toolCalls")]
    pub tool_calls: f64,
    #[serde(rename = "projectedTokens")]
    pub projected_tokens: f64,
    #[serde(rename = "promptTokens")]
    pub prompt_tokens: f64,
    #[serde(rename = "completionTokens")]
    pub completion_tokens: f64,
    #[serde(rename = "costUsd")]
    pub cost_usd: f64,
    pub messages: f64,
    pub model: Option<String>,
    #[serde(rename = "lastTurn")]
    pub last_turn: Option<TurnCostProbe>,
    #[serde(rename = "agentUsd")]
    pub agent_usd: f64,
    #[serde(rename = "agentUnpricedCostTokens")]
    pub agent_unpriced_cost_tokens: f64,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    ProvidersSnapshotType {
        ProvidersSnapshot = "providers:snapshot",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct WSProvidersSnapshotMessage {
    pub r#type: ProvidersSnapshotType,
    pub snapshot: ProvidersSnapshot,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    SearchToolName {
        Search = "search",
        Grep = "grep",
        Glob = "glob",
        WebSearch = "web_search",
        ToolSearch = "tool_search",
    }
}

wire_enum! {
    SearchMode {
        Content = "content",
        FilesWithMatches = "files_with_matches",
        Count = "count",
    }
}

wire_enum! {
    TodoStatus {
        Pending = "pending",
        InProgress = "in_progress",
        Completed = "completed",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TodoItem {
    pub content: String,
    pub status: TodoStatus,
    #[serde(rename = "activeForm", default, skip_serializing_if = "Option::is_none")]
    pub active_form: Option<String>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    SubAgentActionStatus {
        Running = "running",
        Success = "success",
        Error = "error",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SubAgentAction {
    pub index: f64,
    #[serde(rename = "toolName")]
    pub tool_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<SubAgentActionStatus>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    SpawnVia {
        SpawnAgent = "spawn_agent",
    }
}

wire_enum! {
    TaskCardAction {
        Created = "created",
        Moved = "moved",
        Delivered = "delivered",
        Resent = "resent",
        Closed = "closed",
        Landed = "landed",
        Commented = "commented",
        Read = "read",
        Reviewed = "reviewed",
    }
}

wire_enum! {
    AgentControlOp {
        List = "list",
        Output = "output",
        Stop = "stop",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AskUserDetailQuestion {
    pub question: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub header: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct UnknownToolRaw {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Map<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// `view` is a `ViewSpec` of `shared/views.ts`, carried as it is.
/// An unknown `type`, or a shape this build cannot read, stays as it came (`Other`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum ToolCallDetail {
    #[serde(rename = "shell")]
    Shell {
        command: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output: Option<String>,
        #[serde(rename = "exitCode", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
        exit_code: Option<Option<f64>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        background: Option<bool>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "read")]
    Read {
        #[serde(rename = "filePath")]
        file_path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        content: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        offset: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<f64>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "edit")]
    Edit {
        #[serde(rename = "filePath")]
        file_path: String,
        #[serde(rename = "oldString", default, skip_serializing_if = "Option::is_none")]
        old_string: Option<String>,
        #[serde(rename = "newString", default, skip_serializing_if = "Option::is_none")]
        new_string: Option<String>,
        #[serde(rename = "unifiedDiff", default, skip_serializing_if = "Option::is_none")]
        unified_diff: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "write")]
    Write {
        #[serde(rename = "filePath")]
        file_path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        content: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "search")]
    Search {
        query: String,
        #[serde(rename = "toolName", default, skip_serializing_if = "Option::is_none")]
        tool_name: Option<SearchToolName>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        content: Option<String>,
        #[serde(rename = "filePaths", default, skip_serializing_if = "Option::is_none")]
        file_paths: Option<Vec<String>>,
        #[serde(rename = "numFiles", default, skip_serializing_if = "Option::is_none")]
        num_files: Option<f64>,
        #[serde(rename = "numMatches", default, skip_serializing_if = "Option::is_none")]
        num_matches: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mode: Option<SearchMode>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "fetch")]
    Fetch {
        url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<String>,
        #[serde(rename = "statusCode", default, skip_serializing_if = "Option::is_none")]
        status_code: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bytes: Option<f64>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "todo")]
    Todo {
        items: Vec<TodoItem>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "sub_agent")]
    SubAgent {
        #[serde(rename = "subAgentType", default, skip_serializing_if = "Option::is_none")]
        sub_agent_type: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        actions: Vec<SubAgentAction>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        via: Option<SpawnVia>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(rename = "agentId", default, skip_serializing_if = "Option::is_none")]
        agent_id: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "plan")]
    Plan {
        text: String,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "task_card")]
    TaskCard {
        tool: String,
        action: TaskCardAction,
        #[serde(rename = "taskId", default, skip_serializing_if = "Option::is_none")]
        task_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        args: Option<Map<String, Value>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "mcp")]
    Mcp {
        server: String,
        tool: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        args: Option<Map<String, Value>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "monitor")]
    Monitor {
        description: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        command: Option<String>,
        #[serde(rename = "wsUrl", default, skip_serializing_if = "Option::is_none")]
        ws_url: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        persistent: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "wait")]
    Wait {
        #[serde(rename = "processId")]
        process_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        until: Option<String>,
        #[serde(rename = "timeoutMs", default, skip_serializing_if = "Option::is_none")]
        timeout_ms: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "bash_output")]
    BashOutput {
        #[serde(rename = "shellId")]
        shell_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        filter: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "kill_shell")]
    KillShell {
        #[serde(rename = "shellId")]
        shell_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "notebook_edit")]
    NotebookEdit {
        #[serde(rename = "notebookPath")]
        notebook_path: String,
        #[serde(rename = "cellId", default, skip_serializing_if = "Option::is_none")]
        cell_id: Option<String>,
        #[serde(rename = "editMode", default, skip_serializing_if = "Option::is_none")]
        edit_mode: Option<String>,
        #[serde(rename = "cellType", default, skip_serializing_if = "Option::is_none")]
        cell_type: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "skill")]
    Skill {
        skill: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        args: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "slash_command")]
    SlashCommand {
        command: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "lsp")]
    Lsp {
        operation: String,
        #[serde(rename = "filePath", default, skip_serializing_if = "Option::is_none")]
        file_path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        symbol: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "agent_message")]
    AgentMessage {
        to: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "agent_control")]
    AgentControl {
        op: AgentControlOp,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "artifact")]
    Artifact {
        action: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
        #[serde(rename = "filePath", default, skip_serializing_if = "Option::is_none")]
        file_path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "ask_user")]
    AskUser {
        questions: Vec<AskUserDetailQuestion>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "browser")]
    Browser {
        url: String,
        #[serde(rename = "contextId", default, skip_serializing_if = "Option::is_none")]
        context_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        visible: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        media: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "view")]
    View {
        view: Value,
        #[serde(rename = "viewId", default, skip_serializing_if = "Option::is_none")]
        view_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "unknown")]
    Unknown {
        raw: UnknownToolRaw,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(untagged)]
    Other(Value),
}

wire_enum! {
    AskEndReason {
        Cancelled = "cancelled",
        Superseded = "superseded",
    }
}

wire_enum! {
    AnswerRelay {
        Queued = "queued",
        Sent = "sent",
    }
}

/// `MovedOutputMark` of `shared/lean-tool-call.ts`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MovedOutputMark {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<IndexMap<String, f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<f64>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub args: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<ToolCallStatus>,
    #[serde(rename = "permissionRequest", default, skip_serializing_if = "Option::is_none")]
    pub permission_request: Option<ToolPermissionRequest>,
    #[serde(rename = "permissionOutcome", default, skip_serializing_if = "Option::is_none")]
    pub permission_outcome: Option<ToolPermissionOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(rename = "contentOffset", default, skip_serializing_if = "Option::is_none")]
    pub content_offset: Option<f64>,
    #[serde(rename = "startedAt", default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<f64>,
    #[serde(rename = "endedAt", default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<f64>,
    #[serde(rename = "inputStreaming", default, skip_serializing_if = "Option::is_none")]
    pub input_streaming: Option<bool>,
    #[serde(rename = "costCents", default, skip_serializing_if = "Option::is_none")]
    pub cost_cents: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<ToolCallDetail>,
    #[serde(rename = "detailBytes", default, skip_serializing_if = "Option::is_none")]
    pub detail_bytes: Option<f64>,
    #[serde(rename = "argsBytes", default, skip_serializing_if = "Option::is_none")]
    pub args_bytes: Option<f64>,
    #[serde(rename = "cutFields", default, skip_serializing_if = "Option::is_none")]
    pub cut_fields: Option<Vec<String>>,
    #[serde(rename = "movedOutput", default, skip_serializing_if = "Option::is_none")]
    pub moved_output: Option<MovedOutputMark>,
    #[serde(rename = "userInputSchema", default, skip_serializing_if = "Option::is_none")]
    pub user_input_schema: Option<UserInputSchema>,
    #[serde(rename = "userResponse", default, skip_serializing_if = "Option::is_none")]
    pub user_response: Option<ToolUserResponse>,
    #[serde(rename = "askerGone", default, skip_serializing_if = "Option::is_none")]
    pub asker_gone: Option<bool>,
    #[serde(rename = "askEnded", default, skip_serializing_if = "Option::is_none")]
    pub ask_ended: Option<AskEndReason>,
    #[serde(rename = "answerRelay", default, skip_serializing_if = "Option::is_none")]
    pub answer_relay: Option<AnswerRelay>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    /// `STOP_CAUSES` of `shared/ws-outbound.ts`.
    TurnEndCause {
        User = "user",
        Watchdog = "watchdog",
        WallClock = "wall-clock",
        ServerShutdown = "server-shutdown",
        Stall = "stall",
        SessionReset = "session-reset",
        ProcessDied = "process-died",
        TurnInFlight = "turn-in-flight",
        Superseded = "superseded",
        ProviderError = "provider-error",
        RateLimit = "rate-limit",
        ToolBudget = "tool-budget",
        Refusal = "refusal",
        ApiUnavailable = "api-unavailable",
        BrokerDied = "broker-died",
    }
}

wire_enum! {
    MachineStopCause {
        Superseded = "superseded",
        WallClock = "wall-clock",
        Stall = "stall",
    }
}

wire_enum! {
    WakeSource {
        Monitor = "monitor",
        Task = "task",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct WakeEvent {
    pub source: WakeSource,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end: Option<String>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    WokenSource {
        Monitor = "monitor",
        Task = "task",
        Command = "command",
    }
}

wire_enum! {
    GoalStopReason {
        Capped = "capped",
        Stalled = "stalled",
    }
}

wire_enum! {
    BackgroundNoticeEvent {
        Deferred = "deferred",
        Closed = "closed",
    }
}

wire_enum! {
    BackgroundChange {
        Autonomy = "autonomy",
        Model = "model",
        Effort = "effort",
    }
}

wire_enum! {
    BackgroundWhy {
        Silent = "silent",
        StuckTurn = "stuck-turn",
        Deadline = "deadline",
        Superseded = "superseded",
    }
}

/// An unknown `kind`, or a shape this build cannot read, stays as it came (`Other`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum ContentBlock {
    #[serde(rename = "text")]
    Text {
        text: String,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "thinking")]
    Thinking {
        text: String,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "tool")]
    Tool {
        #[serde(rename = "toolCall")]
        tool_call: Box<ToolCall>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "error")]
    Error {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cause: Option<TurnEndCause>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        at: Option<String>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "woken")]
    Woken {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<WokenSource>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        end: Option<String>,
        #[serde(rename = "exitCode", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
        exit_code: Option<Option<f64>>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "ripreso")]
    Ripreso {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attempt: Option<f64>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "goal-nudge")]
    GoalNudge {
        attempt: f64,
        #[serde(rename = "byPerson", default, skip_serializing_if = "Option::is_none")]
        by_person: Option<bool>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "hook-nudge")]
    HookNudge {
        attempt: f64,
        #[serde(rename = "byPerson", default, skip_serializing_if = "Option::is_none")]
        by_person: Option<bool>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "tool-budget-resume")]
    ToolBudgetResume {
        #[serde(rename = "byPerson", default, skip_serializing_if = "Option::is_none")]
        by_person: Option<bool>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "card-born")]
    CardBorn {
        #[serde(rename = "taskId")]
        task_id: String,
        title: String,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "goal-stop")]
    GoalStop {
        reason: GoalStopReason,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "machine-stop")]
    MachineStop {
        cause: MachineStopCause,
        text: String,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "background-notice")]
    BackgroundNotice {
        event: BackgroundNoticeEvent,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        change: Option<BackgroundChange>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tasks: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        why: Option<BackgroundWhy>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cron: Option<bool>,
        text: String,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "dispatched-envelope")]
    DispatchedEnvelope {
        #[serde(rename = "commentIds", default, skip_serializing_if = "Option::is_none")]
        comment_ids: Option<Vec<String>>,
        #[serde(rename = "byPerson", default, skip_serializing_if = "Option::is_none")]
        by_person: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        wake: Option<bool>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "steered")]
    Steered {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        into: Option<String>,
        #[serde(rename = "byAgent", default, skip_serializing_if = "Option::is_none")]
        by_agent: Option<bool>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "held")]
    Held {
        reason: String,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "agent-message")]
    AgentMessage {
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "process-exit")]
    ProcessExit {
        #[serde(rename = "processId")]
        process_id: String,
        #[serde(rename = "exitCode")]
        exit_code: Option<f64>,
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        wake: Option<bool>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "subagent-result")]
    SubagentResult {
        results: Vec<SubagentResultCard>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        shown: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        wake: Option<bool>,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(rename = "scheduled-job")]
    ScheduledJob {
        #[serde(rename = "jobId")]
        job_id: String,
        #[serde(rename = "runId")]
        run_id: String,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    #[serde(untagged)]
    Other(Value),
}

wire_enum! {
    SubagentStatus {
        Completed = "completed",
        Failed = "failed",
        Stopped = "stopped",
        Undelivered = "undelivered",
        Lost = "lost",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SubagentResultReason {
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(rename = "exitCode", default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<f64>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SubagentResultCard {
    #[serde(rename = "agentId")]
    pub agent_id: String,
    pub name: String,
    pub turn: f64,
    pub status: SubagentStatus,
    pub partial: bool,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<SubagentResultReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(rename = "agentType", default, skip_serializing_if = "Option::is_none")]
    pub agent_type: Option<String>,
    #[serde(rename = "durationMs", default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    AutonomyLevel {
        Ask = "ask",
        AutoApply = "auto-apply",
        Yolo = "yolo",
    }
}

wire_enum! {
    PermissionPolicy {
        Review = "review",
        Ask = "ask",
        AutoApply = "auto-apply",
        Yolo = "yolo",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ForkedFrom {
    #[serde(rename = "topicId")]
    pub topic_id: Option<String>,
    pub name: String,
    #[serde(rename = "atMessageId")]
    pub at_message_id: String,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct BrowserViewport {
    pub width: f64,
    pub height: f64,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TopicBrowserState {
    pub url: String,
    #[serde(rename = "contextId")]
    pub context_id: String,
    #[serde(rename = "lastActiveAt")]
    pub last_active_at: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub viewport: Option<BrowserViewport>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Topic {
    pub id: String,
    pub name: String,
    /// `auto`: the machine wrote the name and may better it. Absent: the person's.
    #[serde(rename = "nameSource", default, skip_serializing_if = "Option::is_none")]
    pub name_source: Option<String>,
    /// Where the AI stands with an automatic name.
    #[serde(rename = "nameRounds", default, skip_serializing_if = "Option::is_none")]
    pub name_rounds: Option<f64>,
    pub slug: String,
    #[serde(rename = "parentId")]
    pub parent_id: Option<String>,
    pub links: Vec<String>,
    #[serde(rename = "sessionKey")]
    pub session_key: String,
    pub color: String,
    pub icon: String,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    pub archived: bool,
    #[serde(rename = "isGlobalOrchestrator", default, skip_serializing_if = "Option::is_none")]
    pub is_global_orchestrator: Option<bool>,
    #[serde(rename = "subagentOf", default, skip_serializing_if = "Option::is_none")]
    pub subagent_of: Option<String>,
    #[serde(rename = "adoptedBy", default, skip_serializing_if = "Option::is_none")]
    pub adopted_by: Option<String>,
    #[serde(rename = "systemPrompt", default, skip_serializing_if = "Option::is_none")]
    pub system_prompt: Option<String>,
    #[serde(rename = "hasSystemPrompt", default, skip_serializing_if = "Option::is_none")]
    pub has_system_prompt: Option<bool>,
    #[serde(rename = "contextFiles", default, skip_serializing_if = "Option::is_none")]
    pub context_files: Option<Vec<String>>,
    #[serde(rename = "pinnedMessages", default, skip_serializing_if = "Option::is_none")]
    pub pinned_messages: Option<Vec<String>>,
    #[serde(rename = "projectPath", default, skip_serializing_if = "Option::is_none")]
    pub project_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub standalone: Option<bool>,
    #[serde(rename = "mcpPolicy", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub mcp_policy: Option<Option<String>>,
    #[serde(rename = "sortOrder", default, skip_serializing_if = "Option::is_none")]
    pub sort_order: Option<f64>,
    #[serde(rename = "autonomyLevel", default, skip_serializing_if = "Option::is_none")]
    pub autonomy_level: Option<AutonomyLevel>,
    /// The topic's own permission policy; null or absent follows the default.
    #[serde(rename = "permissionPolicy", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub permission_policy: Option<Option<PermissionPolicy>>,
    #[serde(rename = "disabledContextSources", default, skip_serializing_if = "Option::is_none")]
    pub disabled_context_sources: Option<Vec<String>>,
    #[serde(default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub provider: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub model: Option<Option<String>>,
    /// The model Automatic moved this chat up to, set by the server only.
    #[serde(rename = "autoModel", default, skip_serializing_if = "Option::is_none")]
    pub auto_model: Option<String>,
    #[serde(rename = "topicsRouting", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub topics_routing: Option<Option<bool>>,
    #[serde(default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub effort: Option<Option<String>>,
    #[serde(rename = "fastMode", default, skip_serializing_if = "Option::is_none")]
    pub fast_mode: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub muted: Option<bool>,
    #[serde(rename = "worktreeId", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub worktree_id: Option<Option<String>>,
    #[serde(rename = "initialMessage", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub initial_message: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listed: Option<bool>,
    #[serde(rename = "forkedFrom", default, skip_serializing_if = "Option::is_none")]
    pub forked_from: Option<ForkedFrom>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<String>>,
    #[serde(rename = "browserState", default, skip_serializing_if = "Option::is_none")]
    pub browser_state: Option<TopicBrowserState>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    PublishMode {
        Github = "github",
        PublishScript = "publish-script",
        None = "none",
    }
}

wire_enum! {
    MergeMode {
        Accorpa = "accorpa",
        Separa = "separa",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub slug: String,
    pub path: String,
    #[serde(default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub color: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub icon: Option<Option<String>>,
    pub archived: bool,
    #[serde(rename = "orgId", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub org_id: Option<Option<String>>,
    #[serde(rename = "ownerPersonId", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub owner_person_id: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incognito: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listed: Option<bool>,
    #[serde(rename = "parentId", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<Option<String>>,
    #[serde(rename = "mergeMode", default, skip_serializing_if = "Option::is_none")]
    pub merge_mode: Option<MergeMode>,
    #[serde(rename = "publishMode", default, skip_serializing_if = "Option::is_none")]
    pub publish_mode: Option<PublishMode>,
    /// The channel bridge chats under this project, in the order they were linked.
    #[serde(rename = "channelChats", default, skip_serializing_if = "Option::is_none")]
    pub channel_chats: Option<Vec<String>>,
    #[serde(rename = "permissionPolicy", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub permission_policy: Option<Option<PermissionPolicy>>,
    /// Plain-words rules the permission reviewer reads.
    #[serde(rename = "permissionRules", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub permission_rules: Option<Option<String>>,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    WorktreeMode {
        Branch = "branch",
        Reuse = "reuse",
        Detached = "detached",
    }
}

wire_enum! {
    WorktreeStatus {
        Pending = "pending",
        Ready = "ready",
        Error = "error",
    }
}

wire_enum! {
    WorktreeSource {
        Topics = "topics",
        ClaudeCode = "claude-code",
        ClaudeDesktop = "claude-desktop",
        Codex = "codex",
        Jcode = "jcode",
        Muse = "muse",
        Workflow = "workflow",
        Adopted = "adopted",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Worktree {
    pub id: String,
    #[serde(rename = "projectId")]
    pub project_id: String,
    pub name: String,
    #[serde(rename = "branchName")]
    pub branch_name: Option<String>,
    #[serde(rename = "baseRef")]
    pub base_ref: Option<String>,
    pub mode: WorktreeMode,
    #[serde(rename = "absPath")]
    pub abs_path: String,
    #[serde(rename = "isPushed")]
    pub is_pushed: bool,
    #[serde(rename = "branchRenamed")]
    pub branch_renamed: bool,
    pub status: WorktreeStatus,
    #[serde(rename = "errorMessage", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub error_message: Option<Option<String>>,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<WorktreeSource>,
    #[serde(rename = "sessionRef", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub session_ref: Option<Option<String>>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    MachineStatus {
        Online = "online",
        Offline = "offline",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CloudPace {
    pub account: String,
    #[serde(rename = "usedPct")]
    pub used_pct: f64,
    #[serde(rename = "ratePerHour")]
    pub rate_per_hour: f64,
    #[serde(rename = "allowedPerHour")]
    pub allowed_per_hour: f64,
    #[serde(rename = "resetsAtMs")]
    pub resets_at_ms: Option<f64>,
    pub over: bool,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CloudSeats {
    #[serde(rename = "liveSessions")]
    pub live_sessions: f64,
    pub slots: Option<f64>,
    #[serde(rename = "slotsReason")]
    pub slots_reason: Option<String>,
    #[serde(rename = "offReason")]
    pub off_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pace: Option<Vec<CloudPace>>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    MachineOs {
        Macos = "macos",
        Linux = "linux",
        Windows = "windows",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MachineCapabilities {
    pub os: Option<MachineOs>,
    pub tools: Vec<String>,
    pub secrets: Vec<String>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Machine {
    pub id: String,
    pub name: String,
    pub hostname: String,
    pub arch: String,
    pub platform: String,
    #[serde(rename = "daemonVersion")]
    pub daemon_version: String,
    pub status: MachineStatus,
    #[serde(rename = "lastHeartbeatAt")]
    pub last_heartbeat_at: String,
    #[serde(rename = "lastSeenAt")]
    pub last_seen_at: String,
    #[serde(rename = "acknowledgedWarnings")]
    pub acknowledged_warnings: IndexMap<String, String>,
    #[serde(rename = "baseUrl")]
    pub base_url: Option<String>,
    pub slots: Option<f64>,
    #[serde(default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub cloud: Option<Option<CloudSeats>>,
    #[serde(default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub models: Option<Option<Vec<String>>>,
    #[serde(default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub runtimes: Option<Option<Vec<String>>>,
    #[serde(rename = "freeMemoryMb", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub free_memory_mb: Option<Option<f64>>,
    #[serde(rename = "freeDiskGb", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub free_disk_gb: Option<Option<f64>>,
    #[serde(rename = "cpuBusyPercent", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub cpu_busy_percent: Option<Option<f64>>,
    #[serde(rename = "resourceReport", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub resource_report: Option<Option<bool>>,
    #[serde(rename = "cpuClosed", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub cpu_closed: Option<Option<bool>>,
    #[serde(rename = "resourcesAtMs", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub resources_at_ms: Option<Option<f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<MachineCapabilities>,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TopicsFilter {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived: Option<bool>,
    #[serde(rename = "listShape", default, skip_serializing_if = "Option::is_none")]
    pub list_shape: Option<bool>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TopicsData {
    pub topics: IndexMap<String, Topic>,
    #[serde(rename = "workspaceProjects", default, skip_serializing_if = "Option::is_none")]
    pub workspace_projects: Option<Vec<String>>,
    #[serde(rename = "worktreeRoots", default, skip_serializing_if = "Option::is_none")]
    pub worktree_roots: Option<IndexMap<String, String>>,
    /// The answer holds the chats asked for and no more (`?ids=`, `?sample=1`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub part: Option<bool>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct UnreadEntry {
    #[serde(rename = "lastReadAt")]
    pub last_read_at: String,
    #[serde(rename = "unreadCount")]
    pub unread_count: f64,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// Per-topic unread state, keyed by topic id.
pub type UnreadData = IndexMap<String, UnreadEntry>;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Checkpoint {
    pub idx: f64,
    #[serde(rename = "messageCount")]
    pub message_count: f64,
    pub timestamp: String,
    pub description: String,
    #[serde(rename = "gitHash", default, skip_serializing_if = "Option::is_none")]
    pub git_hash: Option<String>,
    #[serde(rename = "gitBranch", default, skip_serializing_if = "Option::is_none")]
    pub git_branch: Option<String>,
    #[serde(rename = "treeCommit", default, skip_serializing_if = "Option::is_none")]
    pub tree_commit: Option<String>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    ChatRole {
        System = "system",
        User = "user",
        Assistant = "assistant",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ProviderChatMessage {
    pub role: ChatRole,
    pub content: String,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    ProviderContextStrategy {
        HistoryAware = "history-aware",
        InlineSystem = "inline-system",
    }
}

wire_enum! {
    CompactionTrigger {
        Auto = "auto",
        Manual = "manual",
        Unknown = "unknown",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct StoredCompactionMarker {
    pub id: String,
    #[serde(rename = "topicId")]
    pub topic_id: Option<String>,
    #[serde(rename = "sessionKey")]
    pub session_key: String,
    #[serde(rename = "afterMessageId")]
    pub after_message_id: Option<String>,
    pub trigger: CompactionTrigger,
    #[serde(rename = "preTokens", default, skip_serializing_if = "Option::is_none")]
    pub pre_tokens: Option<f64>,
    #[serde(rename = "postTokens", default, skip_serializing_if = "Option::is_none")]
    pub post_tokens: Option<f64>,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    ApprovalKind {
        Plan = "plan",
        Edit = "edit",
        Bash = "bash",
        Other = "other",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ClaudeSessionPendingApproval {
    pub kind: ApprovalKind,
    pub prompt: String,
    #[serde(rename = "requestedAt")]
    pub requested_at: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub question: Option<bool>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ClaudeSessionActiveTool {
    pub name: String,
    #[serde(default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub input: Option<Value>,
    #[serde(rename = "startedAt")]
    pub started_at: f64,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ClaudeSessionState {
    #[serde(rename = "sessionKey")]
    pub session_key: Option<String>,
    #[serde(rename = "claudeSessionId")]
    pub claude_session_id: String,
    pub phase: ClaudeSessionPhase,
    #[serde(rename = "phaseUpdatedAt")]
    pub phase_updated_at: f64,
    #[serde(rename = "turnStartedAt", default, skip_serializing_if = "Option::is_none")]
    pub turn_started_at: Option<f64>,
    #[serde(rename = "jsonlPath", default, skip_serializing_if = "Option::is_none")]
    pub jsonl_path: Option<String>,
    #[serde(rename = "jsonlOffset")]
    pub jsonl_offset: f64,
    #[serde(rename = "importOffset", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub import_offset: Option<Option<f64>>,
    #[serde(rename = "pendingApproval", default, skip_serializing_if = "Option::is_none")]
    pub pending_approval: Option<ClaudeSessionPendingApproval>,
    #[serde(rename = "lastTool", default, skip_serializing_if = "Option::is_none")]
    pub last_tool: Option<ClaudeSessionActiveTool>,
    #[serde(rename = "lastHookAt", default, skip_serializing_if = "Option::is_none")]
    pub last_hook_at: Option<f64>,
    pub rev: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ClaudeSessionError>,
    #[serde(rename = "monitorArmed", default, skip_serializing_if = "Option::is_none")]
    pub monitor_armed: Option<bool>,
    #[serde(rename = "createdAt")]
    pub created_at: f64,
    #[serde(rename = "updatedAt")]
    pub updated_at: f64,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    GoalStatus {
        Active = "active",
        Achieved = "achieved",
        Abandoned = "abandoned",
    }
}

wire_enum! {
    GoalStepStatus {
        Pending = "pending",
        InProgress = "in_progress",
        Completed = "completed",
    }
}

wire_enum! {
    GoalLoopState {
        Running = "running",
        Blocked = "blocked",
        Stopped = "stopped",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct GoalStep {
    pub id: String,
    #[serde(rename = "goalId")]
    pub goal_id: String,
    pub position: f64,
    pub content: String,
    pub status: GoalStepStatus,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    GoalAuthor {
        Human = "human",
        Agent = "agent",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TopicGoal {
    pub id: String,
    #[serde(rename = "topicId")]
    pub topic_id: String,
    pub content: String,
    pub status: GoalStatus,
    #[serde(rename = "createdBy")]
    pub created_by: GoalAuthor,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "closedAt")]
    pub closed_at: Option<String>,
    pub steps: Vec<GoalStep>,
    pub continuations: f64,
    #[serde(rename = "idleTurns")]
    pub idle_turns: f64,
    #[serde(rename = "loopState")]
    pub loop_state: GoalLoopState,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

wire_enum! {
    GoalUpdatedType {
        GoalUpdated = "goal:updated",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct WSGoalUpdatedMessage {
    pub r#type: GoalUpdatedType,
    #[serde(rename = "topicId")]
    pub topic_id: String,
    pub goal: Option<TopicGoal>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

