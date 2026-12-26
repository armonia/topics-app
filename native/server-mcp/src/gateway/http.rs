//! `gateway/http.ts`: the streamable-HTTP face of the gateway. Plain JSON
//! answers, one `Mcp-Session-Id` per client.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use super::McpGateway;
use crate::js;
use crate::tools::uuid;

const PROTOCOL_VERSION: &str = "2025-03-26";

#[derive(Debug, Clone, PartialEq)]
pub struct HttpAnswer {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Option<String>,
}

fn rpc(body: Value, status: u16, session: Option<String>) -> HttpAnswer {
    let mut headers = vec![("content-type", "application/json".to_string())];
    headers.extend(session.map(|s| ("mcp-session-id", s)));
    HttpAnswer { status, headers, body: Some(js::stringify(&body)) }
}

fn refuse(status: u16, code: i64, message: &str) -> HttpAnswer {
    rpc(json!({ "jsonrpc": "2.0", "error": { "code": code, "message": message }, "id": null }), status, None)
}

fn empty(status: u16) -> HttpAnswer {
    HttpAnswer { status, headers: Vec::new(), body: None }
}

pub struct GatewayHttp {
    pub gateway: Arc<McpGateway>,
    sessions: Mutex<HashSet<String>>,
}

impl GatewayHttp {
    pub fn new(gateway: Arc<McpGateway>) -> Self {
        GatewayHttp { gateway, sessions: Mutex::default() }
    }

    fn sessions(&self) -> std::sync::MutexGuard<'_, HashSet<String>> {
        self.sessions.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// `session`: the `Mcp-Session-Id` header. `Err`: what Bun lets out of the
    /// handler, a 500 for whoever serves this.
    pub async fn handle(&self, method: &str, session: Option<&str>, body: &[u8]) -> Result<HttpAnswer, String> {
        let session = session.filter(|s| !s.is_empty());
        if method == "DELETE" {
            return Ok(if session.is_some_and(|s| self.sessions().remove(s)) { empty(200) } else { refuse(404, -32001, "Session not found") });
        }
        if method != "POST" {
            return Ok(empty(405));
        }
        let Ok(message) = serde_json::from_slice::<Value>(body) else { return Ok(refuse(400, -32700, "Parse error")) };
        if !message.is_object() {
            return Ok(refuse(400, -32600, "Invalid request"));
        }
        let id = js::field(&message, "id").cloned();
        let rpc_method = js::string(&message, "method");
        if rpc_method == Some("initialize") {
            let new = uuid().map_err(|e| e.message)?;
            self.sessions().insert(new.clone());
            let result = json!({ "protocolVersion": PROTOCOL_VERSION, "capabilities": { "tools": { "listChanged": false } }, "serverInfo": { "name": "topics-gateway", "version": "1.0.0" } });
            return Ok(rpc(json!({ "jsonrpc": "2.0", "id": id, "result": result }), 200, Some(new)));
        }
        let Some(session) = session else { return Ok(refuse(400, -32000, "Bad Request: Mcp-Session-Id header is required")) };
        if !self.sessions().contains(session) {
            return Ok(refuse(404, -32001, "Session not found"));
        }
        let Some(id) = id.filter(|i| !i.is_null()) else { return Ok(empty(202)) };
        let reply = |result: Value| Ok(rpc(json!({ "jsonrpc": "2.0", "id": id, "result": result }), 200, None));
        let params = js::field(&message, "params").unwrap_or(&Value::Null);
        match rpc_method {
            Some("ping") => reply(json!({})),
            Some("tools/list") => reply(json!({ "tools": self.gateway.list_tools().await })),
            Some("tools/call") => {
                let name = js::string(params, "name").unwrap_or("");
                let args = js::field(params, "arguments").filter(|a| a.is_object() || a.is_array()).cloned().unwrap_or_else(|| json!({}));
                reply(self.gateway.call_tool(name, &args).await?)
            }
            _ => {
                let shown = js::text(js::field(&message, "method"));
                Ok(rpc(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("Method not found: {shown}") } }), 200, None))
            }
        }
    }
}
