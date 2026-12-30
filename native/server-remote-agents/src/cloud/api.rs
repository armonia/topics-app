//! Client for the Claude Code cloud sessions API, the same one the CLI uses
//! (`claude --cloud`). It is undocumented: everything that depends on its shape
//! lives in this file.

use std::sync::{Arc, RwLock};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Map, Value};
use uuid::Uuid;

use super::http::{Http, HttpRequest};
use super::js;
use super::slots::SlotProbe;

pub const CLOUD_BETA: &str = "ccr-byoc-2025-07-29";
pub const DEFAULT_API: &str = "https://api.anthropic.com";
const CALL_TIMEOUT: Duration = Duration::from_secs(20);

/// Where the sessions API answers. Clones share the value: the test route moves
/// it for the client and for the logins at once.
#[derive(Clone, Debug, Default)]
pub struct ApiBase(Arc<RwLock<Option<String>>>);

impl ApiBase {
    pub fn set(&self, base: Option<&str>) {
        let base = base.map(|b| b.strip_suffix('/').unwrap_or(b)).filter(|b| !b.is_empty() && *b != DEFAULT_API);
        *self.0.write().unwrap_or_else(|e| e.into_inner()) = base.map(str::to_owned);
    }

    pub fn get(&self) -> String {
        self.0.read().unwrap_or_else(|e| e.into_inner()).clone().unwrap_or_else(|| DEFAULT_API.into())
    }

    pub fn is_real(&self) -> bool {
        self.0.read().unwrap_or_else(|e| e.into_inner()).is_none()
    }
}

#[derive(Clone, PartialEq)]
pub struct CloudCredentials {
    pub access_token: String,
    pub org_uuid: String,
    /// Which account these credentials belong to: answers about the account are kept per this id.
    pub account_id: Option<String>,
}

/// The token never reaches a log through `{:?}`.
impl std::fmt::Debug for CloudCredentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CloudCredentials").field("account_id", &self.account_id).finish_non_exhaustive()
    }
}

/// `pin` is the account that launched a session; `None` picks one now.
#[async_trait]
pub trait Credentials: Send + Sync {
    async fn credentials(&self, pin: Option<&str>) -> Result<CloudCredentials, String>;
    /// The API refused them: what was kept is read again.
    fn forget(&self) {}
}

/// The error classes of `api.ts`, `slots.ts` and `node.ts`.
#[derive(Clone, Debug, PartialEq)]
pub enum CloudError {
    /// The cloud cannot run anything for this account. `refused`: for good
    /// (401/403, no environment); otherwise credentials that did not read.
    Setup { message: String, account: Option<String>, refused: bool },
    /// The account cannot launch on this repository: the GitHub app has no access to it.
    RepoAccess { message: String, account: Option<String> },
    /// The API answered with any other error status.
    Api { status: u16, message: String },
    /// The same refusal as `RepoAccess`, in the words of the card.
    RepoRefused(String),
    /// A launch the quota refused: the card goes back to the queue.
    Quota(String),
    /// No account may take the card now: it keeps waiting on the cloud.
    Wait(String),
    /// A 2xx answer without what it must carry.
    Malformed(String),
    /// No answer, or anything with no class of its own.
    Other(String),
}

impl CloudError {
    pub fn message(&self) -> &str {
        match self {
            Self::Setup { message, .. } | Self::RepoAccess { message, .. } | Self::Api { message, .. } => message,
            Self::RepoRefused(m) | Self::Quota(m) | Self::Wait(m) | Self::Malformed(m) | Self::Other(m) => m,
        }
    }

    /// What the remote lane reads (`nodeFailureReason`).
    pub fn reason(&self) -> Option<&'static str> {
        match self {
            Self::Setup { refused: true, .. } => Some("cloud_account"),
            Self::Setup { .. } => Some("cloud_setup"),
            Self::RepoAccess { .. } | Self::RepoRefused(_) => Some("cloud_repo"),
            Self::Quota(_) => Some("cloud_quota"),
            Self::Wait(_) => Some("cloud_wait"),
            Self::Api { .. } | Self::Malformed(_) | Self::Other(_) => None,
        }
    }

    pub fn status(&self) -> Option<u16> {
        match self {
            Self::Api { status, .. } => Some(*status),
            Self::RepoAccess { .. } => Some(400),
            _ => None,
        }
    }

    pub fn account(&self) -> Option<&str> {
        match self {
            Self::Setup { account, .. } | Self::RepoAccess { account, .. } => account.as_deref(),
            _ => None,
        }
    }
}

impl std::fmt::Display for CloudError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for CloudError {}

#[derive(Clone, Debug, PartialEq)]
pub struct CloudSource {
    /// «owner/repo».
    pub repo: String,
    /// Branch the VM clones from: it must be on origin before the launch.
    pub revision: String,
}

