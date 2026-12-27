//! `server/routes/chat-usage.ts`: what a finished or stopped turn records of the
//! provider's usage. The closures it installs on the turn belong to chat.

use serde_json::Value;

use super::api::{CacheCost, CallUsage};
use super::js::{self, filled, truthy};
use super::pricing::{calculate_cost_with_cache, calls_cost_usd, split_prompt_tokens};

/// The fields the capture assigns on the turn; `None` leaves the turn's own.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TurnCapture {
    pub usage_prompt_tokens: Option<f64>,
    pub usage_completion_tokens: Option<f64>,
    pub cache_read_tokens: Option<f64>,
    pub cache_creation_tokens: Option<f64>,
    pub cache_creation1h_tokens: Option<f64>,
    pub usage_model: Option<String>,
    pub cost_cents: Option<f64>,
}

impl TurnCapture {
    pub fn to_value(&self) -> Value {
        let mut out = serde_json::Map::new();
        let numbers = [
            ("usagePromptTokens", self.usage_prompt_tokens),
            ("usageCompletionTokens", self.usage_completion_tokens),
            ("cacheReadTokens", self.cache_read_tokens),
            ("cacheCreationTokens", self.cache_creation_tokens),
            ("cacheCreation1hTokens", self.cache_creation1h_tokens),
            ("costCents", self.cost_cents),
        ];
        for (key, value) in numbers {
            if let Some(value) = value {
                out.insert(key.into(), js::num(value));
            }
        }
        if let Some(model) = &self.usage_model {
            out.insert("usageModel".into(), model.as_str().into());
        }
        Value::Object(out)
    }
}

/// `message` is the provider's done message, `live_calls` the calls reported one
/// by one during the turn.
pub fn capture_provider_usage(
    message: &Value,
    live_calls: &[(CallUsage, Option<String>)],
    live_model: Option<&str>,
    override_model: Option<&str>,
) -> TurnCapture {
    let mut turn = TurnCapture::default();
    let usage = &message["usage"];
    if !(usage.is_object() || usage.is_array()) {
        return turn;
    }
    let first = |keys: [&str; 3]| keys.iter().map(|k| &usage[*k]).find(|v| !v.is_null()).unwrap_or(&Value::Null);
    let input = first(["input_tokens", "inputTokens", "prompt_tokens"]);
    let output = first(["output_tokens", "outputTokens", "completion_tokens"]);
    if !truthy(input) && !truthy(output) && !truthy(&usage["cacheRead"]) && !truthy(&usage["cacheCreation"]) {
        return turn;
    }
    let (input, output) = (input.as_f64(), output.as_f64());
    turn.usage_prompt_tokens = input;
    turn.usage_completion_tokens = output;
    if let Some(input) = input {
        let number = |key: &str| usage[key].as_f64().unwrap_or(0.0);
        let (_, read, write) = split_prompt_tokens(input, number("cacheRead"), number("cacheCreation"));
        let write1h = number("cacheCreation1h").min(write);
        turn.cache_read_tokens = Some(read);
        turn.cache_creation_tokens = Some(write - write1h);
        turn.cache_creation1h_tokens = Some(write1h);
    }
    let reported = message["model"].as_str();
    let model = filled(reported).or(filled(live_model)).or(filled(override_model));
    turn.usage_model = model.map(str::to_string);
    let priced = model.unwrap_or("unknown");
    let cents = |usd: f64| (usd > 0.0).then(|| js::round(usd * 100.0));
    if let Some(own) = usage["costUsd"].as_f64() {
        turn.cost_cents = Some(js::round(own * 100.0));
    } else if !live_calls.is_empty() {
        turn.cost_cents = cents(calls_cost_usd(live_calls, priced));
    } else if let (Some(input), Some(output)) = (input, output) {
        let read = turn.cache_read_tokens.unwrap_or(0.0);
        let write5m = turn.cache_creation_tokens.unwrap_or(0.0);
        let write1h = turn.cache_creation1h_tokens.unwrap_or(0.0);
        turn.cost_cents = cents(calculate_cost_with_cache(&CacheCost {
            model: priced,
            fresh_input_tokens: (input - read - write5m - write1h).max(0.0),
            output_tokens: output,
            fast_mode: false,
            cache_read_tokens: read,
            cache_creation_tokens: write5m,
            cache_creation1h_tokens: write1h,
        }));
    }
    turn
}

/// The final text of a done or aborted message.
pub fn extract_final_text(message: &Value) -> Option<String> {
    if let Some(text) = message["text"].as_str().or_else(|| message["content"].as_str()) {
        return Some(text.to_string());
    }
    let blocks = message["content"].as_array()?;
    Some(blocks.iter().filter(|c| c["type"] == "text").map(|c| c["text"].as_str().unwrap_or("")).collect())
}
