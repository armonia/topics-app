//! Per-model cooldowns (createModelBlocks, requestModelKey, isPerModel429 of lib.mjs): a 429 that is a wall on one
//! model pauses that model on that account, every other model keeps using it. Keyed by account NAME (it survives a
//! token refresh). Persisted as `model-blocks.json`: `{ name: { modelKey: untilMs } }`.
use super::acct::{AcctState, Headers, MODEL_LIMIT_MIN_RETRY_SEC, WINDOW_FULL, num};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

pub const MODEL_BLOCK_RETRY_MS: f64 = 10.0 * 60_000.0;
const MODEL_LIMIT_FRESH_MS: f64 = 30.0 * 60_000.0;

/// The allowance a request draws on: model family, plus "-1m" with the 1M-context beta. "" when there is no model.
pub fn request_model_key(body: &[u8], beta: &str) -> String {
    if body.is_empty() {
        return String::new();
    }
    let head = String::from_utf8_lossy(&body[..body.len().min(4096)]);
    let mut model = find_model(&head).unwrap_or_default();
    if model.is_empty() {
        model = serde_json::from_slice::<Value>(body).ok().and_then(|v| v.get("model").and_then(|m| m.as_str()).map(String::from)).unwrap_or_default();
    }
    let low = model.to_lowercase();
    let Some(family) = ["opus", "sonnet", "haiku", "fable"].iter().filter_map(|f| low.find(f).map(|i| (i, *f))).min().map(|x| x.1) else { return String::new() };
    let one_m = beta.to_lowercase().contains("context-1m") || low.contains("[1m]");
    if one_m { format!("{family}-1m") } else { family.to_string() }
}

/// `"model"\s*:\s*"([^"]+)"` on the head of the body.
fn find_model(s: &str) -> Option<String> {
    let mut rest = s;
    while let Some(i) = rest.find("\"model\"") {
        let after = rest[i + 7..].trim_start();
        if let Some(a) = after.strip_prefix(':') {
            let a = a.trim_start();
            if let Some(v) = a.strip_prefix('"') {
                if let Some(end) = v.find('"') {
                    if end > 0 {
                        return Some(v[..end].to_string());
                    }
                }
            }
        }
        rest = &rest[i + 7..];
    }
    None
}

/// A long retry-after while the plan windows are below 90%: the wall is on the model, not on the account.
pub fn is_per_model_429(retry_after: f64, h: &Headers, st: Option<&AcctState>, now: f64) -> bool {
    if retry_after < MODEL_LIMIT_MIN_RETRY_SEC {
        return false;
    }
    let fresh = st.is_some_and(|s| s.updated_at != 0.0 && now - s.updated_at < MODEL_LIMIT_FRESH_MS);
    let read = |k: &str, stored: f64| -> Option<f64> {
        if let Some(v) = h.get(k).and_then(|v| v.trim().parse::<f64>().ok()).filter(|v| v.is_finite()) {
            return Some(v);
        }
        fresh.then_some(stored)
    };
    let u5 = read("anthropic-ratelimit-unified-5h-utilization", st.map(|s| s.utilization5h).unwrap_or(0.0));
    let u7 = read("anthropic-ratelimit-unified-7d-utilization", st.map(|s| s.utilization7d).unwrap_or(0.0));
    if u5.is_none() && u7.is_none() {
        return false;
    }
    u5.unwrap_or(0.0).max(u7.unwrap_or(0.0)) < WINDOW_FULL
}

#[derive(Default)]
pub struct ModelBlocks {
    blocks: BTreeMap<String, BTreeMap<String, f64>>,
    tried: HashMap<(String, String), f64>,
}

impl ModelBlocks {
    pub fn from_json(v: &Value) -> ModelBlocks {
        let mut mb = ModelBlocks::default();
        for (name, m) in v.as_object().into_iter().flatten() {
            let inner: BTreeMap<String, f64> = m.as_object().into_iter().flatten().filter_map(|(k, u)| u.as_f64().map(|u| (k.clone(), u))).collect();
            if !inner.is_empty() {
                mb.blocks.insert(name.clone(), inner);
            }
        }
        mb
    }

    pub fn mark(&mut self, name: &str, key: &str, retry_after_sec: f64, now: f64) {
        if name.is_empty() || key.is_empty() {
            return;
        }
        self.blocks.entry(name.into()).or_default().insert(key.into(), now + retry_after_sec * 1000.0);
        self.tried.insert((name.into(), key.into()), now);
    }

