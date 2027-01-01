//! The MCP fleet as the engine sees it (`mcp-fleet.ts`): one per process, what
//! is mounted right now, what is not, and why. A failed server is a state.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

use async_trait::async_trait;
use futures_util::future::{join_all, BoxFuture, FutureExt, Shared};
use serde_json::{json, Map, Value};
use tokio::sync::mpsc;
use topics_server_core::js;

use super::client::{connect_mcp_server, McpAuthProvider, McpConnection, McpError, McpToolDescriptor};
use super::oauth::McpOAuth;
use crate::access::Env;
use crate::api::{OnOutput, ToolImage, ToolResult, ToolSpec};
use crate::ports::{McpChildEnv, McpInheritance};
use crate::running_note::RunningNote;

pub const MCP_TOOL_PREFIX: &str = "mcp__";

/// The API accepts `[a-zA-Z0-9_-]`; a server name may hold anything else.
fn sanitize(part: &str) -> String {
    let mut out = String::new();
    for c in part.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            out.push(c);
        } else {
            // One per UTF-16 unit, as the JavaScript regex replaces.
            out.extend(std::iter::repeat_n('_', c.len_utf16()));
        }
    }
    out
}

pub fn mcp_tool_name(server: &str, tool: &str) -> String {
    let mut name = format!("{MCP_TOOL_PREFIX}{}__{}", sanitize(server), sanitize(tool));
    name.truncate(128);
    name
}

pub fn is_mcp_tool(name: &str) -> bool {
    name.starts_with(MCP_TOOL_PREFIX)
}

/// `localeCompare` for the ASCII of server names: punctuation, digits, letters,
/// lower case before upper on a tie.
fn locale_compare(a: &str, b: &str) -> Ordering {
    const PUNCTUATION: &str = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    let weight = |c: char| match PUNCTUATION.find(c) {
        Some(at) => (0, at as u32),
        None if c.is_ascii_digit() => (1, u32::from(c)),
        None => (2, c.to_lowercase().next().map_or(0, u32::from)),
    };
    let case = |s: &str| s.chars().map(char::is_uppercase).collect::<Vec<_>>();
    a.chars().map(weight).cmp(b.chars().map(weight)).then_with(|| case(a).cmp(&case(b)))
}

/// `String(value)`.
fn js_string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(items) => {
            let part = |v: &Value| if v.is_null() { String::new() } else { js_string(v) };
            items.iter().map(part).collect::<Vec<_>>().join(",")
        }
        other => js::stringify(other),
    }
}

/// The API refuses a whole request for one schema without `properties`.
fn normalize_schema(schema: Option<&Value>) -> Value {
    let properties = schema.and_then(|s| s.get("properties")).filter(|p| !p.is_null());
    let mut out = json!({ "type": "object", "properties": properties.cloned().unwrap_or_else(|| json!({})) });
    if let Some(required) = schema.and_then(|s| s.get("required")).and_then(Value::as_array) {
        out["required"] = required.iter().map(|r| Value::from(js_string(r))).collect();
    }
    out
}

#[derive(Debug, Clone)]
struct ServerStatus {
    name: String,
    transport: Option<&'static str>,
    state: &'static str,
    tools: Vec<String>,
    skills: Vec<String>,
    reason: Option<String>,
}

impl ServerStatus {
    fn to_json(&self) -> Value {
        let mut out = json!({
            "name": self.name,
            "transport": self.transport,
            "state": self.state,
            "tools": self.tools,
            "skills": self.skills,
        });
        if let Some(reason) = &self.reason {
            out["reason"] = Value::from(reason.as_str());
        }
        out
    }
}

struct Mounted {
    server: String,
    tool: String,
    spec: ToolSpec,
}

fn entry(server: &str, tool: &McpToolDescriptor) -> (String, Mounted) {
    let full = mcp_tool_name(server, &tool.name);
    let description = tool.description.clone().filter(|d| !d.is_empty());
    let spec = ToolSpec {
        name: full.clone(),
        description: description.unwrap_or_else(|| format!("{} (MCP server {server})", tool.name)),
        input_schema: normalize_schema(tool.input_schema.as_ref()),
        eager_input_streaming: false,
    };
    (full, Mounted { server: server.to_string(), tool: tool.name.clone(), spec })
}

type Mount = Shared<BoxFuture<'static, ()>>;

