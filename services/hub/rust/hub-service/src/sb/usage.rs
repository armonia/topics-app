//! Token usage (token-usage.json), utilization history and attribution, ported from dashboard.mjs and lib.mjs.
//! The usage file holds up to 50 000 rows: strings that repeat (repo, branch, model, account) are interned so the
//! service stays small.
use super::acct::num;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

pub const TOKEN_USAGE_MAX_ENTRIES: usize = 50_000;
pub const TOKEN_USAGE_MAX_AGE: f64 = 90.0 * 24.0 * 3600.0 * 1000.0;

#[derive(Default)]
pub struct Interner(HashSet<Arc<str>>);

impl Interner {
    pub fn get(&mut self, s: &str) -> Arc<str> {
        if let Some(x) = self.0.get(s) {
            return x.clone();
        }
        let r: Arc<str> = Arc::from(s);
        self.0.insert(r.clone());
        r
    }
}

#[derive(Clone, Debug)]
pub struct UsageRow {
    pub ts: f64,
    pub repo: Arc<str>,
    pub branch: Arc<str>,
    pub commit_hash: Arc<str>,
    pub model: Option<Arc<str>>,
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_creation: f64,
    pub account: Arc<str>,
    pub cwd: Option<Arc<str>>,
    /// Keys of a row this service does not know, kept so a rewrite loses nothing.
    pub extra: Option<Box<Map<String, Value>>>,
}

const KNOWN: [&str; 11] = ["ts", "repo", "branch", "commitHash", "model", "inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens", "account", "cwd"];

impl UsageRow {
    pub fn from_json(v: &Value, i: &mut Interner) -> Option<UsageRow> {
        let o = v.as_object()?;
        let s = |k: &str, i: &mut Interner| i.get(o.get(k).and_then(|x| x.as_str()).unwrap_or(""));
        let f = |k: &str| o.get(k).and_then(|x| x.as_f64()).unwrap_or(0.0);
        let extra: Map<String, Value> = o.iter().filter(|(k, _)| !KNOWN.contains(&k.as_str())).map(|(k, v)| (k.clone(), v.clone())).collect();
        Some(UsageRow {
            ts: f("ts"),
            repo: s("repo", i),
            branch: s("branch", i),
            commit_hash: s("commitHash", i),
            model: o.get("model").and_then(|x| x.as_str()).map(|m| i.get(m)),
            input: f("inputTokens"),
            output: f("outputTokens"),
            cache_read: f("cacheReadTokens"),
            cache_creation: f("cacheCreationTokens"),
            account: s("account", i),
            cwd: o.get("cwd").and_then(|x| x.as_str()).map(|c| i.get(c)),
            extra: if extra.is_empty() { None } else { Some(Box::new(extra)) },
        })
    }

    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        m.insert("ts".into(), num(self.ts));
        m.insert("repo".into(), json!(&*self.repo));
        m.insert("branch".into(), json!(&*self.branch));
        m.insert("commitHash".into(), json!(&*self.commit_hash));
        m.insert("model".into(), self.model.as_ref().map(|x| json!(&**x)).unwrap_or(Value::Null));
        m.insert("inputTokens".into(), num(self.input));
        m.insert("outputTokens".into(), num(self.output));
        m.insert("cacheReadTokens".into(), num(self.cache_read));
        m.insert("cacheCreationTokens".into(), num(self.cache_creation));
        m.insert("account".into(), json!(&*self.account));
        if let Some(c) = &self.cwd {
            m.insert("cwd".into(), json!(&**c));
        }
        if let Some(e) = &self.extra {
            for (k, v) in e.iter() {
                m.insert(k.clone(), v.clone());
            }
        }
        Value::Object(m)
    }

    pub fn billable(&self) -> f64 {
        self.input + self.output + self.cache_read + self.cache_creation
    }
}

/// An entry measured on a response and not yet attributed to a session (recentUsage in dashboard.mjs).
#[derive(Clone, Debug)]
pub struct RecentUsage {
    pub ts: f64,
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_creation: f64,
    pub model: String,
    pub account: String,
    pub cwd: Option<String>,
    /// Who declared the cwd when it was not a Claude Code session: `topics` for the Topics engine (its header),
    /// whose requests no session hook sees and no Claude Code log records.
    pub via: Option<String>,
    pub claimed: bool,
}

