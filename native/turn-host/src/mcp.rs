//! MCP calls of the native runtime. The machine's MCP servers stay in the
//! Topics server: a tool named `mcp__<server>__<tool>` is called with
//! `POST <server.baseUrl>/api/mcp/call`, body `{ name, input, sessionKey }`,
//! answer `{ result: { content, isError? }, specs? }`. Port of `callServerMcp`
//! (`turn-host.ts`) and of the filter a sub-agent's profile puts on the tool
//! list (`toolAllowedByPolicy`, `subagent-tool-policy.ts`).
//!
//! Only a request that never left (connection refused) or a 502/503 from a
//! server not yet ready is sent again: a restart can land while the server
//! runs the tool, and a blind retry would run a send or a post twice. Any
//! other failure answers "outcome unknown" and the model decides. A Stop ends
//! the wait.
//!
//! Not ported: `tool_search` and the deferral of MCP schemas (`tool-deferral.ts`):
//! every MCP tool of the spec is offered with its full schema.

use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tokio::sync::watch;

const DEFAULT_WAIT_MS: u64 = 10 * 60_000;
const SUBAGENT_TOOLS: &[&str] = &["spawn_agent", "send_to_agent", "read_agent", "list_agents", "stop_agent"];
const CHILD_FORBIDDEN: &str = "ask_user_question";

pub fn is_mcp(name: &str) -> bool {
    name.starts_with("mcp__")
}

/// `toolAllowedByPolicy`: a sub-agent's profile narrows what the turn may offer and run.
pub fn tool_allowed(spec: &Value, name: &str) -> bool {
    let policy = &spec["policy"];
    if !policy.is_object() {
        return true;
    }
    if name == CHILD_FORBIDDEN || name == format!("mcp__topics__{CHILD_FORBIDDEN}") {
        return false;
    }
    if policy["noDelegation"].as_bool().unwrap_or(false) && SUBAGENT_TOOLS.contains(&name) {
        return false;
    }
    match policy["allowed"].as_array() {
        Some(list) => list.iter().any(|a| a.as_str() == Some(name)),
        None => true,
    }
}

/// The tools one request offers: the spec's own and the MCP ones, narrowed by the profile.
pub fn offered_tools(spec: &Value) -> Vec<Value> {
    ["tools", "mcpTools"]
        .iter()
        .filter_map(|k| spec[k].as_array())
        .flatten()
        .filter(|t| t["name"].as_str().is_none_or(|n| tool_allowed(spec, n)))
        .cloned()
        .collect()
}

pub struct McpOut {
    pub content: String,
    pub is_error: bool,
    /// The refreshed MCP tool list, when the server sent one.
    pub specs: Option<Value>,
}

fn err(content: impl Into<String>) -> McpOut {
    McpOut { content: content.into(), is_error: true, specs: None }
}

/// The client for the Topics server: it serves https with a self-signed certificate on loopback.
fn client() -> Option<reqwest::Client> {
    reqwest::Client::builder().danger_accept_invalid_certs(true).build().ok()
}

fn max_wait() -> Duration {
    let ms = std::env::var("TOPICS_NATIVE_HOST_MCP_WAIT_MS").ok().and_then(|v| v.parse::<u64>().ok()).filter(|n| *n > 0).unwrap_or(DEFAULT_WAIT_MS);
    Duration::from_millis(ms)
}

/// `readDaemonToken`: the 64-hex token the server keeps in `daemon-state.json`.
fn daemon_token(topics_home: &str) -> Option<String> {
    let raw = std::fs::read(std::path::Path::new(topics_home).join("daemon-state.json")).ok()?;
    let token = serde_json::from_slice::<Value>(&raw).ok()?["token"].as_str()?.to_string();
    (token.len() == 64 && token.chars().all(|c| c.is_ascii_hexdigit())).then_some(token)
}

