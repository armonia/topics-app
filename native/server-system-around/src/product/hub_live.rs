//! Live hub data on the WebSocket (`server/lib/hub-live.ts`): one reader asks
//! the hub and pushes a `hub:live` frame only when the answer changed. The
//! timer belongs to the host: it calls `tick` while a window is connected.

use std::sync::Mutex;

use serde_json::{json, Map, Value};
use topics_server_core::js::stringify;

use super::js;
use super::ports::HubHost;

pub const HUB_LIVE_INTERVAL_MS: i64 = 15_000;
pub const HUB_LIVE_TIMEOUT_MS: u64 = 8_000;

/// The hub path each topic reads, under `/api/`.
pub fn hub_path(topic: &str) -> &str {
    match topic {
        "automations" => "automations/summary",
        "projects" => "live",
        other => other,
    }
}

/// Topics read once every N ticks instead of every tick.
pub fn every(topic: &str) -> u64 {
    match topic {
        "services" | "pc" => 4,
        _ => 1,
    }
}

const PROJECT_FIELDS: [&str; 14] =
    ["name", "title", "what", "state", "why", "brake", "waitUntil", "budgetPct", "priority", "total", "claude", "codex", "muse", "dirMissing"];
const AGENTS_LISTED: usize = 12;
const IN_TOPICS_TAB: &str = "tab Topics"; // allow-italian: the hub's wire value
const DAY_MS: f64 = 86_400_000.0;

fn number<'a>(v: &'a Value, key: &str) -> Option<f64> {
    v.get(key).and_then(Value::as_f64)
}

/// A time to the minute.
fn minute(v: Option<&Value>) -> Option<f64> {
    v.and_then(Value::as_f64).map(|n| (n / 60_000.0).floor() * 60_000.0)
}

/// A count to two significant digits.
fn two_digits(n: f64) -> f64 {
    if !n.is_finite() || n <= 0.0 {
        return 0.0;
    }
    let scale = 10f64.powf((n.log10().floor() - 1.0).max(0.0));
    js::round(n / scale) * scale
}

fn text<'a>(v: Option<&'a Value>) -> Option<&'a str> {
    v.and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn open_of(v: Option<&Value>) -> Value {
    let Some(o) = v else { return Value::Null };
    match o.get("url").and_then(Value::as_str) {
        Some(url) if ["http://", "https://", "claude://"].iter().any(|p| url.starts_with(p)) => {
            json!({ "url": url, "via": o.get("via").and_then(Value::as_str).unwrap_or("") })
        }
        _ => Value::Null,
    }
}

fn shape_agents(data: Option<&Value>) -> Option<Value> {
    let a = data?;
    let count = number(a, "count").filter(|c| *c > 0.0)?;
    let list: Vec<&Value> =
        a.get("list").and_then(Value::as_array).into_iter().flatten().filter(|g| g.is_object() || g.is_array()).collect();
    let used = |g: &Value, key: &str| g.get("use").and_then(|u| u.get(key)).and_then(Value::as_f64);
    let models: Vec<Value> = a
        .get("models")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|m| {
            let n = m.get("n").filter(|n| n.is_number())?;
            Some(json!({ "provider": text(m.get("provider")).unwrap_or(""), "model": text(m.get("model")).unwrap_or(""), "n": n }))
        })
        .collect();
    let tokens: f64 = list.iter().filter_map(|g| used(g, "hourTokens")).sum();
    let agents: Vec<Value> = list
        .iter()
        .take(AGENTS_LISTED)
        .map(|g| {
            json!({
                "provider": text(g.get("provider")).unwrap_or(""),
                "model": text(g.get("model")).unwrap_or(""),
                "kind": text(g.get("kind")).unwrap_or(""),
                "depth": g.get("depth").filter(|d| d.is_number()).cloned().unwrap_or_else(|| 0.into()),
                "title": text(g.get("work")).or_else(|| text(g.get("title"))).unwrap_or(""),
                "startedAt": minute(g.get("startedAt")).map(js::num),
                "lastActivity": minute(g.get("lastActivity")).map(js::num),
                "tokens": js::num(two_digits(used(g, "tokens").unwrap_or(0.0))),
                "pct": used(g, "pct").map(|p| js::num(js::round(p * 10.0) / 10.0)).unwrap_or_else(|| 0.into()),
                "open": open_of(g.get("open")),
            })
        })
        .collect();
    Some(json!({
        "count": js::num(count),
        "models": models,
        "opus": a.get("opus").filter(|o| o.is_number()).cloned().unwrap_or_else(|| 0.into()),
        "opusMs": js::num(minute(a.get("opusMs")).unwrap_or(0.0)),
        "hourTokens": js::num(two_digits(tokens)),
        "list": agents,
    }))
}