pub const RECENT_USAGE_MAX: usize = 2000;

/// Reads the usage out of an SSE stream as it passes, without holding it (createUsageExtractor).
#[derive(Default)]
pub struct UsageExtractor {
    line: Vec<u8>,
    next_event: String,
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_creation: f64,
    pub model: String,
}

impl UsageExtractor {
    pub fn feed(&mut self, chunk: &[u8]) {
        for &b in chunk {
            if b == b'\n' {
                let line = std::mem::take(&mut self.line);
                self.on_line(String::from_utf8_lossy(&line).trim());
            } else {
                self.line.push(b);
            }
        }
    }

    fn on_line(&mut self, t: &str) {
        if let Some(ev) = t.strip_prefix("event:") {
            self.next_event = ev.trim().to_string();
        } else if let Some(data) = t.strip_prefix("data:") {
            if self.next_event.is_empty() {
                return;
            }
            if let Ok(d) = serde_json::from_str::<Value>(data.trim()) {
                let u = |v: &Value, k: &str| v.get(k).and_then(|x| x.as_f64()).unwrap_or(0.0);
                if self.next_event == "message_start" {
                    if let Some(m) = d.get("message") {
                        if let Some(us) = m.get("usage") {
                            self.input = u(us, "input_tokens");
                            self.cache_read = u(us, "cache_read_input_tokens");
                            self.cache_creation = u(us, "cache_creation_input_tokens");
                        }
                        if let Some(model) = m.get("model").and_then(|x| x.as_str()) {
                            if !model.is_empty() {
                                self.model = model.to_string();
                            }
                        }
                    }
                } else if self.next_event == "message_delta" {
                    if let Some(us) = d.get("usage") {
                        self.output = u(us, "output_tokens");
                        self.cache_read = self.cache_read.max(u(us, "cache_read_input_tokens"));
                        self.cache_creation = self.cache_creation.max(u(us, "cache_creation_input_tokens"));
                    }
                }
            }
            self.next_event.clear();
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Sample {
    pub ts: f64,
    pub u5h: f64,
    pub u7d: f64,
}

/// createUtilizationHistory: one point every `min_interval`, kept for `max_age`.
pub struct History {
    pub max_age: f64,
    pub min_interval: f64,
    pub map: HashMap<String, Vec<Sample>>,
}

impl History {
    pub fn new(max_age: f64, min_interval: f64) -> History {
        History { max_age, min_interval, map: HashMap::new() }
    }

    pub fn record(&mut self, fp: &str, u5h: f64, u7d: f64, ts: f64) {
        let arr = self.map.entry(fp.to_string()).or_default();
        let s = Sample { ts, u5h, u7d };
        match arr.last_mut() {
            Some(last) if ts - last.ts < self.min_interval => *last = s,
            _ => arr.push(s),
        }
        let cutoff = ts - self.max_age;
        arr.retain(|e| e.ts >= cutoff);
    }

    pub fn get(&self, fp: &str) -> &[Sample] {
        self.map.get(fp).map(|v| v.as_slice()).unwrap_or(&[])
    }

    pub fn load(&mut self, fp: &str, entries: Vec<Sample>, now: f64) {
        let cutoff = now - self.max_age;
        self.map.insert(fp.to_string(), entries.into_iter().filter(|e| e.ts >= cutoff).collect());
    }

    pub fn velocity(&self, fp: &str, now: f64) -> Option<f64> {
        let arr = self.map.get(fp)?;
        if arr.len() < 2 {
            return None;
        }
        let recent: Vec<&Sample> = arr.iter().filter(|e| e.ts >= now - 30.0 * 60_000.0).collect();
        if recent.len() < 2 {
            return None;
        }
        let (first, last) = (recent[0], recent[recent.len() - 1]);
        let hrs = (last.ts - first.ts) / 3_600_000.0;
        if hrs < 0.16 {
            return None;
        }
        Some((last.u5h - first.u5h) / hrs)
    }

    pub fn minutes_to_limit(&self, fp: &str, now: f64) -> Option<f64> {
        let arr = self.map.get(fp)?;
        if arr.len() < 2 {
            return None;
        }
        let v = self.velocity(fp, now)?;
        if v <= 0.0 {
            return None;
        }
        let remaining = 1.0 - arr[arr.len() - 1].u5h;
        if remaining <= 0.0 {
            return Some(0.0);
        }
        Some(super::acct::js_round(remaining / v * 60.0))
    }

    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        for (fp, arr) in &self.map {
            if !arr.is_empty() {
                out.insert(fp.clone(), Value::Array(arr.iter().map(sample_json).collect()));
            }
        }
        Value::Object(out)
    }
}

pub fn sample_json(s: &Sample) -> Value {
    json!({"ts": num(s.ts), "u5h": num(s.u5h), "u7d": num(s.u7d)})
}

pub fn samples_from(v: &Value) -> Vec<Sample> {
    v.as_array()
        .map(|a| {
            a.iter()
                .map(|e| Sample {
                    ts: e.get("ts").and_then(|x| x.as_f64()).unwrap_or(0.0),
                    u5h: e.get("u5h").and_then(|x| x.as_f64()).unwrap_or(0.0),
                    u7d: e.get("u7d").and_then(|x| x.as_f64()).unwrap_or(0.0),
                })
                .collect()
        })
        .unwrap_or_default()
}

const PRICING: [(&str, f64, f64); 11] = [
    ("claude-fable-5", 10.0, 50.0),
    ("claude-mythos-5", 10.0, 50.0),
    ("claude-opus-5", 5.0, 25.0),
    ("claude-opus-4-8", 5.0, 25.0),
    ("claude-opus-4-7", 5.0, 25.0),
    ("claude-opus-4-6", 5.0, 25.0),
    ("claude-opus-4-5", 5.0, 25.0),
    ("claude-sonnet-5", 3.0, 15.0),
    ("claude-sonnet-4-6", 3.0, 15.0),
    ("claude-sonnet-4-5", 3.0, 15.0),
    ("claude-haiku-4-5", 1.0, 5.0),
];

pub fn pricing_for(model: Option<&str>) -> (f64, f64) {
    let Some(m) = model.filter(|m| !m.is_empty()) else { return (5.0, 25.0) };
    let mut best: Option<(&str, f64, f64)> = None;
    for p in PRICING {
        if m.starts_with(p.0) && best.is_none_or(|b| p.0.len() > b.0.len()) {
            best = Some(p);
        }
    }
    best.map(|b| (b.1, b.2)).unwrap_or((5.0, 25.0))
}

pub fn list_cost_usd(r: &UsageRow) -> f64 {
    let (pi, po) = pricing_for(r.model.as_deref());
    r.input / 1e6 * pi + r.output / 1e6 * po + r.cache_read / 1e6 * pi * 0.1 + r.cache_creation / 1e6 * pi * 1.25
}

pub const ATTRIBUTION_BANDS: usize = 40;

/// attributionForWindow of lib.mjs.
pub fn attribution_for_window(records: &[&UsageRow], samples: &[Sample], from: f64, to: f64, five: bool) -> Value {
    let width = (to - from) / ATTRIBUTION_BANDS as f64;
    struct Band {
        tokens: f64,
        cost: f64,
        requests: f64,
        delta: Option<f64>,
    }
    let mut bands: Vec<Band> = (0..ATTRIBUTION_BANDS).map(|_| Band { tokens: 0.0, cost: 0.0, requests: 0.0, delta: None }).collect();
    let (mut tokens, mut cost, mut requests) = (0.0, 0.0, 0.0);
    let (mut bi, mut bo, mut br, mut bc) = (0.0, 0.0, 0.0, 0.0);
    let mut by_model: Map<String, Value> = Map::new();
    let mut by_model_n: Vec<(String, f64, f64, f64)> = Vec::new();
    let band_of = |ts: f64| (((ts - from) / width).floor().max(0.0) as usize).min(ATTRIBUTION_BANDS - 1);
    for r in records {
        if r.ts < from || r.ts > to {
            continue;
        }
        let tok = r.billable();
        let c = list_cost_usd(r);
        tokens += tok;
        cost += c;
        requests += 1.0;
        bi += r.input;
        bo += r.output;
        br += r.cache_read;
        bc += r.cache_creation;
        let key = r.model.as_deref().filter(|m| !m.is_empty()).unwrap_or("unknown").to_string();
        match by_model_n.iter_mut().find(|e| e.0 == key) {
            Some(e) => {
                e.1 += tok;
                e.2 += c;
                e.3 += 1.0;
            }
            None => by_model_n.push((key, tok, c, 1.0)),
        }
        let b = &mut bands[band_of(r.ts)];
        b.tokens += tok;
        b.cost += c;
        b.requests += 1.0;
    }
    for (k, t, c, n) in by_model_n {
        by_model.insert(k, json!({"tokens": num(t), "costUsd": num(c), "requests": num(n)}));
    }
    let mut in_window: Vec<&Sample> = samples.iter().filter(|s| s.ts >= from && s.ts <= to).collect();
    in_window.sort_by(|a, b| a.ts.partial_cmp(&b.ts).unwrap_or(std::cmp::Ordering::Equal));
    let val = |s: &Sample| if five { s.u5h } else { s.u7d };
    for w in in_window.windows(2) {
        let rise = (val(w[1]) - val(w[0])).max(0.0);
        let b = &mut bands[band_of(w[1].ts)];
        b.delta = Some(b.delta.unwrap_or(0.0) + rise);
    }
    let covered = bands.iter().filter(|b| b.delta.is_some()).count();
    let (mut mine, mut external) = (0.0, 0.0);
    for b in &bands {
        match b.delta {
            Some(d) if d != 0.0 => {
                if b.tokens > 0.0 {
                    mine += d
                } else {
                    external += d
                }
            }
            _ => {}
        }
    }
    let total = mine + external;
    let bands_json: Vec<Value> = bands
        .iter()
        .enumerate()
        .map(|(i, b)| {
            json!({
                "from": num(from + i as f64 * width), "to": num(from + (i + 1) as f64 * width),
                "myTokens": num(b.tokens), "myCostUsd": num(b.cost), "requests": num(b.requests),
                "deltaUtil": b.delta.map(num).unwrap_or(Value::Null),
            })
        })
        .collect();
    json!({
        "myTokens": num(tokens), "myCostUsd": num(cost), "requests": num(requests),
        "tokenBreakdown": {"inputTokens": num(bi), "outputTokens": num(bo), "cacheReadTokens": num(br), "cacheCreationTokens": num(bc)},
        "byModel": by_model,
        "bands": bands_json,
        "coverage": num(covered as f64 / ATTRIBUTION_BANDS as f64),
        "measuredRise": num(total),
        "externalShare": if total > 0.0 { num(external / total) } else { Value::Null },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extractor_reads_split_events() {
        let mut x = UsageExtractor::default();
        let s = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"model\":\"claude-opus-5\",\"usage\":{\"input_tokens\":8,\"cache_read_input_tokens\":3}}}\n\nevent: message_delta\ndata: {\"usage\":{\"output_tokens\":5}}\n\n";
        let (a, b) = s.as_bytes().split_at(37);
        x.feed(a);
        x.feed(b);
        assert_eq!((x.input, x.output, x.cache_read, x.model.as_str()), (8.0, 5.0, 3.0, "claude-opus-5"));
    }

    #[test]
    fn pricing_takes_the_longest_prefix() {
        assert_eq!(pricing_for(Some("claude-sonnet-4-6-20260101")), (3.0, 15.0));
        assert_eq!(pricing_for(Some("claude-haiku-5-5")), (5.0, 25.0));
        assert_eq!(pricing_for(None), (5.0, 25.0));
    }

    #[test]
    fn history_merges_close_points() {
        let mut h = History::new(86_400_000.0, 120_000.0);
        h.record("f", 0.1, 0.1, 1_000_000.0);
        h.record("f", 0.2, 0.1, 1_060_000.0);
        h.record("f", 0.3, 0.1, 1_300_000.0);
        assert_eq!(h.get("f").len(), 2);
        assert_eq!(h.get("f")[0].u5h, 0.2);
    }

    #[test]
    fn row_roundtrip_keeps_unknown_keys() {
        let mut i = Interner::default();
        let v = json!({"ts": 1, "repo": "r", "branch": "b", "commitHash": "c", "model": "m", "inputTokens": 1, "outputTokens": 2, "cacheReadTokens": 0, "cacheCreationTokens": 0, "account": "a", "x": 5});
        let r = UsageRow::from_json(&v, &mut i).unwrap();
        assert_eq!(r.to_json(), v);
    }
}