#[derive(Default)]
struct State {
    connections: HashMap<String, Arc<dyn McpConnection>>,
    tools: HashMap<String, Mounted>,
    statuses: Vec<ServerStatus>,
    source: Option<String>,
    mounting: Option<Mount>,
    /// A mount ran to completion: an empty fleet is not "still connecting".
    mounted: bool,
}

struct Inner {
    env: Env,
    inheritance: Arc<dyn McpInheritance>,
    child_env: Arc<dyn McpChildEnv>,
    oauth: McpOAuth,
    state: Mutex<State>,
}

#[derive(Clone)]
pub struct McpFleet {
    inner: Arc<Inner>,
}

/// Reads the store on every call, so a sign-in shows at the next request.
struct ServerAuth {
    oauth: McpOAuth,
    name: String,
}

#[async_trait]
impl McpAuthProvider for ServerAuth {
    async fn header(&self) -> Option<String> {
        self.oauth.authorization_header(&self.name, false).await
    }

    async fn refreshed(&self) -> Option<String> {
        self.oauth.authorization_header(&self.name, true).await
    }
}

impl McpFleet {
    pub fn new(env: Env, inheritance: Arc<dyn McpInheritance>, child_env: Arc<dyn McpChildEnv>, oauth: McpOAuth) -> Self {
        Self { inner: Arc::new(Inner { env, inheritance, child_env, oauth, state: Mutex::default() }) }
    }

