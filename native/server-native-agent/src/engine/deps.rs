//! What the engine calls in the other parts of this crate (access, tools, MCP,
//! guards). The host implements these with those modules; tests use fakes.

use std::collections::HashSet;

use serde_json::{Map, Value};

use crate::api::{AbortSignal, AgentMessage, AutonomyLevel, OnOutput, ToolContext, ToolResult, ToolSpec};
use crate::guard::{ToolDecision, TurnScope};

/// `TOOL_SEARCH_NAME` of `tool-deferral.ts`.
pub const TOOL_SEARCH_NAME: &str = "tool_search";

/// What `getAccessToken` can fail with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthError {
    /// `AllAccountsExhaustedError`.
    AllAccountsExhausted(String),
    /// Any other throw: the renewal failed.
    Other(String),
}

/// `NormalizeOutcome` of `image-normalize.ts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NormalizedImage {
    Image { media_type: String, data: String },
    Text(String),
}

/// What compaction needs to read an image it replaces or weighs.
pub trait ImageNotes: Send + Sync {
    /// Width and height from the head of the image's bytes.
    fn image_size(&self, head: &[u8]) -> Option<(u64, u64)>;
    /// `pathFromImageCaption` of `image-normalize.ts`.
    fn image_caption_path(&self, text: &str) -> Option<String>;
}

#[async_trait::async_trait]
pub trait AgentDeps: Send + Sync {
    // access
    async fn get_access_token(&self) -> Result<Option<String>, AuthError>;
    /// `recoverAfter401`; `Err` is a throw.
    async fn recover_after_401(&self, stale: &str) -> Result<Option<String>, String>;
    /// `switchAccountAfterExhaustion`; `Err` is a throw.
    async fn switch_account_after_exhaustion(&self, stale: &str, until_ms: Option<i64>) -> Result<Option<String>, String>;
    /// `claudeCliUserAgent`.
    fn user_agent(&self) -> String;
    /// `anthropicMessagesUrl`.
    fn messages_url(&self) -> String;
    /// `workingDirectoryHeader`.
    fn working_directory_header(&self, workspace: Option<&str>) -> Vec<(String, String)>;
    /// `engineHoldUntil`.
    async fn engine_hold_until(&self, since_ms: i64) -> i64;
    /// `engineJustGaveUp`.
    async fn engine_just_gave_up(&self, started_ms: i64, answered_ms: i64) -> bool;
    /// `saturationHold`.
    async fn saturation_hold(&self, token: &str) -> Option<i64>;
    /// `releaseHoldIfFreed`; the host may run it in the background.
    async fn release_hold_if_freed(&self, token: &str);

    // tools
    /// `CODING_TOOLS`.
    fn coding_tools(&self) -> Vec<ToolSpec>;
    /// `withDeferredMcp`: the offered list as the request carries it, `defer_loading` marks included.
    fn with_deferred_mcp(&self, tools: Vec<ToolSpec>, history: &[AgentMessage]) -> Vec<Value>;
    /// `isDeferrableTool`.
    fn is_deferrable_tool(&self, name: &str) -> bool;
    /// `runToolSearch`.
    fn run_tool_search(&self, input: &Map<String, Value>, catalog: &[ToolSpec]) -> ToolResult;
    /// `executeTool`; `context.on_output` carries the running tail.
    async fn execute_tool(&self, name: &str, input: &Map<String, Value>, context: &ToolContext) -> ToolResult;
    fn is_topics_tool(&self, name: &str) -> bool;
    /// `executeTopicsTool`; `topics` is the turn's `TopicsToolContext`.
    async fn execute_topics_tool(&self, name: &str, input: &Map<String, Value>, topics: &Value, signal: Option<&AbortSignal>) -> ToolResult;
    /// `normalizeImage`; `label` names the image when it becomes a note.
    async fn normalize_image(&self, data_base64: &str, label: &str) -> NormalizedImage;
    /// `pathFromImageCaption`.
    fn image_caption_path(&self, text: &str) -> Option<String>;

