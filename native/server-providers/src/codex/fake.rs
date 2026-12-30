//! A [`CodexHost`] built from JSON, for the tests and the parity driver.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{Map, Value};

use super::ports::*;
use super::title::TitleState;
use super::util::days_from_civil;
use crate::api::{ChatMessage, ProviderUsage, UserInputSchema};

/// Every answer comes from `spec`; what is asked of the host is kept in `calls`.
#[derive(Clone, Default)]
pub struct FakeHost {
    pub spec: Value,
    pub calls: Arc<Mutex<Vec<String>>>,
}

impl FakeHost {
    pub fn new(spec: Value) -> Self {
        Self { spec, calls: Arc::default() }
    }

    fn call(&self, call: String) {
        self.calls.lock().unwrap_or_else(|p| p.into_inner()).push(call);
    }

    pub fn called(&self) -> Vec<String> {
        self.calls.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    fn text(&self, key: &str) -> Option<String> {
        self.spec[key].as_str().map(str::to_string)
    }
}

struct FakeDeadline(Option<tokio::task::JoinHandle<()>>);

impl CodexTurnDeadline for FakeDeadline {
    fn note_activity(&self) {}
}

impl Drop for FakeDeadline {
    fn drop(&mut self) {
        if let Some(task) = &self.0 {
            task.abort();
        }
    }
}

#[async_trait]
impl CodexHost for FakeHost {
    fn env(&self, key: &str) -> Option<String> {
        self.spec["env"][key].as_str().map(str::to_string)
    }

    fn resolve_bin(&self, spec: &BinSpec) -> Option<String> {
        self.env(spec.env_var)
    }

    async fn probe_binary(&self, path: &str) -> BinaryProbe {
        BinaryProbe { available: true, path: Some(path.to_string()), version: self.text("version") }
    }

    fn egress_env(&self) -> Vec<(String, String)> {
        Vec::new()
    }

    fn is_global_orchestrator(&self, _session_key: &str) -> bool {
        self.spec["orchestrator"] == true
    }

    fn is_eligible_global_orchestrator(&self, _session_key: &str) -> bool {
        self.spec["eligible"] == true
    }

    fn mcp_bridge(&self, session_key: &str, profile: Option<&str>) -> Option<McpBridge> {
        self.call(format!("bridge {session_key} {}", profile.unwrap_or("-")));
        let bridge = &self.spec["bridge"];
        Some(McpBridge {
            command: bridge["command"].as_str()?.to_string(),
            args: bridge["args"].as_array()?.iter().filter_map(|a| a.as_str().map(str::to_string)).collect(),
        })
    }

    fn topic_workspace(&self, _session_key: &str) -> Option<String> {
        self.text("workspace")
    }

    fn reasoning_effort(&self, topic_override: Option<&str>) -> Option<String> {
        topic_override.map(str::to_string).or_else(|| self.text("effort"))
    }

    fn apply_job_quota(&self, _session_key: &str, _env: &mut Vec<(String, String)>) -> Option<u32> {
        None
    }

    fn demote_agent_cli(&self, session_key: &str, _workspace: &str, _pid: u32) {
        self.call(format!("demote {session_key}"));
    }

    fn arm_turn_timeout(&self, _session_key: &str, on_expired: Box<dyn FnOnce() + Send>) -> Box<dyn CodexTurnDeadline> {
        let task = self.spec["timeoutMs"].as_u64().map(|ms| {
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(ms)).await;
                on_expired();
            })
        });
        Box::new(FakeDeadline(task))
    }

    fn is_spawned_child_session(&self, _session_key: &str) -> bool {
        self.spec["spawnedChild"] == true
    }

    /// The real detector; no script carries card approvals to clean.
    fn detect_user_input(&self, name: &str, input: Option<&Map<String, Value>>) -> Option<UserInputSchema> {
        struct NoIds;
        impl crate::openai::ports::ApproveTaskIds for NoIds {
            fn clean(&self, _: &Value) -> Vec<String> {
                Vec::new()
            }
        }
        let input = input.map_or(Value::Null, |m| Value::Object(m.clone()));
        crate::openai::ask_user::detect_user_input_request(name, &input, &NoIds)
    }

    fn fresh_session_preamble(&self, _session_key: &str, history: &[ChatMessage]) -> String {
        if history.is_empty() {
            String::new()
        } else {
            self.text("preamble").unwrap_or_default()
        }
    }

    fn context_tokens(&self, usage: &ProviderUsage) -> f64 {
        let n = |v: Option<f64>| v.filter(|v| *v > 0.0).unwrap_or(0.0);
        n(usage.input_tokens) + n(usage.cache_read) + n(usage.cache_creation)
    }

    fn fork_origin(&self, session_key: &str) -> Option<ForkOrigin> {
        if self.called().contains(&format!("consumeFork {session_key}")) {
            return None;
        }
        let fork = &self.spec["fork"];
        Some(ForkOrigin {
            runtime: fork["runtime"].as_str()?.to_string(),
            parent_ref: fork["parentRef"].as_str().map(str::to_string),
            parent_at: fork["parentAt"].as_str().map(str::to_string),
        })
    }

    async fn consume_fork(&self, session_key: &str) {
        self.call(format!("consumeFork {session_key}"));
    }

    /// The test machine runs in UTC.
    fn local_wall_to_ms(&self, year: i64, month: u32, day: u32, hour: u32, minute: u32) -> Option<i64> {
        Some((days_from_civil(year, i64::from(month), i64::from(day)) * 1440 + i64::from(hour) * 60 + i64::from(minute)) * 60_000)
    }

    fn provider_hold(&self, _now_ms: i64, key: &str) -> Option<ProviderHold> {
        let hold = &self.spec["hold"];
        if !hold.is_object() || self.called().contains(&format!("clearHold {key}")) {
            return None;
        }
        Some(ProviderHold { window: hold["window"].as_str().map(str::to_string), since_ms: hold["sinceMs"].as_i64() })
    }

    fn clear_provider_hold(&self, key: &str) {
        self.call(format!("clearHold {key}"));
    }

    fn quota_readings(&self) -> Option<Vec<QuotaReading>> {
        let sample = |v: &Value| Some(QuotaSample { pct: v["pct"].as_f64()?, t: v["t"].as_f64()? });
        Some(
            self.spec["readings"]
                .as_array()?
                .iter()
                .map(|r| QuotaReading { provider: r["provider"].as_str().unwrap_or("").to_string(), week: sample(&r["week"]), five_h: sample(&r["fiveH"]) })
                .collect(),
        )
    }

    fn owning_project(&self, cwd: &str, candidates: &[String]) -> Option<String> {
        candidates.iter().filter(|p| cwd == p.as_str() || cwd.starts_with(&format!("{p}/"))).max_by_key(|p| p.len()).cloned()
    }

    fn scan_title(&self, path: &str, scan: &(dyn Fn(&mut TitleState, &[&str]) + Sync)) -> Option<TitleState> {
        let bytes = std::fs::read(path).ok()?;
        let text = String::from_utf8_lossy(&bytes);
        let lines: Vec<&str> = text.split('\n').collect();
        let mut state = TitleState::default();
        scan(&mut state, &lines);
        Some(state)
    }
}
