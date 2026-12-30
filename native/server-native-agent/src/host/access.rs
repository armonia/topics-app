//! `ports` of the access and MCP parts: the provider hold, atomic writes, the
//! `security` command, the model ids and the machine's MCP configuration.

use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Map, Value};
use topics_server_shared::server::provider_hold::{HoldRequest, ProviderHolds as SharedHolds};
use topics_server_shared::shared::provider_hold::PlanUsageWindow;

use super::facts;
use crate::ports::{
    AtomicFiles, ClaudeModels, HoldView, McpChildEnv, McpInheritance, ProviderHold, ProviderHolds, ProviderMemo, ResolvedMcpFleet, SecurityCli,
    SecurityOutput,
};

/// The server's memo of `lib/provider-hold.ts`, looked up at each call.
pub type SharedMemo = Box<dyn Fn() -> Option<Arc<SharedHolds>> + Send + Sync>;

/// The `claude` key of the provider hold and plan usage, as the native agent
/// sets and reads it. With the server's memo there is one wall for every clock
/// of the server; without it (tests, drivers) a memo of its own, in memory.
#[derive(Default)]
pub struct Holds {
    own: Mutex<Memo>,
    shared: Option<SharedMemo>,
}

#[derive(Default)]
struct Memo {
    hold: Option<ProviderHold>,
    usage: Option<(Value, i64)>,
    last_answer_ms: i64,
}

impl Holds {
    pub fn over(shared: SharedMemo) -> Self {
        Self { own: Mutex::default(), shared: Some(shared) }
    }

    fn memo(&self) -> std::sync::MutexGuard<'_, Memo> {
        crate::lock(&self.own)
    }

    fn shared(&self) -> Option<Arc<SharedHolds>> {
        self.shared.as_ref().and_then(|find| find())
    }

    pub fn current(&self, now_ms: i64) -> Option<ProviderHold> {
        if let Some(shared) = self.shared() {
            return shared.provider_hold(now_ms as f64, None).map(|h| ProviderHold {
                until_ms: h.until_ms as i64,
                window: h.window,
                reason: h.reason,
                since_ms: h.since_ms as i64,
                provider: None,
            });
        }
        let mut memo = self.memo();
        if memo.hold.as_ref().is_some_and(|h| h.until_ms <= now_ms) {
            memo.hold = None;
        }
        memo.hold.clone()
    }

    /// `setProviderHold`: a hold already longer stays.
    pub fn set(&self, until_ms: i64, window: &str, reason: &str, now_ms: i64) {
        if let Some(shared) = self.shared() {
            shared.set_provider_hold(HoldRequest { until_ms: until_ms as f64, window, reason, provider: None }, now_ms as f64);
            return;
        }
        if self.current(now_ms).is_some_and(|h| h.until_ms >= until_ms) {
            return;
        }
        self.memo().hold = Some(ProviderHold { until_ms, window: window.into(), reason: reason.into(), since_ms: now_ms, provider: None });
    }

    pub fn clear(&self) {
        match self.shared() {
            Some(shared) => shared.clear_provider_hold(None),
            None => self.memo().hold = None,
        }
    }

    pub fn lift_api_down(&self, at_ms: i64) {
        if let Some(shared) = self.shared() {
            return shared.lift_api_down_hold(at_ms as f64);
        }
        let mut memo = self.memo();
        memo.last_answer_ms = at_ms;
        if memo.hold.as_ref().is_some_and(|h| h.window == "api-down") {
            memo.hold = None;
        }
    }

    pub fn last_api_answer(&self) -> i64 {
        match self.shared() {
            Some(shared) => shared.last_api_answer_ms() as i64,
            None => self.memo().last_answer_ms,
        }
    }

    /// `usage` is `{fiveHour, sevenDay}`; a window that cannot be read is none.
    pub fn record_usage(&self, usage: Value, at_ms: i64) {
        if let Some(shared) = self.shared() {
            let window = |key: &str| serde_json::from_value::<PlanUsageWindow>(usage[key].clone()).ok();
            shared.record_plan_usage(window("fiveHour"), window("sevenDay"), at_ms as f64);
            return;
        }
        self.memo().usage = Some((usage, at_ms));
    }

    /// The last plan reading and when it was taken.
    pub fn usage(&self) -> Option<(Value, i64)> {
        if let Some(shared) = self.shared() {
            let read = shared.plan_usage(shared.now())?;
            let at = read.observed_at_ms as i64;
            return Some((json!({ "fiveHour": read.five_hour, "sevenDay": read.seven_day }), at));
        }
        self.memo().usage.clone()
    }
}

