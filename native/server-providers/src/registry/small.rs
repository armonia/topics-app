//! `fast-mode.ts`, `usage-fallback.ts`, `native-usage-registry.ts` and
//! `agent-cli-priority.ts`.

use std::sync::{LazyLock, Mutex, MutexGuard};

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::core::stop_reason::{BILLING_FAILED, CREDIT_EXHAUSTED};

use super::ports::{AgentPriority, Pricing};
use super::registry::provider_preference_rank;

// ---- fast mode ----

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FastModeStatus {
    /// `off`, `on` or `cooldown`.
    pub state: String,
    /// `None` when nothing blocks it.
    pub reason: Option<String>,
}

/// How many times the standard price fast mode costs; `None` where it does not exist.
pub fn fast_mode_multiplier(model: Option<&str>, pricing: &dyn Pricing) -> Option<f64> {
    let (output, fast) = pricing.output_rates(model.filter(|m| !m.is_empty())?)?;
    let fast = fast?;
    (output > 0.0).then(|| fast / output)
}

/// Reads what a CLI `system/init` or `result` event says; `None` when it says nothing.
pub fn read_fast_mode(event: &Value) -> Option<FastModeStatus> {
    let state = event.get("fast_mode_state")?.as_str().filter(|s| matches!(*s, "off" | "on" | "cooldown"))?;
    let reason = event.get("fast_mode_disabled_reason").and_then(Value::as_str).filter(|r| {
        matches!(
            *r,
            "free" | "preference" | "extra_usage_disabled" | "network_error" | "unknown" | "not_first_party" | "disabled_by_env" | "model_not_allowed" | "sdk_opt_in_required" | "pending"
        )
    });
    Some(FastModeStatus { state: state.into(), reason: reason.map(str::to_string) })
}

/// Unknown is not unavailable.
pub fn fast_mode_available(status: Option<&FastModeStatus>) -> bool {
    status.is_none_or(|s| s.reason.is_none())
}

pub fn same_fast_mode(a: Option<&FastModeStatus>, b: Option<&FastModeStatus>) -> bool {
    a == b
}

/// The command that brings the session to `want`, when there is one to send.
pub fn fast_mode_command(current: Option<&FastModeStatus>, want: bool) -> Option<&'static str> {
    let current = current.filter(|c| c.reason.is_none())?;
    ((current.state != "off") != want).then_some(if want { "/fast on" } else { "/fast off" })
}

// ---- usage fallback ----

static USAGE_EXHAUSTED: LazyLock<Regex> = LazyLock::new(|| crate::core::stop_reason::pattern(r"(?i)usage limit|usage window exhausted"));
static TRAILING_NOTICE: LazyLock<Regex> =
    LazyLock::new(|| crate::core::stop_reason::pattern(r"(?s)\n\nIl limite d'uso di .+ questa chat passa a .+$"));

/// A spent plan, usage window or credit, or a failed billing.
pub fn is_usage_exhausted_error(message: Option<&str>) -> bool {
    message.is_some_and(|m| USAGE_EXHAUSTED.is_match(m) || CREDIT_EXHAUSTED.is_match(m) || BILLING_FAILED.is_match(m))
}

pub fn is_billing_failed_error(message: Option<&str>) -> bool {
    message.is_some_and(|m| BILLING_FAILED.is_match(m))
}