/// Agents the hub sees at work outside Topics.
pub fn agents_outside_topics(list: &[Value]) -> usize {
    list.iter()
        .filter_map(|p| p.get("agents")?.get("list")?.as_array())
        .flatten()
        .filter(|a| (a.is_object() || a.is_array()) && a.get("open").and_then(|o| o.get("via")).and_then(Value::as_str) != Some(IN_TOPICS_TAB))
        .count()
}

fn pick_live_projects(data: &Value) -> Value {
    let Some(list) = data.get("projects").and_then(Value::as_array) else { return json!({ "projects": [] }) };
    let projects: Vec<Value> = list
        .iter()
        .filter(|p| p.is_object() || p.is_array())
        .map(|row| {
            let mut out: Map<String, Value> = PROJECT_FIELDS.iter().filter_map(|k| Some((k.to_string(), row.get(*k)?.clone()))).collect();
            if let Some(seen) = row.get("lastSeen") {
                if let Some(at) = minute(seen.get("at")) {
                    out.insert("lastSeen".into(), json!({ "at": js::num(at), "provider": text(seen.get("provider")).unwrap_or("") }));
                }
            }
            if let Some(agents) = shape_agents(row.get("agents")) {
                out.insert("agents".into(), agents);
            }
            Value::Object(out)
        })
        .collect();
    json!({ "projects": projects, "agentsOutside": agents_outside_topics(list) })
}

/// The forecast without what moves on every read.
fn pick_forecast(data: &Value, now_ms: i64) -> Value {
    let at = number(data, "at").unwrap_or(now_ms as f64);
    let providers: Vec<Value> = data
        .get("providers")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|p| p.is_object() || p.is_array())
        .map(|row| {
            let out = number(row, "runsOutAt");
            let mut picked = Map::new();
            for key in ["id", "status", "level", "right", "sub"] {
                match row.get(key) {
                    Some(v) if key != "level" || !v.is_null() => picked.insert(key.into(), v.clone()),
                    _ if key == "level" => picked.insert(key.into(), 0.into()),
                    _ => None,
                };
            }
            picked.insert("soon".into(), out.is_some_and(|o| o - at < DAY_MS).into());
            Value::Object(picked)
        })
        .collect();
    json!({ "providers": providers })
}

fn pick_pc(data: &Value) -> Value {
    json!({ "pc": data.get("pc").and_then(Value::as_str) })
}

struct Last {
    body: Option<String>,
    error: Option<String>,
    entry: Map<String, Value>,
}

struct State {
    last: Vec<(String, Last)>,
    last_tick_at: Option<i64>,
    ticks: u64,
}

pub struct HubLive<H: HubHost> {
    pub host: H,
    /// `HUB_LIVE_TOPICS` (shared/hub-live.ts).
    topics: Vec<String>,
    state: Mutex<State>,
    flight: tokio::sync::Mutex<()>,
}

