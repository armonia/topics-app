//! The parts of the crate joined: what the engine calls in access, tools and
//! MCP, and what the tools call in the turn host. The permission gate is not
//! joined: every verdict is a refusal until the guards are.

use std::sync::Arc;

use async_trait::async_trait;
use base64::Engine as _;
use serde_json::{Map, Value};

use crate::access::{base_url, Access};
use crate::api::{AbortSignal, AgentMessage, ToolContext, ToolResult, ToolSpec};
use crate::engine::deps::{AgentDeps, AuthError, ImageNotes, NormalizedImage};
use crate::mcp::{is_mcp_tool, McpFleet};
use crate::ports::{CommandRegistry, HeavySlots, ProviderMemo, ServerAddress, TopicsHandlers};
use crate::session::Detached;
use crate::tools::deps::ClosedGuards;
use crate::tools::image_normalize::{normalize_image, path_from_image_caption, NormalizeOutcome};
use crate::tools::topics::{execute_topics_tool, is_topics_tool, TopicsToolContext};
use crate::tools::{self, deferral, shape, ToolDeps};

/// What the tools reach outside this crate.
pub struct ToolPorts {
    pub topics: Arc<dyn TopicsHandlers>,
    pub heavy: Arc<dyn HeavySlots>,
    pub commands: Arc<dyn CommandRegistry>,
    pub memo: Arc<dyn ProviderMemo>,
    pub server: Arc<dyn ServerAddress>,
}

/// The tools' dependencies with the turn host as their runner. The guards stay
/// closed: no command runs and nothing outside the workspace is written.
pub fn tool_deps(ports: ToolPorts, turns: Detached) -> ToolDeps {
    ToolDeps {
        guards: Arc::new(ClosedGuards),
        turns: Arc::new(turns),
        topics: ports.topics,
        heavy: ports.heavy,
        commands: ports.commands,
        memo: ports.memo,
        server: ports.server,
    }
}

/// The engine's dependencies on the real access, tools and MCP modules.
pub struct Wiring {
    pub access: Arc<Access>,
    /// `None` = no MCP tool.
    pub fleet: Option<&'static McpFleet>,
    pub tools: ToolDeps,
}

impl ImageNotes for Wiring {
    fn image_size(&self, head: &[u8]) -> Option<(u64, u64)> {
        shape::shape_from_bytes(head).map(|s| (s.width as u64, s.height as u64))
    }

    fn image_caption_path(&self, text: &str) -> Option<String> {
        path_from_image_caption(text).map(str::to_owned)
    }
}

#[async_trait]
impl AgentDeps for Wiring {
    async fn get_access_token(&self) -> Result<Option<String>, AuthError> {
        self.access.auth.access_token().await.map_err(|e| match e {
            crate::access::AuthError::AllAccountsExhausted { message, .. } => AuthError::AllAccountsExhausted(message),
            other => AuthError::Other(other.to_string()),
        })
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
        base_url::messages_url(&self.access.env)
    }

    fn working_directory_header(&self, workspace: Option<&str>) -> Vec<(String, String)> {
        let base = base_url::base_url(&self.access.env);
        base_url::working_directory_header(workspace, &base).into_iter().map(|(k, v)| (k.to_string(), v)).collect()
    }

    async fn engine_hold_until(&self, since_ms: i64) -> i64 {
        base_url::engine_hold_until(&self.access.env, since_ms as f64).await as i64
    }

    async fn engine_just_gave_up(&self, started_ms: i64, answered_ms: i64) -> bool {
        base_url::engine_just_gave_up(&self.access.env, started_ms as f64, answered_ms as f64).await
    }

    async fn saturation_hold(&self, token: &str) -> Option<i64> {
        let now = topics_server_core::js::now_ms();
        self.access.usage.saturation_hold(token, &self.access.auth, now).await.map(|t| t as i64)
    }

    async fn release_hold_if_freed(&self, token: &str) {
        // In the background, as the TypeScript: the round does not wait for it.
        let (access, token) = (self.access.clone(), token.to_string());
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
        is_topics_tool(&self.tools, name)
    }

    async fn execute_topics_tool(&self, name: &str, input: &Map<String, Value>, topics: &Value, signal: Option<&AbortSignal>) -> ToolResult {
        let context: TopicsToolContext = serde_json::from_value(topics.clone()).unwrap_or_default();
        execute_topics_tool(&self.tools, name, input, &context, signal.cloned()).await
    }

    async fn normalize_image(&self, data_base64: &str, label: &str) -> NormalizedImage {
        let bytes = base64::engine::general_purpose::STANDARD.decode(data_base64).unwrap_or_default();
        match normalize_image(&bytes, label, cfg!(target_os = "macos")).await {
            NormalizeOutcome::Image { image, .. } => NormalizedImage::Image { media_type: image.media_type, data: image.data },
            NormalizeOutcome::Text { text } => NormalizedImage::Text(text),
        }
    }

    fn image_caption_path(&self, text: &str) -> Option<String> {
        ImageNotes::image_caption_path(self, text)
    }

    fn is_mcp_tool(&self, name: &str) -> bool {
        is_mcp_tool(name)
    }

    async fn execute_mcp_tool(&self, name: &str, input: &Map<String, Value>) -> ToolResult {
        match self.fleet {
            Some(fleet) => fleet.execute(name, input).await,
            None => ToolResult::error(format!("unknown MCP tool: {name}")),
        }
    }

    // `turn_scope`, `decide` and `record_turn_created_paths` keep the trait's
    // closed answers until the guards are joined.
}