impl ProviderHolds for Holds {
    fn provider_hold(&self, now_ms: i64) -> Option<HoldView> {
        self.current(now_ms).map(|h| HoldView { window: h.window, until_ms: h.until_ms as f64, since_ms: h.since_ms as f64 })
    }
    fn set_provider_hold(&self, until_ms: f64, window: &str, reason: &str, now_ms: i64) {
        self.set(until_ms as i64, window, reason, now_ms);
    }
    fn clear_provider_hold(&self) {
        self.clear();
    }
    fn record_plan_usage(&self, usage: &Value, now_ms: i64) {
        self.record_usage(usage.clone(), now_ms);
    }
}

impl ProviderMemo for Holds {
    fn provider_hold(&self, now_ms: i64) -> Option<ProviderHold> {
        self.current(now_ms)
    }
    fn set_provider_hold(&self, until_ms: i64, window: &str, reason: &str, now_ms: i64) {
        self.set(until_ms, window, reason, now_ms);
    }
    fn clear_provider_hold(&self) {
        self.clear();
    }
    fn plan_usage_observed_at(&self) -> Option<i64> {
        self.usage().map(|(_, at)| at)
    }
    fn record_plan_usage(&self, usage: Value, at_ms: i64) {
        self.record_usage(usage, at_ms);
    }
    fn last_api_answer_ms(&self) -> i64 {
        self.last_api_answer()
    }
    fn lift_api_down_hold(&self, at_ms: i64) {
        self.lift_api_down(at_ms);
    }
}

pub struct Files;

impl AtomicFiles for Files {
    fn write(&self, path: &Path, data: &[u8], mode: u32) -> std::io::Result<()> {
        topics_server_shared::server::atomic_write::write_file_atomic(path, data, Some(mode))
    }
}

pub struct Security;

const SECURITY_DEADLINE: Duration = Duration::from_secs(5);

fn output(out: std::process::Output) -> SecurityOutput {
    SecurityOutput {
        status: out.status.code(),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    }
}

impl Security {
    fn blocking(args: &[String], input: Option<&str>) -> SecurityOutput {
        let stdin = if input.is_some() { Stdio::piped() } else { Stdio::null() };
        let spawned = std::process::Command::new("security").args(args).stdin(stdin).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn();
        let Ok(mut child) = spawned else { return SecurityOutput::default() };
        // A few KB at most, which the pipe holds without a reader.
        if let (Some(input), Some(mut pipe)) = (input, child.stdin.take()) {
            let _ = std::io::Write::write_all(&mut pipe, input.as_bytes());
        }
        let deadline = std::time::Instant::now() + SECURITY_DEADLINE;
        loop {
            match child.try_wait() {
                Ok(Some(_)) => return child.wait_with_output().map(output).unwrap_or_default(),
                Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return SecurityOutput::default();
                }
            }
        }
    }
}

#[async_trait::async_trait]
impl SecurityCli for Security {
    fn run_sync(&self, args: &[String]) -> SecurityOutput {
        Self::blocking(args, None)
    }

    fn run_sync_with_input(&self, args: &[String], input: &str) -> SecurityOutput {
        Self::blocking(args, Some(input))
    }

    async fn run(&self, args: &[String]) -> SecurityOutput {
        let ran = tokio::process::Command::new("security").args(args).stdin(Stdio::null()).kill_on_drop(true).output();
        match tokio::time::timeout(SECURITY_DEADLINE, ran).await {
            Ok(Ok(out)) => output(out),
            _ => SecurityOutput::default(),
        }
    }
}

/// `CLAUDE_NEWEST` of `shared/claude-model-id.ts`.
pub fn newest_tested(family: &str) -> Option<&'static str> {
    match family {
        "opus" => Some("claude-opus-5-6"),
        "sonnet" => Some("claude-sonnet-5-6"),
        "haiku" => Some("claude-haiku-5-5"),
        "fable" => Some("claude-fable-5-2"),
        _ => None,
    }
}

pub struct Models;