impl<H: HubHost> HubLive<H> {
    pub fn new(host: H, topics: Vec<String>) -> Self {
        HubLive { host, topics, state: Mutex::new(State { last: Vec::new(), last_tick_at: None, ticks: 0 }), flight: Default::default() }
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    async fn read_topic(&self, base: &str, topic: &str) -> Result<String, String> {
        let path = hub_path(topic);
        let unreachable = |e: String| format!("hub not reachable: {e}");
        let response = self.host.get(&format!("{base}/api/{path}"), HUB_LIVE_TIMEOUT_MS).await.map_err(unreachable)?;
        if !(200..300).contains(&response.status) {
            return Err(format!("hub answered {} on /api/{path}", response.status));
        }
        let parsed: Value = serde_json::from_str(&response.body).map_err(|e| unreachable(e.to_string()))?;
        if topic == "attesa" {
            if let Some(items) = self.host.ingest_waiting(parsed.get("items").and_then(Value::as_array)) {
                let mut body = parsed.as_object().cloned().unwrap_or_default();
                body.insert("items".into(), items);
                return Ok(stringify(&Value::Object(body)));
            }
        }
        Ok(match topic {
            "projects" => stringify(&pick_live_projects(&parsed)),
            "forecast" => stringify(&pick_forecast(&parsed, self.host.now_ms())),
            "pc" => stringify(&pick_pc(&parsed)),
            _ => response.body,
        })
    }

    async fn run_tick(&self, all: bool) {
        let Some(base) = self.host.base().filter(|b| !b.is_empty()) else { return };
        let due: Vec<String> = {
            let mut state = self.state();
            state.last_tick_at = Some(self.host.now_ms());
            let tick = state.ticks;
            state.ticks += 1;
            self.topics
                .iter()
                .filter(|topic| {
                    let n = every(topic);
                    let previous = state.last.iter().find(|(t, _)| t == *topic);
                    all || n <= 1 || previous.is_none_or(|(_, l)| l.error.is_some()) || tick % n == 0
                })
                .cloned()
                .collect()
        };
        let read = futures_util::future::join_all(due.iter().map(|t| self.read_topic(&base, t))).await;
        let mut results: Vec<(String, Result<String, String>)> = due.iter().cloned().zip(read).collect();
        // A hub that answers none of the topics read is down for the skipped ones too.
        let down = if !results.is_empty() && results.iter().all(|(_, r)| r.is_err()) {
            results.first().and_then(|(_, r)| r.clone().err())
        } else {
            None
        };
        let mut frames = Vec::new();
        {
            let mut state = self.state();
            if let Some(down) = &down {
                for t in &self.topics {
                    if !due.contains(t) && state.last.iter().any(|(k, _)| k == t) {
                        results.push((t.clone(), Err(down.clone())));
                    }
                }
            }
            for (topic, result) in results {
                let index = state.last.iter().position(|(t, _)| *t == topic);
                let at = self.host.now_ms();
                let mut entry = Map::new();
                let mut frame = Map::new();
                frame.insert("type".into(), "hub:live".into());
                frame.insert("topic".into(), topic.clone().into());
                let next = match result {
                    Ok(body) => {
                        if let Some((_, previous)) = index.and_then(|i| state.last.get_mut(i)) {
                            if previous.body.as_deref() == Some(&body) {
                                previous.entry.insert("at".into(), at.into());
                                continue;
                            }
                        }
                        let data: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                        entry.insert("data".into(), data.clone());
                        frame.insert("data".into(), data);
                        Last { body: Some(body), error: None, entry }
                    }
                    Err(error) => {
                        if index.and_then(|i| state.last.get(i)).is_some_and(|(_, l)| l.error.as_deref() == Some(&error)) {
                            continue;
                        }
                        // The last good numbers are dropped.
                        entry.insert("error".into(), error.clone().into());
                        frame.insert("error".into(), error.clone().into());
                        if down.is_some() {
                            frame.insert("down".into(), true.into());
                        }
                        Last { body: None, error: Some(error), entry }
                    }
                };
                let mut next = next;
                next.entry.insert("at".into(), at.into());
                frame.insert("at".into(), at.into());
                match index {
                    Some(i) => state.last[i].1 = next,
                    None => state.last.push((topic, next)),
                }
                frames.push(Value::Object(frame));
            }
        }
        for frame in frames {
            self.host.broadcast(frame);
        }
    }

    /// One read of the topics due; callers that arrive while one runs share it.
    pub async fn tick(&self) {
        match self.flight.try_lock() {
            Ok(_guard) => self.run_tick(false).await,
            Err(_) => drop(self.flight.lock().await),
        }
    }

    /// A read of every topic that starts after the caller's write.
    pub async fn refresh(&self) {
        let _guard = self.flight.lock().await;
        self.run_tick(true).await;
    }

    /// The last known state per topic, refreshed first if older than a tick or
    /// if a topic was unreadable last time.
    pub async fn snapshot(&self) -> Value {
        let stale = {
            let state = self.state();
            state.last_tick_at.is_none_or(|at| self.host.now_ms() - at >= HUB_LIVE_INTERVAL_MS) || state.last.iter().any(|(_, l)| l.error.is_some())
        };
        if stale {
            self.tick().await;
        }
        Value::Object(self.state().last.iter().map(|(t, l)| (t.clone(), Value::Object(l.entry.clone()))).collect())
    }
}

#[cfg(test)]
mod frame_tests {
    use super::*;
    use crate::product::ports::HubResponse;

    #[derive(Default)]
    struct Host(Mutex<Vec<Value>>);

    impl HubHost for Host {
        fn base(&self) -> Option<String> {
            Some("http://hub".into())
        }
        async fn get(&self, _: &str, _: u64) -> Result<HubResponse, String> {
            Ok(HubResponse { status: 200, body: r#"{"items":[1]}"#.into() })
        }
        fn broadcast(&self, frame: Value) {
            self.0.lock().unwrap().push(frame);
        }
        fn now_ms(&self) -> i64 {
            7
        }
        fn ingest_waiting(&self, _: Option<&Vec<Value>>) -> Option<Value> {
            None
        }
    }

    #[tokio::test]
    async fn a_reading_of_the_hub_is_broadcast_when_it_changes() {
        let feed = HubLive::new(Host::default(), vec!["alerts".to_string()]);
        feed.refresh().await;
        feed.refresh().await;
        let sent = feed.host.0.lock().unwrap().clone();
        assert_eq!(sent.len(), 1, "an unchanged body says nothing: {sent:?}");
        assert_eq!((sent[0]["type"].as_str(), sent[0]["topic"].as_str()), (Some("hub:live"), Some("alerts")));
        assert_eq!(sent[0]["data"]["items"], serde_json::json!([1]));
    }
}
