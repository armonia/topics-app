//! `calculateCostWithCache` of `server/usage/pricing.ts`, over the price table of `server-shared`.

use topics_server_shared::shared::model_pricing::model_price;

/// USD of one call; 0 for a model with no price. Token counts are zero or positive.
/// Fast mode is left out: the proxy rows carry none.
pub fn cost_with_cache(model: &str, fresh: f64, output: f64, cache_read: f64, cache_write_5m: f64) -> f64 {
    let Some(price) = model_price(model) else { return 0.0 };
    let prompt = fresh + cache_write_5m + cache_read;
    let (input_rate, output_rate) = match price.long_prompt {
        Some(long) if prompt > long.over => (long.input, long.output),
        _ => (price.input, price.output),
    };
    let input_cost = fresh * input_rate + cache_write_5m * input_rate * 1.25 + cache_read * input_rate * price.cache_read;
    (input_cost + output * output_rate) / 1_000_000.0
}
