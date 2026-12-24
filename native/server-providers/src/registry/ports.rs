//! What the registry group needs from other parts of the server.

use std::sync::Arc;

use serde_json::Value;

use crate::api::Provider;

use super::config::ProviderConfig;
use super::registry::Registry;
use super::resolve::{RouteVia, TopicsEngine};
use super::small::TurnUsage;

/// Builds the concrete providers (`createProvider`). What it returns has its
/// `complete()` metered (`usage/side-calls.ts`).
pub trait ProviderFactory: Send + Sync {
    fn create(&self, config: &ProviderConfig) -> Result<Arc<dyn Provider>, String>;
    /// Replaces the API credentials of a `claude` or `openai` provider without
    /// aborting its turns (`updateConfig`).
    fn update(&self, provider: &Arc<dyn Provider>, config: &ProviderConfig) -> Result<(), String>;
}

/// The two settings the default provider depends on (`services/app-settings.ts`).
pub trait RegistrySettings: Send + Sync {
    /// `resolveAiProvider()`.
    fn ai_provider(&self) -> Option<String>;
    /// `resolveAgentRuntime()`: `jcode`, `topics` or `cli`.
    fn agent_runtime(&self) -> String;
}

/// `isProviderHeld` of `lib/provider-hold.ts`.
pub trait ProviderHolds: Send + Sync {
    fn is_held(&self, provider: &str) -> bool;
}

/// The ACP table merged with `ACP_AGENTS` (`acp/agents.ts`).
#[derive(Debug, Clone, Default)]
pub struct AcpAgents {
    /// Each spec is the JSON object of `AcpAgentSpec`.
    pub merged: Vec<Value>,
    /// The names declared in `ACP_AGENTS`.
    pub declared: Vec<String>,
    /// Unreadable entries of `ACP_AGENTS`.
    pub skipped: usize,
}

/// What `initProviders` reads off the machine and the settings.
pub trait BootSources: Send + Sync {
    fn env(&self, name: &str) -> Option<String>;
    /// `readApiProviderKey("claude" | "openai")`.
    fn api_provider_key(&self, provider: &str) -> Option<String>;
    fn claude_code_enabled(&self) -> bool;
    /// `resolveClaudeBin() != null`.
    fn claude_bin_found(&self) -> bool;
    fn codex_bin_found(&self) -> bool;
    fn muse_bin_found(&self) -> bool;
    /// `resolveClaudeModel()`.
    fn claude_model(&self) -> Option<String>;
    fn claude_code_model(&self) -> Option<String>;
    fn claude_code_permission_mode(&self) -> String;
    fn codex_model(&self) -> Option<String>;
    fn codex_approval_mode(&self) -> String;
    fn muse_model(&self) -> Option<String>;
    fn muse_approval_mode(&self) -> String;
    /// `museHasStoredSession()` and `museAuthPath()` of the muse provider.
    fn muse_stored_session(&self) -> bool;
    fn muse_auth_path(&self) -> String;
    /// `hasCredentialsAtBoot()` of the native runtime.
    fn native_credentials(&self) -> Result<bool, String>;
    /// `cloudCredentialsPresent()`.
    fn cloud_credentials(&self) -> Result<bool, String>;
    /// `Bun.which`.
    fn command_on_path(&self, command: &str) -> bool;
    fn acp_agents(&self) -> AcpAgents;
    /// The ids of `listDirectEndpoints()`.
    fn direct_endpoint_ids(&self) -> Result<Vec<String>, String>;
    /// `syncDirectEndpointProviders` on this registry; returns the wanted names.
    fn sync_direct_endpoints(&self, registry: &Registry) -> Result<Vec<String>, String>;
}

/// The routing rules of `shared/task-coding-models.ts`, chat scope.
pub trait RoutingRules: Send + Sync {
    /// `effectiveTopicsRouting(stored, null, 'chat')`.
    fn effective_chat_routing(&self, stored: Option<bool>) -> bool;
    /// `automaticChatTarget`.
    fn automatic_chat_target(&self, stored: Option<bool>, model: Option<&str>, default_provider: &str) -> Option<String>;
    /// `topicsRoute(stored, { provider, model }, snapshot, 'chat')`, where the
    /// snapshot holds `engine` alone.
    fn chat_route(&self, stored: Option<bool>, provider: Option<&str>, model: Option<&str>, engine: Option<&TopicsEngine>) -> RouteVia;
}

/// The price list (`shared/model-pricing.ts`, `usage/pricing.ts`).
pub trait Pricing: Send + Sync {
    /// `apiCallCostUsd(model, turn)`; `None` when the model has no price.
    fn api_call_cost_usd(&self, model: Option<&str>, turn: &TurnUsage) -> Option<f64>;
    /// The standard output rate and the fast row's output rate of a priced model.
    fn output_rates(&self, model: &str) -> Option<(f64, Option<f64>)>;
}

/// The reading of "is this session an agent's" and the demotion
/// (`services/agent-job-quota.ts`, `lib/low-priority.ts`).
pub trait AgentPriority: Send + Sync {
    /// A store that cannot answer says `false`.
    fn is_dispatched(&self, session_key: &str) -> bool;
    fn is_agent_cwd(&self, cwd: &str) -> bool;
    fn demote(&self, pid: u32);
}

/// `publishDeclaredWindows` (`usage/declared-windows.ts`).
pub trait DeclaredWindows: Send + Sync {
    fn publish(&self, provider: &str, windows: Option<&Value>);
}