#[derive(Clone, Debug)]
pub struct CreateSession {
    pub title: String,
    pub prompt: String,
    pub source: CloudSource,
    /// More repos cloned next to `source`; the delivery branch stays on `source`.
    pub extra_sources: Vec<CloudSource>,
    pub delivery_branch: String,
    pub model: String,
    pub effort: Option<String>,
    pub environment_id: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Environment {
    pub id: String,
    pub account: Option<String>,
}

/// A page of session events, each with the shape of the CLI's stream-json.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct EventsPage {
    pub data: Vec<Value>,
    pub has_more: bool,
    pub last_id: Option<String>,
}

pub struct CloudApi {
    base: ApiBase,
    creds: Arc<dyn Credentials>,
    http: Arc<dyn Http>,
}

fn uuid() -> String {
    Uuid::new_v4().to_string()
}

fn without_query(path: &str) -> &str {
    path.split('?').next().unwrap_or(path)
}

impl CloudApi {
    pub fn new(base: ApiBase, creds: Arc<dyn Credentials>, http: Arc<dyn Http>) -> Self {
        Self { base, creds, http }
    }

    pub fn is_real(&self) -> bool {
        self.base.is_real()
    }

    /// Which account would launch right now, or `None` when its credentials do not read.
    pub async fn account_key(&self) -> Option<String> {
        self.creds.credentials(None).await.ok()?.account_id
    }

    async fn call(&self, method: &'static str, path: &str, body: Option<Value>, pin: Option<&str>) -> Result<Value, CloudError> {
        self.call_with_account(method, path, body, pin).await.map(|(data, _)| data)
    }

    /// The account that served THIS call comes back with the answer.
    async fn call_with_account(
        &self,
        method: &'static str,
        path: &str,
        body: Option<Value>,
        pin: Option<&str>,
    ) -> Result<(Value, Option<String>), CloudError> {
        // The base is read BEFORE asking for credentials, and the real token is
        // requested only for the real API: no change midway can carry it elsewhere.
        let base = self.base.get();
        let c = if base == DEFAULT_API {
            self.creds.credentials(pin).await.map_err(|why| CloudError::Setup {
                message: format!("credenziali del cloud non leggibili: {why}"),
                account: None,
                refused: false,
            })?
        } else {
            CloudCredentials { access_token: "e2e-fake".into(), org_uuid: "e2e-fake".into(), account_id: None }
        };
        let account = c.account_id;
        let request = HttpRequest {
            method,
            url: format!("{base}{path}"),
            headers: vec![
                ("Authorization", format!("Bearer {}", c.access_token)),
                ("anthropic-version", "2023-06-01".into()),
                ("anthropic-beta", CLOUD_BETA.into()),
                ("x-organization-uuid", c.org_uuid),
                ("Content-Type", "application/json".into()),
            ],
            body: body.map(|b| b.to_string()),
            timeout: CALL_TIMEOUT,
        };
        let res = self.http.send(request).await.map_err(CloudError::Other)?;
        if res.ok() {
            return serde_json::from_str(&res.body).map(|data| (data, account)).map_err(|e| CloudError::Other(format!("JSON Parse error: {e}")));
        }
        let (status, text, path) = (res.status, res.body, without_query(path));
        // A token the API refuses is the account, not a silent service.
        if status == 401 || status == 403 {
            self.creds.forget();
            return Err(CloudError::Setup {
                message: format!("l'API del cloud rifiuta l'account ({status} su {path})"),
                account,
                refused: true,
            });
        }
        // An answer about THIS repository for THIS account: the same launch is refused every time.
        if status == 400 && text.to_lowercase().contains("repository access") {
            return Err(CloudError::RepoAccess { message: format!("{method} {path} → 400 {}", js::head(&text, 200)), account });
        }
        Err(CloudError::Api { status, message: format!("{method} {path} → {status} {}", js::head(&text, 200)) })
    }

    pub async fn default_environment_id(&self, pin: Option<&str>) -> Result<Environment, CloudError> {
        let (r, account) = self.call_with_account("GET", "/v1/environment_providers", None, pin).await?;
        let list = r.get("environments").and_then(Value::as_array).ok_or_else(|| CloudError::Malformed("the environments answer has no list".into()))?;
        let is = |e: &Value, key: &str, want: &str| e.get(key).and_then(Value::as_str) == Some(want);
        match list.iter().find(|e| is(e, "kind", "anthropic_cloud") && is(e, "state", "active")) {
            Some(env) => Ok(Environment { id: js::string(env.get("environment_id")), account }),
            None => Err(CloudError::Setup { message: "nessun ambiente cloud attivo sull'account".into(), account, refused: true }),
        }
    }