/// `providerHoldKey` of `shared/provider-hold.ts`: providers on one plan.
pub fn provider_hold_key(provider: &str) -> Option<&'static str> {
    match provider {
        "codex" => Some("codex"),
        "topics" | "claude-code" | "claude-code-team" | "jcode" => Some("claude"),
        _ => None,
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct FallbackCandidate {
    pub name: String,
    pub connected: bool,
    /// Can run a streamed chat turn.
    pub streams: bool,
}

/// The provider that takes over from a spent plan, if one can answer now.
pub fn pick_fallback_provider(current: &str, candidates: &[FallbackCandidate], is_held: &dyn Fn(&str) -> bool) -> Option<String> {
    let spent = provider_hold_key(current);
    let known = provider_preference_rank("");
    candidates
        .iter()
        .filter(|c| c.name != current && c.connected && c.streams)
        .filter(|c| provider_preference_rank(&c.name) < known)
        .filter(|c| !(spent.is_some() && provider_hold_key(&c.name) == spent))
        .filter(|c| !is_held(&c.name))
        .min_by_key(|c| provider_preference_rank(&c.name))
        .map(|c| c.name.clone())
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct FallbackTopic {
    pub provider: Option<String>,
    pub model: Option<String>,
    pub tools: Option<Vec<String>>,
}

/// Pins the topic to the next provider when `error` is a spent plan. A chat with
/// a limited list of tools never moves.
pub fn apply_usage_fallback(
    error: &str,
    current: &str,
    topic: &mut FallbackTopic,
    candidates: &[FallbackCandidate],
    is_held: &dyn Fn(&str) -> bool,
) -> Option<String> {
    if !is_usage_exhausted_error(Some(error)) || topic.tools.is_some() {
        return None;
    }
    let next = pick_fallback_provider(current, candidates, is_held)?;
    topic.provider = Some(next.clone());
    // A model id belongs to its provider.
    topic.model = None;
    Some(next)
}

/// The line the chat shows when the provider changes under the person.
pub fn fallback_notice(from: &str, to: &str) -> String {
    format!("Il limite d'uso di {from} è esaurito: questa chat passa a {to} e il messaggio viene rimandato lì.")
}

/// The notice at the tail of a finalized error text, or "".
pub fn trailing_fallback_notice(text: &str) -> &str {
    TRAILING_NOTICE.find(text).map_or("", |m| &m.as_str()[2..])
}

// ---- usage of the native runtime ----

#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TurnUsage {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    /// The one hour share of `cache_write`.
    #[serde(rename = "cacheWrite1h")]
    pub cache_write_1h: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUsage {
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub cache_write_tokens: f64,
    #[serde(rename = "cacheWrite1hTokens")]
    pub cache_write_1h_tokens: f64,
    pub cache_read_tokens: f64,
    pub billable_tokens: f64,
    /// Kept only while every round could be priced.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSessionUsage {
    pub session_key: String,
    #[serde(flatten)]
    pub usage: SessionUsage,
}

const MAX_SESSIONS: usize = 200;

/// The running totals per session, the one idle longest first.
#[derive(Default)]
pub struct NativeUsage(Mutex<Vec<(String, SessionUsage)>>);

/// The one registry of the process.
pub static NATIVE_USAGE: LazyLock<NativeUsage> = LazyLock::new(NativeUsage::default);

impl NativeUsage {
    fn lock(&self) -> MutexGuard<'_, Vec<(String, SessionUsage)>> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Adds one round to its session's total.
    pub fn record(&self, session_key: &str, turn: TurnUsage, model: Option<&str>, pricing: &dyn Pricing) {
        if session_key.is_empty() {
            return;
        }
        let mut totals = self.lock();
        let previous = totals.iter().position(|(k, _)| k == session_key).map(|at| totals.remove(at).1);
        let previous = previous.unwrap_or(SessionUsage {
            input_tokens: 0.0,
            output_tokens: 0.0,
            cache_write_tokens: 0.0,
            cache_write_1h_tokens: 0.0,
            cache_read_tokens: 0.0,
            billable_tokens: 0.0,
            cost_usd: Some(0.0),
        });
        let add = |total: f64, part: f64| total + if part.is_nan() { 0.0 } else { part };
        let mut next = SessionUsage {
            input_tokens: add(previous.input_tokens, turn.input),
            output_tokens: add(previous.output_tokens, turn.output),
            cache_write_tokens: add(previous.cache_write_tokens, turn.cache_write),
            cache_write_1h_tokens: add(previous.cache_write_1h_tokens, turn.cache_write_1h),
            cache_read_tokens: add(previous.cache_read_tokens, turn.cache_read),
            billable_tokens: 0.0,
            cost_usd: None,
        };
        next.cost_usd = previous.cost_usd.and_then(|sum| pricing.api_call_cost_usd(model, &turn).map(|usd| sum + usd));
        next.billable_tokens = next.input_tokens + next.output_tokens + next.cache_write_tokens;
        totals.push((session_key.to_string(), next));
        if totals.len() > MAX_SESSIONS {
            totals.remove(0);
        }
    }

    /// `None`: the native runtime never ran this session here.
    pub fn read(&self, session_key: &str) -> Option<SessionUsage> {
        self.lock().iter().find(|(k, _)| k == session_key).map(|(_, u)| *u)
    }

    pub fn list(&self) -> Vec<NativeSessionUsage> {
        self.lock().iter().map(|(k, u)| NativeSessionUsage { session_key: k.clone(), usage: *u }).collect()
    }
}

// ---- priority of an agent's CLI ----

/// Demotes the CLI just spawned when it works for an agent. True when it did.
pub fn demote_agent_cli(session_key: &str, workspace: &str, pid: Option<u32>, priority: &dyn AgentPriority) -> bool {
    let Some(pid) = pid.filter(|p| *p > 0) else { return false };
    if !(priority.is_dispatched(session_key) || priority.is_agent_cwd(workspace)) {
        return false;
    }
    priority.demote(pid);
    true
}