/// True when the request provably never reached a server: nothing listens yet.
fn never_left(e: &reqwest::Error) -> bool {
    let mut cur: Option<&(dyn std::error::Error + 'static)> = Some(e);
    while let Some(c) = cur {
        if let Some(io) = c.downcast_ref::<std::io::Error>() {
            return io.kind() == std::io::ErrorKind::ConnectionRefused;
        }
        cur = c.source();
    }
    false
}

/// Waits `ms`, or until a Stop: true when it ran to the end.
async fn pause(ms: u64, abort: &mut watch::Receiver<Option<String>>) -> bool {
    if abort.borrow().is_some() {
        return false;
    }
    tokio::select! {
        _ = tokio::time::sleep(Duration::from_millis(ms)) => true,
        _ = abort.changed() => false,
    }
}

/// One MCP call through the server, retried while the server is down.
pub async fn call(spec: &Value, name: &str, input: &Value, mut abort: watch::Receiver<Option<String>>) -> McpOut {
    let base = spec["server"]["baseUrl"].as_str().unwrap_or("").trim_end_matches('/');
    let url = format!("{base}/api/mcp/call");
    let Some(http) = client() else { return err("MCP call failed: no HTTP client") };
    let token = spec["server"]["topicsHome"].as_str().and_then(daemon_token);
    let body = json!({"name": name, "input": input, "sessionKey": spec["sessionKey"]});
    let deadline = Instant::now() + max_wait();
    let mut wait: u64 = 250;
    loop {
        if abort.borrow().is_some() {
            return err("MCP call not sent: the turn was stopped");
        }
        let mut req = http.post(&url).header("content-type", "application/json").body(body.to_string());
        if let Some(t) = &token {
            req = req.header("X-Daemon-Token", t);
        }
        let not_ready: String = tokio::select! {
            _ = abort.changed() => {
                return err("MCP call interrupted: the turn was stopped; it may or may not have run");
            }
            sent = req.send() => match sent {
                Ok(res) => {
                    let status = res.status();
                    if status.as_u16() == 502 || status.as_u16() == 503 {
                        format!("server unavailable ({})", status.as_u16())
                    } else {
                        let parsed: Option<Value> = res.bytes().await.ok().and_then(|b| serde_json::from_slice(&b).ok());
                        let Some(v) = parsed.as_ref().filter(|v| status.is_success() && v["result"].is_object()) else {
                            let msg = parsed.as_ref().and_then(|v| v["error"].as_str()).map(str::to_string);
                            return err(msg.unwrap_or_else(|| format!("MCP call failed ({})", status.as_u16())));
                        };
                        let result = &v["result"];
                        let content = match &result["content"] {
                            Value::String(s) => s.clone(),
                            other => other.to_string(),
                        };
                        return McpOut {
                            content,
                            is_error: result["isError"].as_bool().unwrap_or(false),
                            specs: v["specs"].is_array().then(|| v["specs"].clone()),
                        };
                    }
                }
                Err(e) => {
                    if !never_left(&e) {
                        return err(format!("MCP call outcome unknown, not retried (the server may have run it): {e}"));
                    }
                    e.to_string()
                }
            }
        };
        if Instant::now() > deadline {
            return err(format!("server unreachable for MCP call: {not_ready}"));
        }
        if !pause(wait, &mut abort).await {
            return err("MCP call not sent: the turn was stopped");
        }
        wait = (wait * 2).min(2_000);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_profile_narrows_the_tools() {
        let spec = json!({"policy":{"allowed":["read_file","mcp__a__b"],"noDelegation":true}});
        assert!(tool_allowed(&spec, "read_file"));
        assert!(!tool_allowed(&spec, "bash"));
        assert!(!tool_allowed(&json!({"policy":{"allowed":null,"noDelegation":true}}), "spawn_agent"));
        assert!(!tool_allowed(&json!({"policy":{"allowed":null,"noDelegation":false}}), "ask_user_question"));
        assert!(tool_allowed(&json!({}), "anything"));
    }

    #[test]
    fn the_offer_is_the_spec_tools_then_the_mcp_ones() {
        let spec = json!({"tools":[{"name":"read_file"}],"mcpTools":[{"name":"mcp__s__t"}]});
        let names: Vec<String> = offered_tools(&spec).iter().map(|t| t["name"].as_str().unwrap().to_string()).collect();
        assert_eq!(names, ["read_file", "mcp__s__t"]);
    }
}
