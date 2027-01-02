//! `scripts/lib/usage/pricing.ts`, `turn-usage.ts` and `shared/token-cost.ts`. The
//! float operations are in Bun's order: a sum in another order moves a cent.

use std::collections::HashSet;
use std::sync::{LazyLock, Mutex};

use serde_json::Value;

use super::api::{CacheCost, CallUsage, TokenParts, TurnUsage, TurnUsageParts, TurnUsageWire};
use super::js::{self, positive as n};
use super::model_pricing::{self as table, ModelPrice};

pub use super::model_pricing::{model_price, own_model_price};

#[derive(Default)]
struct Seen {
    unknown: Vec<String>,
    approximated: HashSet<String>,
}

static SEEN: LazyLock<Mutex<Seen>> = LazyLock::new(Default::default);

/// Models seen without a price.
pub fn unknown_priced_models() -> Vec<String> {
    SEEN.lock().unwrap_or_else(|e| e.into_inner()).unknown.clone()
}

fn find_pricing(model: &str) -> Option<ModelPrice> {
    let price = table::model_price(model);
    let mut seen = SEEN.lock().unwrap_or_else(|e| e.into_inner());
    match price {
        None => {
            if !seen.unknown.iter().any(|m| m == model) {
                seen.unknown.push(model.to_string());
                eprintln!("[usage] Model without a price: \"{model}\". These turns cost 0 until it is added to the price table.");
            }
        }
        Some(_) => {
            if table::own_model_price(model).is_none() && seen.approximated.insert(model.to_string()) {
                eprintln!("[usage] Model priced by resemblance: \"{model}\" has no row of its own.");
            }
        }
    }
    price
}

/// Cost in USD of a turn with no cache information.
pub fn calculate_cost(model: &str, input_tokens: f64, output_tokens: f64, fast_mode: bool) -> f64 {
    let Some(pricing) = find_pricing(model) else { return 0.0 };
    let rates = table::rates_for_prompt(&pricing, input_tokens, fast_mode);
    (input_tokens * rates.input + output_tokens * rates.output) / 1_000_000.0
}

pub const CACHE_WRITE_MULTIPLIER: f64 = 1.25;
pub const CACHE_WRITE_1H_MULTIPLIER: f64 = 2.0;

/// Cost in USD of one request with the cache shares billed for what they are.
pub fn calculate_cost_with_cache(args: &CacheCost<'_>) -> f64 {
    let Some(pricing) = find_pricing(args.model) else { return 0.0 };
    let fresh = n(args.fresh_input_tokens);
    let write5m = n(args.cache_creation_tokens);
    let write1h = n(args.cache_creation1h_tokens);
    let read = n(args.cache_read_tokens);
    let rates = table::rates_for_prompt(&pricing, fresh + write5m + write1h + read, args.fast_mode);
    let input_cost = fresh * rates.input
        + write5m * rates.input * CACHE_WRITE_MULTIPLIER
        + write1h * rates.input * CACHE_WRITE_1H_MULTIPLIER
        + read * rates.input * pricing.cache_read;
    (input_cost + n(args.output_tokens) * rates.output) / 1_000_000.0
}

impl CallUsage {
    /// A call as a provider sends it: what is not a usable number is 0.
    pub fn from_value(v: &Value) -> Self {
        let n = |key: &str| js::positive_of(&v[key]);
        CallUsage {
            input_tokens: n("inputTokens"),
            output_tokens: n("outputTokens"),
            cache_read: n("cacheRead"),
            cache_creation: n("cacheCreation"),
            cache_creation1h: n("cacheCreation1h"),
            fast_mode: v["fastMode"] == Value::Bool(true),
        }
    }
}

pub fn accumulate_turn_usage(previous: TurnUsage, call: &CallUsage) -> TurnUsage {
    TurnUsage {
        calls: previous.calls + 1.0,
        prompt: previous.prompt + n(call.input_tokens),
        completion: previous.completion + n(call.output_tokens),
        cache_read: previous.cache_read + n(call.cache_read),
        cache_creation: previous.cache_creation + n(call.cache_creation),
        cache_creation1h: previous.cache_creation1h + n(call.cache_creation1h),
    }
}

pub fn turn_usage_parts(u: &TurnUsage) -> TurnUsageParts {
    let write1h = u.cache_creation1h.min(u.cache_creation);
    TurnUsageParts {
        fresh: (u.prompt - u.cache_read - u.cache_creation).max(0.0),
        cache_read: u.cache_read,
        cache_creation5m: u.cache_creation - write1h,
        cache_creation1h: write1h,
        output: u.completion,
    }
}

pub fn turn_usage_wire(u: &TurnUsage) -> TurnUsageWire {
    let p = turn_usage_parts(u);
    TurnUsageWire {
        prompt_tokens: u.prompt,
        completion_tokens: u.completion,
        cache_read_tokens: p.cache_read,
        cache_creation_tokens: p.cache_creation5m,
        cache_creation1h_tokens: p.cache_creation1h,
    }
}