    pub fn oauth(&self) -> &McpOAuth {
        &self.inner.oauth
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.inner.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// A test must never mount the machine's real fleet unless it names a config.
    fn enabled(&self) -> bool {
        let env = &self.inner.env;
        env.var("TOPICS_NATIVE_MCP").as_deref() != Some("0")
            && !(env.var("NODE_ENV").as_deref() == Some("test") && env.truthy("TOPICS_MCP_CONFIG_FILE").is_none())
    }

    async fn mount_one(&self, name: String, def: Value) {
        let auth = Arc::new(ServerAuth { oauth: self.inner.oauth.clone(), name: name.clone() });
        let mounted = async {
            let conn = connect_mcp_server(&name, &def, Some(auth), self.inner.child_env.as_ref()).await?;
            let (tools, prompts) = tokio::join!(conn.list_tools(), conn.list_prompts());
            match tools {
                Ok(tools) => Ok((conn, tools, prompts)),
                Err(e) => {
                    conn.close();
                    Err(e)
                }
            }
        };
        match mounted.await {
            Ok((conn, tools, prompts)) => {
                let mut state = self.state();
                let transport = conn.transport();
                state.connections.insert(name.clone(), conn);
                let mut names = Vec::new();
                for tool in tools.iter().filter(|t| !t.name.is_empty()) {
                    let (full, mounted) = entry(&name, tool);
                    names.push(full.clone());
                    state.tools.insert(full, mounted);
                }
                state.statuses.push(ServerStatus {
                    name,
                    transport: Some(transport),
                    state: "ready",
                    tools: names,
                    skills: prompts.into_iter().filter(|p| !p.is_empty()).collect(),
                    reason: None,
                });
            }
            Err(error) => {
                // Waiting for a sign-in is not a fault, and its reason is fixed
                // wording: the error came off the wire and is rendered.
                let needs_auth = matches!(error, McpError::AuthorizationRequired { .. });
                let has_url = def.get("url").and_then(Value::as_str).is_some_and(|u| !u.is_empty());
                let stdio = def.get("type").and_then(Value::as_str) == Some("stdio") || !has_url;
                self.state().statuses.push(ServerStatus {
                    name,
                    transport: Some(if stdio { "stdio" } else { "http" }),
                    state: if needs_auth { "needs-auth" } else { "failed" },
                    tools: Vec::new(),
                    skills: Vec::new(),
                    reason: Some(if needs_auth {
                        "This server requires sign-in before it can be used.".into()
                    } else {
                        error.to_string()
                    }),
                });
            }
        }
    }

    async fn mount_all(&self) {
        {
            let mut state = self.state();
            state.connections.clear();
            state.tools.clear();
            state.statuses.clear();
            state.mounted = false;
        }
        let resolved = self.inner.inheritance.resolve();
        {
            let mut state = self.state();
            state.source = resolved.source;
            for (name, detail) in resolved.excluded {
                state.statuses.push(ServerStatus {
                    name,
                    transport: None,
                    state: "excluded",
                    tools: Vec::new(),
                    skills: Vec::new(),
                    reason: Some(detail),
                });
            }
        }
        // No server list means "do not scope", and nothing here loads on its own.
        let servers = resolved.servers.unwrap_or_default();
        join_all(servers.into_iter().map(|(name, def)| self.mount_one(name, def))).await;
        let mut state = self.state();
        state.statuses.sort_by(|a, b| locale_compare(&a.name, &b.name));
        state.mounted = true;
    }

    /// Mounts if not mounted yet, and waits. N callers, one mount.
    pub async fn ensure(&self) {
        if !self.enabled() {
            return;
        }
        let mount = {
            let mut state = self.state();
            state
                .mounting
                .get_or_insert_with(|| {
                    let fleet = self.clone();
                    let task = tokio::spawn(async move { fleet.mount_all().await });
                    async move { drop(task.await) }.boxed().shared()
                })
                .clone()
        };
        mount.await;
    }

    pub async fn remount(&self) {
        {
            let mut state = self.state();
            for conn in state.connections.values() {
                conn.close();
            }
            state.mounting = None;
        }
        self.ensure().await;
    }

    /// Sorted copies: the order of `tools` is the first cache breakpoint.
    pub fn tool_specs(&self) -> Vec<ToolSpec> {
        let mut specs: Vec<ToolSpec> = self.state().tools.values().map(|m| m.spec.clone()).collect();
        specs.sort_by(|a, b| a.name.cmp(&b.name));
        specs
    }

    /// Re-lists one server in place: a gateway grows its list at runtime.
    pub async fn relist(&self, name: &str) {
        let Some(conn) = self.state().connections.get(name).cloned() else { return };
        // A stale list beats an empty one.
        let Ok(tools) = conn.list_tools().await else { return };
        let mut state = self.state();
        if !state.connections.get(name).is_some_and(|now| Arc::ptr_eq(now, &conn)) {
            return;
        }
        state.tools.retain(|_, m| m.server != name);
        let mut names = Vec::new();
        for tool in tools.iter().filter(|t| !t.name.is_empty()) {
            let (full, mounted) = entry(name, tool);
            names.push(full.clone());
            state.tools.insert(full, mounted);
        }
        if let Some(status) = state.statuses.iter_mut().find(|s| s.name == name) {
            status.tools = names;
        }
    }

    pub fn status(&self) -> Value {
        let enabled = self.enabled();
        let state = self.state();
        json!({
            "enabled": enabled,
            "mounting": state.mounting.is_some() && !state.mounted,
            "mounted": state.mounted,
            "source": state.source,
            "servers": state.statuses.iter().map(ServerStatus::to_json).collect::<Vec<_>>(),
        })
    }

    /// Never fails: the reason is the tool's result. An MCP answer has no path,
    /// so the mounted tool's name labels its images.
    /// `on_output` is told what the server says of the call while it runs.
    pub async fn execute(&self, name: &str, input: &Map<String, Value>, on_output: Option<&OnOutput>) -> ToolResult {
        let (server, tool, conn) = {
            let state = self.state();
            let Some(mounted) = state.tools.get(name) else {
                return ToolResult::error(format!("unknown MCP tool: {name}"));
            };
            let Some(conn) = state.connections.get(&mounted.server) else {
                return ToolResult::error(format!("MCP server '{}' is not connected", mounted.server));
            };
            (mounted.server.clone(), mounted.tool.clone(), conn.clone())
        };
        let answer = {
            let (told, mut notices) = mpsc::unbounded_channel();
            let call = conn.call_tool(&tool, input, on_output.map(|_| told));
            tokio::pin!(call);
            let mut note = RunningNote::default();
            let answer = loop {
                tokio::select! {
                    biased;
                    () = note.due() => note.send(on_output),
                    Some(params) = notices.recv() => note.hear(&params, on_output),
                    answer = &mut call => break answer,
                }
            };
            // What came in the same read as the answer was said before it.
            while let Ok(params) = notices.try_recv() {
                note.hear(&params, on_output);
            }
            answer
        };
        match answer {
            Ok(out) => {
                // Before returning: the tools it mounted must be callable already.
                if !out.is_error && conn.list_changed() {
                    self.relist(&server).await;
                }
                let images = out.images.map(|list| list.into_iter().map(|image| ToolImage { label: name.to_string(), ..image }).collect());
                ToolResult { content: out.content, images, is_error: Some(out.is_error), references: None }
            }
            Err(error) => ToolResult::error(error.to_string()),
        }
    }

    pub fn close(&self) {
        let mut state = self.state();
        for conn in state.connections.values() {
            conn.close();
        }
        state.connections.clear();
        state.tools.clear();
        state.mounting = None;
        state.mounted = false;
    }
}
