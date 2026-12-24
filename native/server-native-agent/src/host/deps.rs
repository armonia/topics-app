//! `engine::deps::AgentDeps` over the rest of the crate: what the loop asks of
//! access, tools, MCP and the guards. One per turn: the permission scope is
//! read when the turn starts.

use std::collections::HashSet;
use std::sync::Arc;

use async_trait::async_trait;
use base64::Engine as _;
use serde_json::{Map, Value};

use crate::access::{self, Access};
use crate::api::{AbortSignal, AgentMessage, AutonomyLevel, ToolContext, ToolResult, ToolSpec};
use crate::engine::deps::{AgentDeps, AuthError, NormalizedImage};
use crate::guard::{ToolDecision, TurnScope};
use crate::mcp::McpFleet;
use crate::tools::image_normalize::{self, NormalizeOutcome};
use crate::tools::topics::TopicsToolContext;
use crate::tools::{self, deferral, ToolDeps};

/// What one turn's scope is read from.
#[derive(Clone, Default)]
pub struct ScopeFacts {
    pub production_root: Option<String>,
    pub worktree_root: String,
    pub deletable_folders: Vec<String>,
}

#[derive(Clone)]
pub struct Deps {
    pub tools: ToolDeps,
    pub fleet: McpFleet,
    pub access: &'static Access,
    pub scope: ScopeFacts,
}

fn auth_error(error: access::AuthError) -> AuthError {
    match error {
        access::AuthError::AllAccountsExhausted { .. } => AuthError::AllAccountsExhausted(error.to_string()),
        other => AuthError::Other(other.to_string()),
    }
}

impl Deps {
    fn env(&self) -> access::Env {
        access::Env::process()
    }
}

#[async_trait]
impl AgentDeps for Deps {
    async fn get_access_token(&self) -> Result<Option<String>, AuthError> {
        self.access.auth.access_token().await.map_err(auth_error)
    }
    async fn recover_after_401(&self, stale: &str) -> Result<Option<String>, String> {
        self.access.auth.recover_after_401(stale).await.map_err(|e| e.to_string())
    }
    async fn switch_account_after_exhaustion(&self, stale: &str, until_ms: Option<i64>) -> Result<Option<String>, String> {
        self.access.auth.switch_account_after_exhaustion(stale, until_ms).await.map_err(|e| e.to_string())
    }
    fn user_agent(&self) -> String {
        self.access.user_agent.value()
    }
    fn messages_url(&self) -> String {
        access::base_url::messages_url(&self.env())
    }
    fn working_directory_header(&self, workspace: Option<&str>) -> Vec<(String, String)> {
        let base = access::base_url::base_url(&self.env());
        access::base_url::working_directory_header(workspace, &base).map(|(k, v)| (k.to_string(), v)).into_iter().collect()
    }
    async fn engine_hold_until(&self, since_ms: i64) -> i64 {
        access::base_url::engine_hold_until(&self.env(), since_ms as f64).await as i64
    }
    async fn engine_just_gave_up(&self, started_ms: i64, answered_ms: i64) -> bool {
        access::base_url::engine_just_gave_up(&self.env(), started_ms as f64, answered_ms as f64).await
    }
    async fn saturation_hold(&self, token: &str) -> Option<i64> {
        self.access.usage.saturation_hold(token, &self.access.auth, topics_server_core::js::now_ms()).await.map(|ms| ms as i64)
    }
    async fn release_hold_if_freed(&self, token: &str) {
        let (access, token) = (self.access, token.to_string());
        tokio::spawn(async move {
            access.usage.release_hold_if_freed(&token, &access.auth, topics_server_core::js::now_ms()).await;
        });
    }

    fn coding_tools(&self) -> Vec<ToolSpec> {
        tools::coding_tools()
    }
    fn with_deferred_mcp(&self, offered: Vec<ToolSpec>, history: &[AgentMessage]) -> Vec<Value> {
        deferral::with_deferred_mcp(&self.tools, &offered, history).iter().filter_map(|t| serde_json::to_value(t).ok()).collect()
    }
    fn is_deferrable_tool(&self, name: &str) -> bool {
        deferral::is_deferrable_tool(&self.tools, name)
    }
    fn run_tool_search(&self, input: &Map<String, Value>, catalog: &[ToolSpec]) -> ToolResult {
        deferral::run_tool_search(input, catalog)
    }
    async fn execute_tool(&self, name: &str, input: &Map<String, Value>, context: &ToolContext) -> ToolResult {
        tools::execute_tool_with(&self.tools, name, input, context).await
    }
    fn is_topics_tool(&self, name: &str) -> bool {
        tools::topics::is_topics_tool(&self.tools, name)
    }
    async fn execute_topics_tool(&self, name: &str, input: &Map<String, Value>, topics: &Value, signal: Option<&AbortSignal>) -> ToolResult {
        let context: TopicsToolContext = serde_json::from_value(topics.clone()).unwrap_or_default();
        tools::topics::execute_topics_tool(&self.tools, name, input, &context, signal.cloned()).await
    }
    async fn normalize_image(&self, data_base64: &str, label: &str) -> NormalizedImage {
        let bytes = base64::engine::general_purpose::STANDARD.decode(data_base64).unwrap_or_default();
        match image_normalize::normalize_image(&bytes, label, cfg!(target_os = "macos")).await {
            NormalizeOutcome::Image { image, .. } => NormalizedImage::Image { media_type: image.media_type, data: image.data },
            NormalizeOutcome::Text { text } => NormalizedImage::Text(text),
        }
    }
    fn image_caption_path(&self, text: &str) -> Option<String> {
        image_normalize::path_from_image_caption(text).map(str::to_string)
    }

    fn is_mcp_tool(&self, name: &str) -> bool {
        crate::mcp::is_mcp_tool(name)
    }
    async fn execute_mcp_tool(&self, name: &str, input: &Map<String, Value>) -> ToolResult {
        self.fleet.execute(name, input).await
    }

    fn turn_scope(&self) -> TurnScope {
        let mut bytes = [0u8; 16];
        // Without entropy the folder is one no turn creates: nothing is widened.
        let _ = getrandom::fill(&mut bytes);
        let id: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        TurnScope {
            temp_dir: Some(crate::guard::turn_temp_dir(&id)),
            created_paths: HashSet::new(),
            cwd: None,
            live_checkout: self.scope.production_root.clone(),
            worktree_root: Some(self.scope.worktree_root.clone()),
            deletable_folders: self.scope.deletable_folders.clone(),
            live_guard: Some(Arc::new(super::tools::LiveGuard)),
        }
    }
    fn decide(&self, tool: &str, input: &Map<String, Value>, level: AutonomyLevel, scope: &TurnScope) -> ToolDecision {
        crate::guard::decide(tool, input, level, Some(scope))
    }
    fn record_turn_created_paths(&self, created: &mut HashSet<String>, tool: &str, input: &Map<String, Value>, workspace: &str) {
        crate::guard::record_turn_created_paths(created, tool, input, workspace);
    }
}