    /// `pin`: the account to launch on; `None` = the one with the most quota now.
    pub async fn create_session(&self, input: &CreateSession, pin: Option<&str>) -> Result<String, CloudError> {
        let sources: Vec<Value> = std::iter::once(&input.source)
            .chain(&input.extra_sources)
            .map(|s| json!({ "type": "git_repository", "url": format!("https://github.com/{}", s.repo), "revision": s.revision }))
            .collect();
        let mut context = Map::new();
        context.insert("sources".into(), sources.into());
        context.insert(
            "outcomes".into(),
            json!([{ "type": "git_repository", "git_info": { "type": "github", "repo": input.source.repo, "branches": [input.delivery_branch] } }]),
        );
        context.insert("model".into(), input.model.clone().into());
        if let Some(effort) = input.effort.as_ref().filter(|e| !e.is_empty()) {
            context.insert("effort_level".into(), effort.clone().into());
        }
        let body = json!({
            "title": input.title,
            "events": [{
                "type": "event",
                "data": {
                    "uuid": uuid(),
                    "session_id": "",
                    "type": "user",
                    "parent_tool_use_id": null,
                    "message": { "role": "user", "content": input.prompt },
                },
            }],
            "session_context": context,
            "environment_id": input.environment_id,
        });
        let r = self.call("POST", "/v1/sessions", Some(body), pin).await?;
        let id = r.get("id").and_then(Value::as_str).ok_or_else(|| CloudError::Malformed("the new session has no id".into()))?.to_owned();
        self.set_permission_mode(&id, "bypassPermissions", pin).await;
        Ok(id)
    }

    /// Best effort: if refused, the answers of the permission policy cover it.
    pub async fn set_permission_mode(&self, sid: &str, mode: &str, pin: Option<&str>) {
        let request = json!({ "subtype": "set_permission_mode", "mode": mode });
        let _ = self.control(sid, request, pin).await;
    }

    async fn control(&self, sid: &str, request: Value, pin: Option<&str>) -> Result<(), CloudError> {
        let event = json!({ "type": "control_request", "uuid": uuid(), "session_id": sid, "request_id": uuid(), "request": request });
        self.post_event(sid, event, pin).await
    }

    async fn post_event(&self, sid: &str, event: Value, pin: Option<&str>) -> Result<(), CloudError> {
        self.call("POST", &format!("/v1/sessions/{sid}/events"), Some(json!({ "events": [event] })), pin).await.map(|_| ())
    }

    /// The session as the API describes it: `id`, `session_status`, `title`.
    pub async fn get_session(&self, sid: &str, pin: Option<&str>) -> Result<Value, CloudError> {
        self.call("GET", &format!("/v1/sessions/{sid}"), None, pin).await
    }

    /// Events after `after_id` (uuid of the last one seen). Empty page = nothing new.
    pub async fn events(&self, sid: &str, after_id: Option<&str>, pin: Option<&str>) -> Result<EventsPage, CloudError> {
        let after = after_id.filter(|a| !a.is_empty()).map(|a| format!("&after_id={}", js::encode_component(a))).unwrap_or_default();
        let mut r = self.call("GET", &format!("/v1/sessions/{sid}/events?limit=1000{after}"), None, pin).await?;
        let data = match r.get_mut("data").map(Value::take) {
            Some(Value::Array(data)) => data,
            _ => return Err(CloudError::Malformed("the events answer has no list".into())),
        };
        Ok(EventsPage {
            data,
            has_more: js::truthy(r.get("has_more")),
            last_id: r.get("last_id").and_then(Value::as_str).filter(|id| !id.is_empty()).map(str::to_owned),
        })
    }

    pub async fn send_message(&self, sid: &str, text: &str, pin: Option<&str>) -> Result<(), CloudError> {
        let event = json!({
            "type": "user", "uuid": uuid(), "session_id": sid, "parent_tool_use_id": null,
            "message": { "role": "user", "content": text },
        });
        self.post_event(sid, event, pin).await
    }

    /// Interrupts the running turn and archives the session. Either call also works
    /// alone: only both failing is an error, the archive's one.
    pub async fn stop_session(&self, sid: &str, pin: Option<&str>) -> Result<(), CloudError> {
        let interrupted = self.control(sid, json!({ "subtype": "interrupt", "cancel_queued": true }), pin).await;
        let archived = self.call("POST", &format!("/v1/sessions/{sid}/archive"), Some(json!({})), pin).await;
        match archived {
            // 409 = already archived, which is fine.
            Err(e) if !matches!(e, CloudError::Api { status: 409, .. }) && interrupted.is_err() => Err(e),
            _ => Ok(()),
        }
    }

    /// Reply to a `control_request` (a tool permission).
    pub async fn respond_permission(&self, sid: &str, request_id: &str, allow: bool, message: Option<&str>, pin: Option<&str>) -> Result<(), CloudError> {
        let response = if allow { json!({ "behavior": "allow" }) } else { json!({ "behavior": "deny", "message": message.unwrap_or("negato da Topics") }) };
        let event = json!({
            "type": "control_response", "uuid": uuid(), "session_id": sid,
            "response": { "subtype": "success", "request_id": request_id, "response": response },
        });
        self.post_event(sid, event, pin).await
    }
}

#[async_trait]
impl SlotProbe for CloudApi {
    async fn environment(&self) -> Result<String, CloudError> {
        self.default_environment_id(None).await.map(|e| e.id)
    }
    async fn open(&self, input: &CreateSession) -> Result<String, CloudError> {
        self.create_session(input, None).await
    }
    async fn close(&self, sid: &str) -> Result<(), CloudError> {
        self.stop_session(sid, None).await
    }
}
