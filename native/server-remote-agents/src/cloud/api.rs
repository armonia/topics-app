//! Client for the Claude Code cloud sessions API (`claude-cloud/api.ts`): the
//! one the CLI uses. It is undocumented: everything that depends on its shape
//! lives in this file.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};

use super::creds::{Credentials, Login};
use crate::util::uuid;

pub const BETA: &str = "ccr-byoc-2025-07-29";

#[derive(Debug, Clone, PartialEq)]
pub struct CloudError {
    /// The HTTP status, when the API answered.
    pub status: Option<u16>,
    pub message: String,
}

impl CloudError {
    fn new(message: impl Into<String>) -> Self {
        Self { status: None, message: message.into() }
    }
}

#[derive(Debug, Clone, Default)]
pub struct Page {
    pub data: Vec<Value>,
    pub has_more: bool,
    pub last_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct NewSession {
    pub title: String,
    pub prompt: String,
    /// `owner/repo` the VM clones.
    pub repo: String,
    /// The branch it clones from: it must exist on origin.
    pub revision: String,
    /// The branch the session delivers on.
    pub delivery_branch: String,
    pub model: String,
    pub environment_id: String,
}

pub struct CloudApi {
    credentials: Arc<Credentials>,
    http: reqwest::Client,
}

impl CloudApi {
    pub fn new(credentials: Arc<Credentials>) -> Self {
        Self { credentials, http: reqwest::Client::new() }
    }

    async fn call(&self, method: reqwest::Method, path: &str, body: Option<Value>, pin: Option<&str>) -> Result<(Value, Option<String>), CloudError> {
        // The base is read BEFORE the credentials, and the real token is asked only for
        // the real API: no base change midway can carry it elsewhere.
        let base = self.credentials.endpoints.api();
        let login: Login = if self.credentials.endpoints.is_real(&base) {
            self.credentials.get(pin).await.map_err(|e| CloudError::new(format!("credenziali del cloud non leggibili: {e}")))?
        } else {
            Login::fake()
        };
        let plain = path.split('?').next().unwrap_or(path);
        let mut request = self
            .http
            .request(method.clone(), format!("{base}{path}"))
            .header("Authorization", format!("Bearer {}", login.access_token))
            .header("anthropic-version", "2023-06-01")
            .header("anthropic-beta", BETA)
            .header("x-organization-uuid", &login.org_uuid)
            .header("Content-Type", "application/json")
            .timeout(Duration::from_secs(20));
        if let Some(body) = body {
            request = request.body(body.to_string());
        }
        let response = request.send().await.map_err(|e| CloudError::new(format!("{method} {plain}: {e}")))?;
        let status = response.status().as_u16();
        if !(200..300).contains(&status) {
            let text = response.text().await.unwrap_or_default();
            let message = if status == 401 || status == 403 {
                format!("l'API del cloud rifiuta l'account ({status} su {plain})")
            } else {
                format!("{method} {plain} → {status} {}", text.chars().take(200).collect::<String>())
            };
            return Err(CloudError { status: Some(status), message });
        }
        let data = response.json::<Value>().await.map_err(|e| CloudError::new(format!("{method} {plain}: {e}")))?;
        Ok((data, login.account_id))
    }

    async fn post_event(&self, sid: &str, event: Value, pin: Option<&str>) -> Result<(), CloudError> {
        self.call(reqwest::Method::POST, &format!("/v1/sessions/{sid}/events"), Some(json!({"events": [event]})), pin).await.map(|_| ())
    }

    /// The active cloud environment and the account that answered.
    pub async fn default_environment(&self, pin: Option<&str>) -> Result<(String, Option<String>), CloudError> {
        let (data, account) = self.call(reqwest::Method::GET, "/v1/environment_providers", None, pin).await?;
        data["environments"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|e| e["kind"] == "anthropic_cloud" && e["state"] == "active")
            .and_then(|e| e["environment_id"].as_str())
            .map(|id| (id.to_string(), account))
            .ok_or_else(|| CloudError::new("nessun ambiente cloud attivo sull'account"))
    }

    pub async fn create_session(&self, input: &NewSession, pin: Option<&str>) -> Result<String, CloudError> {
        let body = json!({
            "title": input.title,
            "events": [{"type": "event", "data": {
                "uuid": uuid(), "session_id": "", "type": "user", "parent_tool_use_id": null,
                "message": {"role": "user", "content": input.prompt},
            }}],
            "session_context": {
                "sources": [{"type": "git_repository", "url": format!("https://github.com/{}", input.repo), "revision": input.revision}],
                "outcomes": [{"type": "git_repository", "git_info": {"type": "github", "repo": input.repo, "branches": [input.delivery_branch]}}],
                "model": input.model,
            },
            "environment_id": input.environment_id,
        });
        let (data, _) = self.call(reqwest::Method::POST, "/v1/sessions", Some(body), pin).await?;
        let sid = data["id"].as_str().filter(|s| !s.is_empty()).ok_or_else(|| CloudError::new("POST /v1/sessions: no session id"))?.to_string();
        // Unattended: ordinary tools must not ask. Best effort, the permission policy covers a refusal.
        let mode = json!({"type": "control_request", "uuid": uuid(), "session_id": sid, "request_id": uuid(),
                          "request": {"subtype": "set_permission_mode", "mode": "bypassPermissions"}});
        let _ = self.post_event(&sid, mode, pin).await;
        Ok(sid)
    }

    /// Events after `after` (the uuid of the last one seen).
    pub async fn events(&self, sid: &str, after: Option<&str>, pin: Option<&str>) -> Result<Page, CloudError> {
        let after = after.map(|a| format!("&after_id={}", encode(a))).unwrap_or_default();
        let (data, _) = self.call(reqwest::Method::GET, &format!("/v1/sessions/{sid}/events?limit=1000{after}"), None, pin).await?;
        Ok(Page {
            data: data["data"].as_array().cloned().unwrap_or_default(),
            has_more: data["has_more"] == true,
            last_id: data["last_id"].as_str().filter(|s| !s.is_empty()).map(str::to_string),
        })
    }

    pub async fn send_message(&self, sid: &str, text: &str, pin: Option<&str>) -> Result<(), CloudError> {
        let event = json!({"type": "user", "uuid": uuid(), "session_id": sid, "parent_tool_use_id": null,
                           "message": {"role": "user", "content": text}});
        self.post_event(sid, event, pin).await
    }

    /// Answers a `control_request` (a tool permission).
    pub async fn respond_permission(&self, sid: &str, request_id: &str, allow: bool, message: Option<&str>, pin: Option<&str>) -> Result<(), CloudError> {
        let response = if allow {
            json!({"behavior": "allow"})
        } else {
            json!({"behavior": "deny", "message": message.unwrap_or("negato da Topics")})
        };
        let event = json!({"type": "control_response", "uuid": uuid(), "session_id": sid,
                           "response": {"subtype": "success", "request_id": request_id, "response": response}});
        self.post_event(sid, event, pin).await
    }
}

/// `encodeURIComponent`.
fn encode(text: &str) -> String {
    text.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}
