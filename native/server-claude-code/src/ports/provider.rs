//! Ports of the `provider` area: what it asks of code owned by other slices.

use std::path::PathBuf;

use serde_json::Value;

use crate::api::{Error, Task};
use crate::provider::claude_api::ChatMessage;

/// `lib/topics-hooks.ts` and `lib/live-checkout-branch-guard.ts`: each answer is
/// an object of the shape `{ "<HookEvent>": [matcher, ...] }`.
pub trait ClaudeHooks: Send + Sync {
    /// `topicsHooksSettings(script).hooks`
    fn topics_hooks(&self, script_path: &str) -> Value;
    /// `topicsWorktreeHooksSettings(script).hooks`
    fn worktree_hooks(&self, script_path: &str) -> Value;
    /// `liveCheckoutGuardSettings(script).hooks`, with the server's own command
    fn live_checkout_guard_hooks(&self) -> Value;
}

/// `lib/agent-env.ts` (`agentBaseEnv`) and `ASK_TRANSPORT_CEILING_MS` of
/// `lib/ask-user-bridge.ts`.
pub trait AgentEnv: Send + Sync {
    fn agent_base_env(&self) -> std::collections::BTreeMap<String, String>;
    fn ask_transport_ceiling_ms(&self) -> u64;
}

/// The MCP config files of a session (`claude-code-session.ts`, area `turn`).
pub trait McpFiles: Send + Sync {
    fn config_dir(&self) -> PathBuf;
    fn path_for_session(&self, session_key: &str) -> PathBuf;
    fn cleanup_for_session(&self, session_key: &str);
}

/// The `api-down` hold of `lib/provider-hold.ts`.
pub trait ProviderHold: Send + Sync {
    fn hold_for_api_down(&self, now_ms: i64);
    fn lift_api_down_hold(&self, now_ms: i64);
}

/// The credential store of `providers/native/auth.ts`. `Ok(None)`: signed out.
pub trait Credentials: Send + Sync {
    /// `readCredentials({ keychain: false })`: files only, no process.
    fn read_files(&self) -> Result<Option<Value>, Error>;
    /// `readCredentialsOffLoop()`
    fn read(&self) -> Task<'_, Result<Option<Value>, Error>>;
}

/// `services/app-settings.ts`. `claude_max_tokens` may be NaN (a garbled env).
pub trait ClaudeSettings: Send + Sync {
    fn claude_model(&self) -> Option<String>;
    fn claude_max_tokens(&self) -> Option<f64>;
}

/// `providers/prompt-cache.ts`, `providers/normalize-history.ts`,
/// `lib/thinking-generation.ts`: owned by the slice of the native runtime.
pub trait PromptShaping: Send + Sync {
    /// `applyPromptCache(params, one_shot ? {mode: "oneShot"} : {})`, in place.
    fn apply_prompt_cache(&self, params: &mut Value, one_shot: bool);
    /// `normalizeAlternating`
    fn normalize_alternating(&self, messages: &[ChatMessage]) -> Vec<ChatMessage>;
    /// `thinkingGenerationOf(model) === "legacy"`
    fn is_legacy_thinking(&self, model: &str) -> bool;
}

/// One HTTP request to the Anthropic API.
#[derive(Debug, Clone)]
pub struct HttpRequest {
    pub method: &'static str,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
    /// How long to wait for the response headers.
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HttpError {
    Timeout,
    /// Connection refused, reset, TLS... with the transport's own message.
    Network(String),
}

/// The body of a response, as it arrives.
pub trait HttpBody: Send {
    /// `Ok(None)`: the end.
    fn chunk(&mut self) -> Task<'_, Result<Option<Vec<u8>>, HttpError>>;
}

pub struct HttpResponse {
    pub status: u16,
    /// Names in lower case.
    pub headers: Vec<(String, String)>,
    pub body: Box<dyn HttpBody>,
}

/// The transport to the Anthropic API, so that this crate links no HTTP client.
/// It only moves bytes: retries, errors and the event stream are read here.
/// Dropping the future or the body must cancel the request.
pub trait AnthropicHttp: Send + Sync {
    fn send(&self, request: HttpRequest) -> Task<'_, Result<HttpResponse, HttpError>>;
}