impl ClaudeModels for Models {
    fn parse(&self, id: &str) -> Option<(String, u32)> {
        topics_server_tasks::pure::claude_model_id::parse_claude_model_id(id).map(|m| (m.family.as_str().to_string(), m.rank))
    }
    fn newest_tested(&self, family: &str) -> Option<String> {
        newest_tested(family).map(str::to_string)
    }
}

/// `resolveInheritedMcp` (`providers/mcp-inheritance.ts`).
pub struct Inheritance;

fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

fn csv(name: &str) -> Vec<String> {
    var(name).unwrap_or_default().split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect()
}

/// A stdio server that downloads itself at every spawn.
fn cold_boot(def: &Value) -> bool {
    if def["type"].as_str().is_some_and(|t| !t.is_empty() && t != "stdio") {
        return false;
    }
    let command = def["command"].as_str().unwrap_or("").rsplit('/').next().unwrap_or("");
    let args: Vec<&str> = def["args"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    let runner = matches!(command, "npx" | "bunx" | "pnpx") || (command == "npm" && args.contains(&"exec"));
    runner && args.iter().any(|a| *a == "-y" || *a == "--yes")
}

impl Inheritance {
    fn gateway_configured(&self) -> bool {
        let gateway = gateway_settings();
        let some = |key: &str| gateway[key].as_str().is_some_and(|s| !s.is_empty());
        gateway["children"].as_array().is_some_and(|c| !c.is_empty()) || some("skillsDir") || some("distilledDir")
    }
}

/// `readGatewaySettings`, the three fields asked here.
fn gateway_settings() -> Value {
    let path = topics_server_core::dirs::app_data_dir().join("mcp-gateway.json");
    let raw: Value = std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null);
    let children: Vec<Value> = raw["children"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|c| c["name"].as_str().is_some_and(|n| !n.is_empty()))
        .cloned()
        .collect();
    json!({ "children": children, "skillsDir": raw["skillsDir"], "distilledDir": raw["distilledDir"] })
}

impl McpInheritance for Inheritance {
    fn resolve(&self) -> ResolvedMcpFleet {
        let path = var("TOPICS_MCP_CONFIG_FILE").or_else(|| var("HOME").map(|h| format!("{h}/.claude.json")));
        let none = |source: Option<String>| ResolvedMcpFleet { servers: None, excluded: Vec::new(), source };
        if var("TOPICS_SESSION_MCP_INHERIT_ALL").as_deref() == Some("1") {
            return none(path);
        }
        let Some(path) = path else { return none(None) };
        // Unreadable: nothing is scoped, as Bun answers.
        let Some(parsed) = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else { return none(Some(path)) };
        let global: Map<String, Value> = parsed["mcpServers"].as_object().cloned().unwrap_or_default();
        let allow = csv("TOPICS_SESSION_MCP_ALLOW");
        let mut deny = csv("TOPICS_SESSION_MCP_DENY");
        deny.push("chrome-devtools".into());
        deny.extend(facts::agent_tools().parked_mcp);
        let cold_ok = var("TOPICS_SESSION_MCP_COLDBOOT_OK").as_deref() == Some("1");
        let mut servers = Map::new();
        let mut excluded = Vec::new();
        for (name, def) in global {
            if name == "topics" || name == "topics-board" || (name == "gateway" && self.gateway_configured()) {
                continue;
            }
            if !allow.is_empty() {
                if allow.contains(&name) {
                    servers.insert(name, def);
                } else {
                    excluded.push((name, "not in TOPICS_SESSION_MCP_ALLOW".to_string()));
                }
            } else if deny.contains(&name) {
                excluded.push((name, "in the exclusion list (TOPICS_SESSION_MCP_DENY)".to_string()));
            } else if !cold_ok && cold_boot(&def) {
                excluded.push((name, "restarts on every spawn and invalidates the prompt cache (TOPICS_SESSION_MCP_COLDBOOT_OK=1 keeps it)".to_string()));
            } else {
                servers.insert(name, def);
            }
        }
        ResolvedMcpFleet { servers: Some(servers), excluded, source: Some(path) }
    }
}

/// `withoutGatewayToken()`.
pub struct ChildEnv;

impl McpChildEnv for ChildEnv {
    fn vars(&self) -> Vec<(std::ffi::OsString, std::ffi::OsString)> {
        std::env::vars_os().filter(|(k, _)| k != "GATEWAY_TOKEN" && k != "TOPICS_SECRET_AGE_IDENTITY").collect()
    }
}
