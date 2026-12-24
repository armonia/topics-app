//! Public types and functions of the context assembly
//! (`shared/context-envelope.ts`, `server/context/`).
//!
//! Field order is the key order of the JavaScript objects: a serialised value is
//! the same text `JSON.stringify` writes in Bun.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SystemBlockCategory {
    Memory,
    Prompt,
    Template,
    File,
    Pinned,
    Synthetic,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemBlock {
    pub id: String,
    pub label: String,
    pub category: SystemBlockCategory,
    pub content: String,
    pub tokens: u64,
    pub enabled: bool,
    pub count_in_budget: bool,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub source_uri: Option<String>,
    pub editable: bool,
    pub injected_by_topics_app: bool,
    /// `adapterHints.projectListing`, the only hint there is.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub adapter_hints: Option<AdapterHints>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdapterHints {
    pub project_listing: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderContextStrategy {
    HistoryAware,
    InlineSystem,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProviderChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum HistoryExcludeReason {
    Limit,
    ContextMessage,
    Partial,
    EmptyAfterStrip,
    DuplicateLastUser,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntryDiagnostic {
    pub stored_message_id: String,
    pub role: String,
    pub stripped_markers: Vec<String>,
    pub bytes_dropped: u64,
    pub excluded: bool,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub exclude_reason: Option<HistoryExcludeReason>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextWarning {
    #[serde(rename = "type")]
    pub kind: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextDiagnostics {
    pub total_tokens: u64,
    pub budget_limit: u64,
    pub budget_percent: u64,
    pub dropped_history_turns: u64,
    pub history_entries: Vec<HistoryEntryDiagnostic>,
    pub warnings: Vec<ContextWarning>,
    pub assembled_at: i64,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub fast_mode: Option<bool>,
}

/// `sessionMeta`. Bun writes two shapes with two key orders: with a topic
/// ([`SessionMeta::Topic`]) and without one.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SessionMeta {
    #[serde(rename_all = "camelCase")]
    Topic {
        topic_name: String,
        model_name: Option<String>,
        project_path: Option<String>,
        working_dir: Option<String>,
        worktree_id: Option<String>,
        total_stored_messages: u64,
        plan_mode: bool,
        fast_mode: bool,
    },
    #[serde(rename_all = "camelCase")]
    NoTopic { plan_mode: bool, fast_mode: bool, total_stored_messages: u64 },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserMessage {
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub message_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextEnvelope {
    pub topic_id: String,
    pub session_key: String,
    pub provider_name: String,
    pub provider_strategy: ProviderContextStrategy,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_meta: Option<SessionMeta>,
    pub system_blocks: Vec<SystemBlock>,
    pub history: Vec<ProviderChatMessage>,
    pub user_message: UserMessage,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lean: Option<bool>,
    pub diagnostics: ContextDiagnostics,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InlineSlot {
    pub slot: String,
    pub hash: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderPayload {
    pub user_content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slash_context: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history: Option<Vec<ProviderChatMessage>>,
    pub adaptation_notes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inline_slots: Option<Vec<InlineSlot>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stable_context: Option<String>,
}

/// The arguments of `assembleTopicContext`. `Default` gives Bun's defaults.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AssembleArgs {
    pub session_key: String,
    pub provider_name: String,
    pub provider_strategy: ProviderContextStrategy,
    pub user_message_override: Option<UserMessage>,
    pub history_limit: usize,
    pub history_override: Option<Vec<HistoryMessage>>,
    pub include_last_user_in_history: bool,
    pub also_in_user_message: Vec<String>,
    pub disabled_sources: Option<Vec<String>>,
    pub plan_mode: bool,
    pub fast_mode: bool,
    pub lean_context: bool,
}

impl Default for AssembleArgs {
    fn default() -> Self {
        Self {
            session_key: String::new(),
            provider_name: String::new(),
            provider_strategy: ProviderContextStrategy::HistoryAware,
            user_message_override: None,
            history_limit: 100,
            history_override: None,
            include_last_user_in_history: true,
            also_in_user_message: Vec::new(),
            disabled_sources: None,
            plan_mode: false,
            fast_mode: false,
            lean_context: false,
        }
    }
}

/// The fields of a stored message the assembly reads.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct HistoryMessage {
    pub id: String,
    pub role: String,
    pub content: String,
    pub partial: bool,
}

/// `AdaptOptions` of `server/context/adapt.ts`.
#[derive(Default)]
pub struct AdaptOptions<'a> {
    /// `slot → hash` the CLI session already owns, in the order they were marked.
    pub already_sent: Option<&'a [InlineSlot]>,
    pub is_slash_command: Option<&'a dyn Fn(&str) -> bool>,
    pub pinned_context: Option<&'a str>,
}

/// Shared by the slot maps of this crate.
pub type SlotHashes = HashMap<String, String>;

pub use crate::context::adapt::{adapt_envelope, compose_system_messages, compose_system_slots, SystemSlot};
pub use crate::context::assemble::{assemble_topic_context, cap_memory_index, REPLY_SHAPE_LINE};
pub use crate::context::chat_turn::{assemble_turn_context, TurnInput};
pub use crate::context::inline_sent::{hash_slot, inline_scope, InlineSent, Rollback};
pub use crate::context::provider_strategy;
pub use crate::context::resolve_topic::{find_topic_id_by_browser_context_id, persist_navigation, resolve_context_topic};
pub use crate::context::snapshots::Snapshots;
