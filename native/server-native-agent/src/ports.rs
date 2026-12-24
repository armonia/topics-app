//! What this crate needs from files that belong to other cards. Each part of the
//! crate declares its own traits in its own section; the host implements them.

// ---- shell and guards ------------------------------------------------------



// ---- tools -----------------------------------------------------------------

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
pub trait HeavyLease: Send {}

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
    pub on_thaw: Box<dyn Fn(u64) + Send + Sync>,
}

pub trait CommandRegistry: Send + Sync {
    /// `registerNativeCommand`; the answer deregisters.
    fn register(&self, command: NativeCommand) -> Box<dyn FnOnce() + Send>;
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



// ---- access and MCP --------------------------------------------------------



// ---- session (provider, detached turns) ------------------------------------



// ---- sub-agents ------------------------------------------------------------