    pub fn clear(&mut self, name: &str, key: &str) -> bool {
        let Some(m) = self.blocks.get_mut(name) else { return false };
        if m.remove(key).is_none() {
            return false;
        }
        if m.is_empty() {
            self.blocks.remove(name);
        }
        self.tried.remove(&(name.into(), key.into()));
        true
    }

    pub fn probe_due(&self, name: &str, key: &str, now: f64) -> bool {
        now - self.tried.get(&(name.to_string(), key.to_string())).copied().unwrap_or(f64::NEG_INFINITY) >= MODEL_BLOCK_RETRY_MS
    }

    pub fn mark_probe(&mut self, name: &str, key: &str, now: f64) {
        self.tried.insert((name.into(), key.into()), now);
    }

    pub fn until(&self, name: &str, key: &str, now: f64) -> f64 {
        let u = self.blocks.get(name).and_then(|m| m.get(key)).copied().unwrap_or(0.0);
        if u > now { u } else { 0.0 }
    }

    pub fn blocked_names(&self, key: &str, now: f64) -> HashSet<String> {
        if key.is_empty() {
            return HashSet::new();
        }
        self.blocks.iter().filter(|(_, m)| m.get(key).copied().unwrap_or(0.0) > now).map(|(n, _)| n.clone()).collect()
    }

    /// The models an account is paused for, soonest back first.
    pub fn active(&self, name: &str, now: f64) -> Vec<(String, f64)> {
        let mut v: Vec<(String, f64)> = self.blocks.get(name).into_iter().flatten().filter(|(_, u)| **u > now).map(|(k, u)| (k.clone(), *u)).collect();
        v.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
        v
    }

    pub fn to_json(&self, now: f64) -> Value {
        let mut out = Map::new();
        for (name, m) in &self.blocks {
            let live: Map<String, Value> = m.iter().filter(|(_, u)| **u > now).map(|(k, u)| (k.clone(), num(*u))).collect();
            if !live.is_empty() {
                out.insert(name.clone(), Value::Object(live));
            }
        }
        Value::Object(out)
    }
}

pub fn model_label(key: &str) -> String {
    let mut it = key.split('-');
    let fam = it.next().unwrap_or("");
    let mut l = match fam {
        "opus" => "Opus".to_string(),
        "sonnet" => "Sonnet".to_string(),
        "haiku" => "Haiku".to_string(),
        "fable" => "Fable".to_string(),
        o => o.to_string(),
    };
    if it.next() == Some("1m") {
        l.push_str(" 1M");
    }
    l
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_key_from_body() {
        assert_eq!(request_model_key(br#"{"model":"claude-opus-4-1","messages":[]}"#, ""), "opus");
        assert_eq!(request_model_key(br#"{"model": "claude-sonnet-4-5[1m]"}"#, ""), "sonnet-1m");
        assert_eq!(request_model_key(br#"{"model":"claude-haiku-4-5"}"#, "x,context-1m-2025"), "haiku-1m");
        assert_eq!(request_model_key(br#"{"model":"gpt-5"}"#, ""), "");
        assert_eq!(request_model_key(b"", ""), "");
    }

    #[test]
    fn per_model_needs_long_retry_and_free_windows() {
        let mut h = Headers::new();
        h.insert("anthropic-ratelimit-unified-5h-utilization".into(), "0.3".into());
        assert!(is_per_model_429(7200.0, &h, None, 0.0));
        assert!(!is_per_model_429(60.0, &h, None, 0.0));
        h.insert("anthropic-ratelimit-unified-7d-utilization".into(), "0.95".into());
        assert!(!is_per_model_429(7200.0, &h, None, 0.0));
        assert!(!is_per_model_429(7200.0, &Headers::new(), None, 0.0));
    }

    #[test]
    fn blocks_mark_probe_clear_persist() {
        let mut b = ModelBlocks::default();
        b.mark("a", "opus", 3600.0, 1000.0);
        assert!(b.blocked_names("opus", 2000.0).contains("a"));
        assert!(b.blocked_names("sonnet", 2000.0).is_empty());
        assert!(!b.probe_due("a", "opus", 2000.0));
        assert!(b.probe_due("a", "opus", 1000.0 + MODEL_BLOCK_RETRY_MS));
        let j = b.to_json(2000.0);
        let b2 = ModelBlocks::from_json(&j);
        assert_eq!(b2.until("a", "opus", 2000.0), 1000.0 + 3_600_000.0);
        assert!(b.clear("a", "opus"));
        assert!(!b.clear("a", "opus"));
        assert_eq!(b.to_json(0.0), serde_json::json!({}));
        assert_eq!(model_label("opus-1m"), "Opus 1M");
    }
}