    // MCP
    fn is_mcp_tool(&self, name: &str) -> bool;
    /// `executeMcpTool`; `on_output` is told what the server says of the call while it runs.
    async fn execute_mcp_tool(&self, name: &str, input: &Map<String, Value>, on_output: Option<&OnOutput>) -> ToolResult;

    // guards
    /// The scope of one turn (scratch folder, deletable folders); the loop fills
    /// `cwd` and `created_paths`.
    fn turn_scope(&self) -> TurnScope {
        TurnScope::default()
    }
    /// `decide`. Closed until a host wires it to the guards.
    fn decide(&self, _tool: &str, _input: &Map<String, Value>, _level: AutonomyLevel, _scope: &TurnScope) -> ToolDecision {
        ToolDecision::Deny { reason: "permissions are not wired".into() }
    }
    /// `watchTurnCreations`, before the tool runs: what the call sets out to
    /// create that is not there yet.
    fn watch_turn_creations(&self, _tool: &str, _input: &Map<String, Value>, _workspace: &str) -> Vec<String> {
        Vec::new()
    }
    /// After a successful call: the turn owns what is there now of `absent`.
    fn record_turn_created_paths(&self, _created: &mut HashSet<String>, _absent: Vec<String>) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Unwired;

    #[async_trait::async_trait]
    impl AgentDeps for Unwired {
        async fn get_access_token(&self) -> Result<Option<String>, AuthError> {
            Ok(None)
        }
        async fn recover_after_401(&self, _: &str) -> Result<Option<String>, String> {
            Ok(None)
        }
        async fn switch_account_after_exhaustion(&self, _: &str, _: Option<i64>) -> Result<Option<String>, String> {
            Ok(None)
        }
        fn user_agent(&self) -> String {
            String::new()
        }
        fn messages_url(&self) -> String {
            String::new()
        }
        fn working_directory_header(&self, _: Option<&str>) -> Vec<(String, String)> {
            Vec::new()
        }
        async fn engine_hold_until(&self, _: i64) -> i64 {
            0
        }
        async fn engine_just_gave_up(&self, _: i64, _: i64) -> bool {
            false
        }
        async fn saturation_hold(&self, _: &str) -> Option<i64> {
            None
        }
        async fn release_hold_if_freed(&self, _: &str) {}
        fn coding_tools(&self) -> Vec<ToolSpec> {
            Vec::new()
        }
        fn with_deferred_mcp(&self, _: Vec<ToolSpec>, _: &[AgentMessage]) -> Vec<Value> {
            Vec::new()
        }
        fn is_deferrable_tool(&self, _: &str) -> bool {
            false
        }
        fn run_tool_search(&self, _: &Map<String, Value>, _: &[ToolSpec]) -> ToolResult {
            ToolResult::default()
        }
        async fn execute_tool(&self, _: &str, _: &Map<String, Value>, _: &ToolContext) -> ToolResult {
            ToolResult::default()
        }
        fn is_topics_tool(&self, _: &str) -> bool {
            false
        }
        async fn execute_topics_tool(&self, _: &str, _: &Map<String, Value>, _: &Value, _: Option<&AbortSignal>) -> ToolResult {
            ToolResult::default()
        }
        async fn normalize_image(&self, _: &str, label: &str) -> NormalizedImage {
            NormalizedImage::Text(label.into())
        }
        fn image_caption_path(&self, _: &str) -> Option<String> {
            None
        }
        fn is_mcp_tool(&self, _: &str) -> bool {
            false
        }
        async fn execute_mcp_tool(&self, _: &str, _: &Map<String, Value>, _: Option<&OnOutput>) -> ToolResult {
            ToolResult::default()
        }
    }

    #[test]
    fn a_host_that_did_not_wire_permissions_denies_every_tool() {
        for level in [AutonomyLevel::Ask, AutonomyLevel::AutoApply, AutonomyLevel::Yolo] {
            let verdict = Unwired.decide("read_file", &Map::new(), level, &TurnScope::default());
            assert!(matches!(verdict, ToolDecision::Deny { .. }));
        }
    }
}
