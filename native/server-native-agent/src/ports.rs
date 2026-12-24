//! What this crate needs from files that belong to other cards. Each part of the
//! crate declares its own traits in its own section; the host implements them.

// ---- shell and guards ------------------------------------------------------



// ---- tools -----------------------------------------------------------------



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
    /// `extractPrimaryToolArg(buf, { open: true })` of `providers/partial-tool-input.ts`: key and value.
    fn extract_primary_tool_arg(&self, buffer: &str) -> Option<(String, String)>;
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
}



// ---- access and MCP --------------------------------------------------------



// ---- session (provider, detached turns) ------------------------------------



// ---- sub-agents ------------------------------------------------------------