/// Each call priced on its own, then summed.
pub fn calls_cost_usd(calls: &[(CallUsage, Option<String>)], fallback_model: &str) -> f64 {
    let mut usd = 0.0;
    for (call, model) in calls {
        let parts = turn_usage_parts(&accumulate_turn_usage(TurnUsage::default(), call));
        usd += calculate_cost_with_cache(&CacheCost {
            model: js::filled(model.as_deref()).unwrap_or(fallback_model),
            fresh_input_tokens: parts.fresh,
            output_tokens: parts.output,
            fast_mode: call.fast_mode,
            cache_read_tokens: parts.cache_read,
            cache_creation_tokens: parts.cache_creation5m,
            cache_creation1h_tokens: parts.cache_creation1h,
        });
    }
    usd
}

/// One call in the API's shape (`input` is the fresh share only); `None` when
/// the model has no price.
pub fn api_call_cost_usd(model: Option<&str>, call: &Value) -> Option<f64> {
    let model = js::filled(model)?;
    table::model_price(model)?;
    let v = |key: &str| js::positive_of(&call[key]);
    let usage = CallUsage {
        input_tokens: n(v("input") + v("cacheRead") + v("cacheWrite")),
        output_tokens: v("output"),
        cache_read: v("cacheRead"),
        cache_creation: v("cacheWrite"),
        cache_creation1h: v("cacheWrite1h"),
        fast_mode: call["fastMode"] == Value::Bool(true),
    };
    Some(calls_cost_usd(&[(usage, None)], model))
}

/// The three disjoint shares of a prompt total: fresh, cache read, cache write.
pub fn split_prompt_tokens(total: f64, cache_read: f64, cache_creation: f64) -> (f64, f64, f64) {
    let (read, write) = (n(cache_read), n(cache_creation));
    ((n(total) - read - write).max(0.0), read, write)
}

pub const CACHE_READ_WEIGHT: f64 = 0.1;

fn share(x: f64) -> f64 {
    if x.is_finite() {
        x.max(0.0)
    } else {
        0.0
    }
}

/// What something cost, in equivalent tokens.
pub fn cost_tokens(parts: Option<&TokenParts>) -> f64 {
    parts.map_or(0.0, |p| js::round(share(p.billable) + CACHE_READ_WEIGHT * share(p.cache_read)))
}

/// How much context went through.
pub fn context_tokens(parts: Option<&TokenParts>) -> f64 {
    parts.map_or(0.0, |p| js::round(share(p.billable) + share(p.cache_read)))
}

pub fn parts_from_message(prompt_tokens: f64, completion_tokens: f64, cache_read_tokens: f64) -> TokenParts {
    let cache_read = share(cache_read_tokens);
    TokenParts { billable: (share(prompt_tokens) - cache_read).max(0.0) + share(completion_tokens), cache_read }
}

pub fn parts_from_task(agent_tokens: f64, agent_cache_read_tokens: f64) -> TokenParts {
    TokenParts { billable: share(agent_tokens), cache_read: share(agent_cache_read_tokens) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cached(model: &str, fresh: f64, output: f64, read: f64, write: f64) -> f64 {
        calculate_cost_with_cache(&CacheCost {
            model,
            fresh_input_tokens: fresh,
            output_tokens: output,
            cache_read_tokens: read,
            cache_creation_tokens: write,
            ..CacheCost::default()
        })
    }

    /// The cases of `server/usage/pricing.test.ts`.
    #[test]
    fn each_model_is_billed_at_its_own_price() {
        assert_eq!(calculate_cost("gpt-4o", 1e6, 0.0, false), 2.5);
        assert_eq!(calculate_cost("us.anthropic.claude-haiku-4-5-20251001-v1:0", 1e6, 1e6, false), 6.0);
        assert_eq!(calculate_cost("totally-unknown-model-xyz", 1e6, 1e6, false), 0.0);
        assert_eq!(cached("claude-opus-5-5", 0.0, 0.0, 1e6, 0.0), 0.2);
        assert_eq!(cached("claude-opus-5", 0.0, 0.0, 0.0, 1e6), 6.25);
        assert_eq!(cached("claude-haiku-5-5", 100_001.0, 0.0, 0.0, 0.0), 0.0500005);
        assert!(unknown_priced_models().iter().any(|m| m == "totally-unknown-model-xyz"));
    }

    #[test]
    fn incoherent_shares_never_make_a_credit() {
        assert_eq!(split_prompt_tokens(10.0, 50.0, 0.0), (0.0, 50.0, 0.0));
        assert_eq!(api_call_cost_usd(Some("nobody"), &serde_json::json!({})), None);
    }
}
