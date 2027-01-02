//! How this machine talks to a paired node (`services/node-client.ts`).
//!
//! The failure names are the contract: each one is fixed on a different machine.

use std::sync::LazyLock;
use std::time::Duration;

use base64::Engine;
use regex::Regex;
use serde::Serialize;
use serde_json::{Map, Value};
use url::Url;

use crate::nodes::jsval::{self, encode_uri_component, truthy};
use crate::nodes::transport::{FetchRequest, FetchResponse, Transport};
use crate::ports::nodes::NodeWiring;

/// What a node's front door accepts for one request, less a margin for framing.
pub const NODE_RUN_BODY_LIMIT_BYTES: usize = 200 * 1024 * 1024;
/// The cookie name the node's session cookie uses.
pub const NODE_SESSION_COOKIE: &str = "topics_device";
pub const NODE_CALL_TIMEOUT: Duration = Duration::from_millis(15_000);
pub const NODE_DELIVERY_TIMEOUT: Duration = Duration::from_millis(120_000);
const DEFAULT_POLL_INTERVAL: Duration = Duration::from_millis(1500);
const DEFAULT_PAIR_TTL_MS: f64 = 180_000.0;
const CAPABILITY_HEADER: &str = "X-Topics-Delegated-Capability";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeFailureReason {
    Unreachable,
    HostNotAllowed,
    TlsUntrusted,
    Unauthorized,
    NoSuchRepo,
    BranchUnreachable,
    PayloadTooLarge,
    Rejected,
    ModelRejected,
    Paused,
    BlockedCopy,
    NotFound,
    ServerError,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NodeError {
    pub reason: NodeFailureReason,
    pub message: String,
    /// The HTTP status the node answered with, when it answered at all.
    pub status: Option<u16>,
}

/// A failed call: a named node failure, or what Bun lets escape as a plain
/// error (an answer of the wrong shape, a body that breaks while being read).
#[derive(Debug, Clone, PartialEq)]
pub enum NodeCallError {
    Node(NodeError),
    Other(String),
}

impl NodeCallError {
    pub fn node(&self) -> Option<&NodeError> {
        match self {
            NodeCallError::Node(e) => Some(e),
            NodeCallError::Other(_) => None,
        }
    }

    pub fn reason(&self) -> Option<NodeFailureReason> {
        self.node().map(|e| e.reason)
    }
}

impl std::fmt::Display for NodeCallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            NodeCallError::Node(e) => f.write_str(&e.message),
            NodeCallError::Other(e) => f.write_str(e),
        }
    }
}

impl std::error::Error for NodeCallError {}

fn fail(reason: NodeFailureReason, message: String, status: Option<u16>) -> NodeCallError {
    NodeCallError::Node(NodeError { reason, message, status })
}

fn server_error(message: impl Into<String>, status: u16) -> NodeCallError {
    fail(NodeFailureReason::ServerError, message.into(), Some(status))
}

fn shape_error(what: &str) -> NodeCallError {
    NodeCallError::Other(format!("{what}: the answer has the wrong shape"))
}

/// A base URL is `origin + path` with no trailing slash, http(s) only.
pub fn normalize_node_base_url(raw: &Value) -> Option<String> {
    let trimmed = jsval::trim(raw.as_str()?);
    let u = Url::parse(trimmed).ok()?;
    if !matches!(u.scheme(), "http" | "https") {
        return None;
    }
    Some(format!("{}{}", u.origin().ascii_serialization(), u.path().trim_end_matches('/')))
}

static SESSION_COOKIE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(&format!(r"(?:^|,\s*){NODE_SESSION_COOKIE}=([^;,\s]+)")).ok());

/// `topics_device=<value>` out of one or more `Set-Cookie` lines.
pub fn token_from_set_cookie<'a>(lines: impl IntoIterator<Item = &'a str>) -> Option<String> {
    let regex = SESSION_COOKIE.as_ref()?;
    lines.into_iter().find_map(|line| regex.captures(line).and_then(|c| c.get(1)).map(|m| m.as_str().to_string()))
}

fn set_cookie(res: &FetchResponse) -> Option<String> {
    token_from_set_cookie(res.headers.iter().filter(|(n, _)| n == "set-cookie").map(|(_, v)| v.as_str()))
}

static TLS_ERROR: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?i)certificate|CERT_|SELF_SIGNED|UNABLE_TO_VERIFY|DEPTH_ZERO|ERR_TLS|TLS handshake|SSL routines|UnknownIssuer|corrupt message|InvalidContentType").ok()
});

/// A thrown fetch is a certificate problem or a network one.
pub fn reason_from_thrown(text: &str) -> NodeFailureReason {
    if TLS_ERROR.as_ref().is_some_and(|r| r.is_match(text)) {
        NodeFailureReason::TlsUntrusted
    } else {
        NodeFailureReason::Unreachable
    }
}

fn is_node_route(url: &str) -> bool {
    Url::parse(url).is_ok_and(|u| u.path().starts_with("/api/nodes/"))
}

/// `res.json()`.
fn json_of(res: &FetchResponse) -> Result<Value, String> {
    let bytes = res.body.as_ref().map_err(String::clone)?;
    let text = String::from_utf8_lossy(bytes);
    serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text)).map_err(|e| e.to_string())
}

fn string(value: &Value) -> Option<String> {
    value.as_str().map(str::to_string)
}

/// Throws `payload_too_large` before any byte leaves when the body cannot fit.
pub fn assert_run_body_fits(body: &Map<String, Value>, limit: usize) -> Result<(), NodeCallError> {
    let bundle = body.get("branchBundle").and_then(Value::as_str).map_or(0, jsval::len16);
    let mut rest = body.clone();
    rest.shift_remove("branchBundle");
    let bytes = jsval::stringify(&Value::Object(rest)).len() + bundle;
    if bytes > limit {
        return Err(fail(
            NodeFailureReason::PayloadTooLarge,
            format!("request body about {bytes} bytes, over the {limit} the node takes (not sent)"),
            None,
        ));
    }
    Ok(())
}

/// The body a node gets for a new run: the four fields of a delegated one, or all.
pub fn wire_run_body(body: &Map<String, Value>, delegated: bool) -> Map<String, Value> {
    if !delegated {
        return body.clone();
    }
    ["originTaskId", "originUrl", "text", "description"]
        .into_iter()
        .filter_map(|k| body.get(k).map(|v| (k.to_string(), v.clone())))
        .collect()
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairRequestResult {
    pub request_id: String,
    pub code: String,
    pub claim: String,
    pub name: String,
    pub expires_in_ms: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PairWaitResult {
    /// `pending`, `approved`, `denied` or `expired`.
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedRequest {
    pub request_id: String,
    pub claim: String,
    pub code: String,
    pub expires_in_ms: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedState {
    /// The node's own value: a word, or whatever reads as one.
    pub state: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authorization_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<String>>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunUsage {
    pub tokens: f64,
    pub cache_read_tokens: f64,
    pub cost_cents: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeRunReport {
    pub status: String,
    pub dispatch_state: Option<String>,
    pub dispatch_error: Option<String>,
    /// The node's rows as they came; `media` keeps only its strings.
    pub comments: Vec<Value>,
    pub delivery_branch: Option<String>,
    pub delivery_commit: Option<String>,
    pub base_sha: Option<String>,
    pub stat: Value,
    pub reason: Option<String>,
    pub archived: bool,
    pub requires: Option<Vec<String>>,
    pub usage: Option<RunUsage>,
    pub alive_at: Option<f64>,
    /// What the run is doing now, as the node sent it (the peek cuts it); absent from an older node.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doing: Option<Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum BundleResult {
    /// `base_sha`: the fork point the node counted no commit past.
    Empty { base_sha: Option<String> },
    Bytes(Vec<u8>),
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeVersion {
    pub version: Option<String>,
    pub worktree_standard: bool,
    pub hostname: Option<String>,
    pub free_memory_mb: Option<f64>,
    pub free_disk_gb: Option<f64>,
    pub resource_report: bool,
    pub cpu_busy_percent: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NodeWorktreeReport {
    pub summary: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entries: Option<Value>,
}

/// One node run, as the calls about it need it.
#[derive(Debug, Clone, Copy)]
pub struct Run<'a> {
    pub base_url: &'a str,
    pub token: &'a str,
    pub run_id: &'a str,
    /// The capability id of a delegated run.
    pub capability: Option<&'a str>,
}

fn run_usage(raw: &Value) -> Option<RunUsage> {
    if !raw.is_object() && !raw.is_array() {
        return None;
    }
    let n = |k: &str| raw[k].as_f64().filter(|v| v.is_finite() && *v > 0.0).map_or(0.0, f64::trunc);
    Some(RunUsage { tokens: n("tokens"), cache_read_tokens: n("cacheReadTokens"), cost_cents: n("costCents") })
}

/// `{ ...comment, media }`.
fn run_comment(comment: &Value) -> Result<Value, NodeCallError> {
    let mut out: Map<String, Value> = match comment {
        Value::Null => return Err(shape_error("read run")),
        Value::Object(map) => map.clone(),
        Value::String(s) => s.chars().enumerate().map(|(i, c)| (i.to_string(), Value::from(c.to_string()))).collect(),
        Value::Array(items) => items.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone())).collect(),
        _ => Map::new(),
    };
    match comment.get("media").and_then(Value::as_array) {
        Some(media) => {
            let paths: Vec<Value> = media.iter().filter(|p| p.is_string()).cloned().collect();
            out.insert("media".into(), Value::Array(paths));
        }
        None => {
            out.shift_remove("media");
        }
    }
    Ok(Value::Object(out))
}

fn ready_providers(out: &Value, what: &str) -> Result<Vec<Value>, NodeCallError> {
    let providers = match out {
        Value::Null => return Err(shape_error(what)),
        _ => match &out["providers"] {
            Value::Null => return Ok(Vec::new()),
            Value::Array(items) => items,
            _ => return Err(shape_error(what)),
        },
    };
    Ok(providers.iter().filter(|p| p["status"] == "ready").cloned().collect())
}

fn unique(items: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in items {
        if !out.contains(&item) {
            out.push(item);
        }
    }
    out
}

#[derive(Debug, Clone)]
pub struct ClientOptions {
    /// Goes in the User-Agent, so the node's approval card names a machine.
    pub version: String,
    pub hostname: String,
    pub poll_interval: Duration,
    pub timeout: Duration,
    pub delivery_timeout: Duration,
}

impl ClientOptions {
    pub fn new(version: impl Into<String>, hostname: impl Into<String>) -> Self {
        Self {
            version: version.into(),
            hostname: hostname.into(),
            poll_interval: DEFAULT_POLL_INTERVAL,
            timeout: NODE_CALL_TIMEOUT,
            delivery_timeout: NODE_DELIVERY_TIMEOUT,
        }
    }
}

pub struct NodeClient<T, W> {
    pub transport: T,
    pub wiring: W,
    pub options: ClientOptions,
}

impl<T: Transport, W: NodeWiring> NodeClient<T, W> {
    pub fn new(transport: T, wiring: W, options: ClientOptions) -> Self {
        Self { transport, wiring, options }
    }

    fn headers(&self, token: Option<&str>, extra: Vec<(String, String)>) -> Vec<(String, String)> {
        let user_agent = format!("Topics/{} ({})", self.options.version, self.options.hostname);
        let mut headers: Vec<(String, String)> = vec![("User-Agent".into(), user_agent), ("Accept".into(), "application/json".into())];
        if let Some(token) = token.filter(|t| !t.is_empty()) {
            headers.push(("Cookie".into(), format!("{NODE_SESSION_COOKIE}={token}")));
        }
        // Every call carries the primary's epoch, so a node refuses a replaced primary.
        for (name, value) in self.wiring.outgoing_headers().into_iter().chain(extra) {
            headers.retain(|(n, _)| !n.eq_ignore_ascii_case(&name));
            headers.push((name, value));
        }
        headers
    }

    fn delegated(capability: Option<&str>) -> Vec<(String, String)> {
        capability.map(|c| (CAPABILITY_HEADER.to_string(), c.to_string())).into_iter().collect()
    }

    /// One request, with the thrown-or-answered split applied once for everybody.
    async fn call(&self, method: &'static str, url: String, headers: Vec<(String, String)>, body: Option<Vec<u8>>, what: &str, timeout: Duration) -> Result<FetchResponse, NodeCallError> {
        let request = FetchRequest { method, url: url.clone(), headers, body, timeout };
        let res = match self.transport.fetch(request).await {
            Ok(res) => res,
            Err(text) => return Err(fail(reason_from_thrown(&text), format!("{what}: {text}"), None)),
        };
        let node_route = is_node_route(&url);
        if node_route {
            self.wiring.note_node_answer(&url, &res.headers);
        }
        if !(200..300).contains(&res.status) {
            return Err(self.error_from_response(&res, what, &url, node_route));
        }
        Ok(res)
    }

    fn error_from_response(&self, res: &FetchResponse, what: &str, url: &str, node_route: bool) -> NodeCallError {
        let body = json_of(res).ok().filter(|v| v.is_object() || v.is_array()).unwrap_or_else(|| Value::Object(Map::new()));
        if res.status == 409 && node_route {
            self.wiring.report_stale_answer(url, &body);
        }
        let error = body.get("error");
        let detail = error.filter(|e| truthy(Some(e))).map(|e| format!(": {}", jsval::to_string(e))).unwrap_or_default();
        let message = format!("{what} answered {}{detail}", res.status);
        let code = body.get("code").and_then(Value::as_str);
        let error = error.and_then(Value::as_str);
        use NodeFailureReason::*;
        let status = res.status;
        let reason = if code == Some("host_not_allowed") || (status == 403 && error == Some("host not allowed")) {
            HostNotAllowed
        } else if code == Some("no_such_repo") || error == Some("no_such_repo") {
            NoSuchRepo
        } else if code == Some("branch_unreachable") {
            BranchUnreachable
        } else if status == 401 || status == 403 {
            Unauthorized
        } else if status == 413 {
            PayloadTooLarge
        } else if status == 404 {
            NotFound
        } else if code == Some("project_paused") {
            Paused
        } else if code == Some("blocks_live_dependent") {
            BlockedCopy
        } else if code == Some("invalid_task_model") {
            ModelRejected
        } else if status == 400 || status == 422 {
            Rejected
        } else {
            ServerError
        };
        fail(reason, message, Some(status))
    }

    async fn call_json(&self, method: &'static str, url: String, headers: Vec<(String, String)>, body: Option<Vec<u8>>, what: &str, timeout: Duration) -> Result<(Value, u16), NodeCallError> {
        let res = self.call(method, url, headers, body, what, timeout).await?;
        match json_of(&res) {
            Ok(value) => Ok((value, res.status)),
            Err(error) => Err(server_error(format!("{what}: body is not JSON ({error})"), res.status)),
        }
    }

    async fn get_json(&self, url: String, token: Option<&str>, what: &str) -> Result<Value, NodeCallError> {
        let headers = self.headers(token, Vec::new());
        let (out, _) = self.call_json("GET", url, headers, None, what, self.options.timeout).await?;
        if out.is_null() {
            return Err(shape_error(what));
        }
        Ok(out)
    }

    pub async fn pair_request(&self, base_url: &str) -> Result<PairRequestResult, NodeCallError> {
        let headers = self.headers(None, self.wiring.pairing_headers());
        let url = format!("{base_url}/api/auth/pair/request");
        let (out, _) = self.call_json("POST", url, headers, None, "pair request", self.options.timeout).await?;
        if out.is_null() {
            return Err(shape_error("pair request"));
        }
        let (Some(request_id), Some(claim), Some(code)) = (string(&out["requestId"]), string(&out["claim"]), string(&out["code"])) else {
            return Err(server_error("pair request: answer is missing requestId, code or claim", 200));
        };
        Ok(PairRequestResult {
            request_id,
            code,
            claim,
            name: string(&out["name"]).unwrap_or_default(),
            expires_in_ms: if out["expiresInMs"].is_number() { out["expiresInMs"].clone() } else { Value::from(DEFAULT_PAIR_TTL_MS) },
        })
    }

    pub async fn pair_wait(&self, base_url: &str, request_id: &str, claim: &str, expires_in_ms: Option<f64>, max_polls: Option<u32>) -> Result<PairWaitResult, NodeCallError> {
        let deadline = self.wiring.now_ms() as f64 + expires_in_ms.unwrap_or(DEFAULT_PAIR_TTL_MS);
        let url = format!(
            "{base_url}/api/auth/pair/status?requestId={}&claim={}",
            encode_uri_component(request_id),
            encode_uri_component(claim)
        );
        let mut polls = 0;
        loop {
            polls += 1;
            let headers = self.headers(None, Vec::new());
            let res = self.call("GET", url.clone(), headers, None, "pair status", self.options.timeout).await?;
            let body = json_of(&res).map_err(|e| server_error(format!("pair status: body is not JSON ({e})"), res.status))?;
            if body.is_null() {
                return Err(shape_error("pair status"));
            }
            match body["state"].as_str() {
                Some("approved") => {
                    // The token travels only as the cookie, once.
                    let Some(token) = set_cookie(&res) else {
                        return Err(server_error("pair status: approved without a session cookie", res.status));
                    };
                    return Ok(PairWaitResult { state: "approved", token: Some(token), name: string(&body["name"]) });
                }
                Some("denied") => return Ok(PairWaitResult { state: "denied", token: None, name: None }),
                Some("expired") => return Ok(PairWaitResult { state: "expired", token: None, name: None }),
                _ => {}
            }
            if max_polls.is_some_and(|max| polls >= max) {
                return Ok(PairWaitResult { state: "pending", token: None, name: None });
            }
            if self.wiring.now_ms() as f64 >= deadline {
                return Ok(PairWaitResult { state: "expired", token: None, name: None });
            }
            tokio::time::sleep(self.options.poll_interval).await;
        }
    }

    pub async fn open_delegated_request(&self, base_url: &str, body: &Value) -> Result<OpenedRequest, NodeCallError> {
        let headers = self.headers(None, vec![("Content-Type".into(), "application/json".into())]);
        let url = format!("{base_url}/api/nodes/delegated-requests");
        let payload = jsval::stringify(body).into_bytes();
        let (out, _) = self.call_json("POST", url, headers, Some(payload), "delegated request", self.options.timeout).await?;
        if out.is_null() {
            return Err(shape_error("delegated request"));
        }
        let (Some(request_id), Some(claim), Some(code)) = (string(&out["requestId"]), string(&out["claim"]), string(&out["code"])) else {
            return Err(server_error("delegated request: answer is incomplete", 200));
        };
        let expires_in_ms = if out["expiresInMs"].is_number() { out["expiresInMs"].clone() } else { Value::from(DEFAULT_PAIR_TTL_MS) };
        Ok(OpenedRequest { request_id, claim, code, expires_in_ms })
    }

    fn request_url(base_url: &str, request_id: &str, tail: &str) -> String {
        format!("{base_url}/api/nodes/delegated-requests/{}{tail}", encode_uri_component(request_id))
    }

    pub async fn claim_delegated_request(&self, base_url: &str, request_id: &str, claim: &str) -> Result<DelegatedState, NodeCallError> {
        let url = Self::request_url(base_url, request_id, &format!("/claim?claim={}", encode_uri_component(claim)));
        let res = self.call("GET", url, self.headers(None, Vec::new()), None, "delegated claim", self.options.timeout).await?;
        let out = json_of(&res).map_err(NodeCallError::Other)?;
        if out.is_null() {
            return Err(shape_error("delegated claim"));
        }
        // `String(state)`: an array of one known word passes, as in Bun.
        let state = out.get("state").map(jsval::to_string).unwrap_or_else(|| "undefined".into());
        if !["pending", "approved", "active", "denied", "expired", "revoked"].contains(&state.as_str()) {
            return Err(server_error("delegated claim: invalid state", res.status));
        }
        let plain = DelegatedState { state: out["state"].clone(), token: None, authorization_id: None, expires_at: None, models: None };
        if out["state"] != "approved" {
            return Ok(plain);
        }
        let token = set_cookie(&res);
        let models: Option<Vec<String>> = out["models"].as_array().map(|a| a.iter().filter_map(string).collect());
        let expires_at = out["expiresAt"].is_number().then(|| out["expiresAt"].clone());
        if token.is_none() && models.is_some() {
            return Ok(DelegatedState { models, expires_at, ..plain });
        }
        let (Some(token), Some(authorization_id)) = (token, string(&out["authorizationId"])) else {
            return Err(server_error("delegated claim: approved without confined credential", res.status));
        };
        Ok(DelegatedState { token: Some(token), authorization_id: Some(authorization_id), expires_at, models, ..plain })
    }

    pub async fn acknowledge_delegated_request(&self, base_url: &str, request_id: &str, claim: &str) -> Result<(), NodeCallError> {
        let url = Self::request_url(base_url, request_id, &format!("/ack?claim={}", encode_uri_component(claim)));
        self.call("POST", url, self.headers(None, Vec::new()), None, "delegated acknowledgement", self.options.timeout).await?;
        Ok(())
    }

    pub async fn revoke_delegated_request(&self, base_url: &str, request_id: &str, token: Option<&str>, capability_id: Option<&str>, claim: Option<&str>) -> Result<(), NodeCallError> {
        let query = claim.filter(|c| !c.is_empty()).map(|c| format!("?claim={}", encode_uri_component(c))).unwrap_or_default();
        let url = Self::request_url(base_url, request_id, &query);
        let headers = self.headers(token, Self::delegated(capability_id.filter(|c| !c.is_empty())));
        self.call("DELETE", url, headers, None, "delegated revoke", self.options.timeout).await?;
        Ok(())
    }

    pub async fn create_run(&self, base_url: &str, token: &str, body: &Map<String, Value>, capability: Option<&str>) -> Result<String, NodeCallError> {
        let wire = wire_run_body(body, capability.is_some());
        assert_run_body_fits(&wire, NODE_RUN_BODY_LIMIT_BYTES)?;
        let payload = jsval::stringify(&Value::Object(wire)).into_bytes();
        let size = payload.len();
        let mut extra = vec![("Content-Type".to_string(), "application/json".to_string())];
        extra.extend(Self::delegated(capability));
        let route = if capability.is_some() { "delegated-runs" } else { "runs" };
        let url = format!("{base_url}/api/nodes/{route}");
        let sent = self.call_json("POST", url, self.headers(Some(token), extra), Some(payload), "create run", self.options.delivery_timeout).await;
        let (out, _) = sent.map_err(|error| match error {
            NodeCallError::Node(mut e) if e.reason == NodeFailureReason::PayloadTooLarge => {
                e.message = format!("{} (request body {size} bytes)", e.message);
                NodeCallError::Node(e)
            }
            other => other,
        })?;
        if out.is_null() {
            return Err(shape_error("create run"));
        }
        match string(&out["runId"]).filter(|id| !id.is_empty()) {
            Some(id) => Ok(id),
            None => Err(server_error("create run: answer has no runId", 200)),
        }
    }

    fn run_url(run: Run<'_>) -> String {
        let route = if run.capability.is_some() { "delegated-runs" } else { "runs" };
        format!("{}/api/nodes/{route}/{}", run.base_url, encode_uri_component(run.run_id))
    }

    pub async fn read_run(&self, run: Run<'_>, since: Option<&str>) -> Result<NodeRunReport, NodeCallError> {
        let query = since.filter(|s| !s.is_empty()).map(|s| format!("?since={}", encode_uri_component(s))).unwrap_or_default();
        let url = format!("{}{query}", Self::run_url(run));
        let headers = self.headers(Some(run.token), Self::delegated(run.capability));
        let (out, _) = self.call_json("GET", url, headers, None, "read run", self.options.timeout).await?;
        if out.is_null() {
            return Err(shape_error("read run"));
        }
        let comments = match out["comments"].as_array() {
            Some(items) => items.iter().map(run_comment).collect::<Result<_, _>>()?,
            None => Vec::new(),
        };
        Ok(NodeRunReport {
            status: string(&out["status"]).unwrap_or_else(|| "unknown".into()),
            dispatch_state: string(&out["dispatchState"]),
            dispatch_error: string(&out["dispatchError"]),
            comments,
            delivery_branch: string(&out["deliveryBranch"]),
            delivery_commit: string(&out["deliveryCommit"]),
            base_sha: string(&out["baseSha"]),
            stat: out["stat"].clone(),
            reason: string(&out["reason"]),
            archived: out["archived"] == Value::Bool(true),
            requires: self.wiring.requires_from_wire(&out["requires"]),
            usage: run_usage(&out["usage"]),
            alive_at: out["aliveAt"].as_f64().filter(|v| v.is_finite()),
            doing: out["doing"].is_object().then(|| out["doing"].clone()),
        })
    }

    pub async fn fetch_bundle(&self, run: Run<'_>) -> Result<BundleResult, NodeCallError> {
        let mut extra = vec![("Accept".to_string(), "application/octet-stream, application/json".to_string())];
        extra.extend(Self::delegated(run.capability));
        let url = format!("{}/bundle", Self::run_url(run));
        let res = self.call("GET", url, self.headers(Some(run.token), extra), None, "fetch bundle", self.options.delivery_timeout).await?;
        // "Nothing to deliver" is a JSON answer, the branch is raw bytes.
        if res.header("content-type").unwrap_or_default().to_ascii_lowercase().contains("application/json") {
            let body = json_of(&res).map_err(|e| server_error(format!("fetch bundle: body is not JSON ({e})"), res.status))?;
            if body.is_null() {
                return Err(shape_error("fetch bundle"));
            }
            if body["empty"] == Value::Bool(true) {
                return Ok(BundleResult::Empty { base_sha: body["baseSha"].as_str().map(str::to_string) });
            }
            return Err(server_error("fetch bundle: JSON answer that is not {empty:true}", res.status));
        }
        res.body.map(BundleResult::Bytes).map_err(NodeCallError::Other)
    }

    /// `None`: the node has nothing at that path.
    pub async fn fetch_media(&self, run: Run<'_>, path: &str) -> Result<Option<Vec<u8>>, NodeCallError> {
        let url = format!("{}/media?path={}", Self::run_url(run), encode_uri_component(path));
        let headers = self.headers(Some(run.token), Self::delegated(run.capability));
        match self.call("GET", url, headers, None, "fetch media", self.options.timeout).await {
            Ok(res) => res.body.map(Some).map_err(NodeCallError::Other),
            Err(e) if e.node().is_some_and(|n| matches!(n.status, Some(403 | 404))) => Ok(None),
            Err(e) => Err(e),
        }
    }

    pub async fn cancel_run(&self, run: Run<'_>) -> Result<(), NodeCallError> {
        let headers = self.headers(Some(run.token), Self::delegated(run.capability));
        self.call("DELETE", Self::run_url(run), headers, None, "cancel run", self.options.timeout).await?;
        Ok(())
    }

    /// `[{ runId, originTaskId }]`: the runs the node still holds open, each with its card here.
    pub async fn open_runs(&self, base_url: &str, token: &str) -> Result<Vec<Value>, NodeCallError> {
        let out = self.get_json(format!("{base_url}/api/nodes/runs"), Some(token), "open runs").await?;
        Ok(out["runs"].as_array().cloned().unwrap_or_default())
    }

    /// The person's answers to what the run's agent asked, without stopping it. `closed`: it withdrew the question.
    /// `no_road`: a node built before this route.
    pub async fn answer_run(&self, run: Run<'_>, answers: &Value) -> Result<&'static str, NodeCallError> {
        let headers = self.headers(Some(run.token), vec![("Content-Type".into(), "application/json".into())]);
        let body = Some(jsval::stringify(&serde_json::json!({ "answers": answers })).into_bytes());
        match self.call("POST", format!("{}/answers", Self::run_url(run)), headers, body, "answer run", self.options.timeout).await {
            Ok(_) => Ok("taken"),
            Err(NodeCallError::Node(e)) if e.status == Some(409) => Ok("closed"),
            Err(NodeCallError::Node(e)) if matches!(e.status, Some(403 | 404)) => Ok("no_road"),
            Err(error) => Err(error),
        }
    }

    pub async fn read_version(&self, base_url: &str, token: &str) -> Result<NodeVersion, NodeCallError> {
        let out = self.get_json(format!("{base_url}/api/version"), Some(token), "read version").await?;
        let amount = |k: &str| out[k].as_f64().filter(|v| v.is_finite() && *v >= 0.0);
        // A name from outside: control characters out, a DNS-sized ceiling.
        let hostname = self.wiring.strip_ctrl(&out["hostname"]).map(|s| jsval::slice16(&s, 0, 253)).filter(|s| !s.is_empty());
        Ok(NodeVersion {
            version: string(&out["version"]).filter(|v| !v.is_empty()),
            worktree_standard: out["worktreeStandard"].as_f64() == Some(1.0),
            hostname,
            free_memory_mb: amount("freeMemoryMb"),
            free_disk_gb: amount("freeDiskGb"),
            resource_report: out["resourceReport"].as_f64() == Some(1.0),
            cpu_busy_percent: amount("cpuBusyPercent").filter(|v| *v <= 100.0),
        })
    }

    pub async fn worktree_summary(&self, base_url: &str, token: &str, list: bool) -> Result<NodeWorktreeReport, NodeCallError> {
        let query = if list { "?list=1" } else { "" };
        let out = self.get_json(format!("{base_url}/api/nodes/worktrees{query}"), Some(token), "worktree summary").await?;
        let summary = Some(&out["summary"]).filter(|s| s.is_object() || s.is_array()).cloned().unwrap_or(Value::Null);
        let entries = list.then(|| if out["entries"].is_array() { out["entries"].clone() } else { Value::Null });
        Ok(NodeWorktreeReport { summary, entries })
    }

    /// Answers `{dryRun, before, after}`.
    pub async fn put_worktree_policy(&self, base_url: &str, token: &str, policy: &Map<String, Value>, dry_run: bool) -> Result<Value, NodeCallError> {
        let mut body = policy.clone();
        if dry_run {
            body.insert("dryRun".into(), Value::Bool(true));
        }
        let headers = self.headers(Some(token), vec![("Content-Type".into(), "application/json".into())]);
        let url = format!("{base_url}/api/nodes/worktree-policy");
        let payload = jsval::stringify(&Value::Object(body)).into_bytes();
        let (out, _) = self.call_json("PUT", url, headers, Some(payload), "worktree policy", self.options.timeout).await?;
        if out.is_null() {
            return Err(shape_error("worktree policy"));
        }
        let object = |k: &str| if out[k].is_null() { Value::Object(Map::new()) } else { out[k].clone() };
        let mut result = serde_json::json!({ "dryRun": out["dryRun"] == Value::Bool(true), "before": object("before"), "after": object("after") });
        // Absent on an older node.
        if out["gcModeLoosens"].is_boolean() {
            result["gcModeLoosens"] = out["gcModeLoosens"].clone();
        }
        Ok(result)
    }

    pub async fn worktree_gc(&self, base_url: &str, token: &str, dry_run: bool) -> Result<Value, NodeCallError> {
        let query = if dry_run { "?dryRun=1" } else { "" };
        let url = format!("{base_url}/api/nodes/worktrees/gc{query}");
        // The long deadline: an older node answers only when its pass is over.
        let headers = self.headers(Some(token), Vec::new());
        let (out, _) = self.call_json("POST", url, headers, None, "worktree cleanup", self.options.delivery_timeout).await?;
        Ok(out)
    }

    pub async fn capabilities(&self, base_url: &str, token: &str) -> Result<Value, NodeCallError> {
        let url = format!("{base_url}/api/nodes/capabilities");
        let headers = self.headers(Some(token), Vec::new());
        let (out, _) = self.call_json("GET", url, headers, None, "read capabilities", self.options.timeout).await?;
        Ok(self.wiring.capabilities_from_wire(&out))
    }

    pub async fn coding_models(&self, base_url: &str, token: &str) -> Result<Vec<String>, NodeCallError> {
        let out = self.get_json(format!("{base_url}/api/providers/snapshot"), Some(token), "read models").await?;
        let coding = self.wiring.coding_providers();
        let ready = ready_providers(&out, "read models")?;
        Ok(unique(
            ready
                .iter()
                .filter(|p| p["name"].as_str().is_some_and(|n| coding.iter().any(|c| c == n)))
                .filter_map(|p| p["models"].as_array())
                .flatten()
                .filter_map(string),
        ))
    }

    pub async fn coding_runtimes(&self, base_url: &str, token: &str) -> Result<Vec<String>, NodeCallError> {
        let out = self.get_json(format!("{base_url}/api/providers/snapshot"), Some(token), "read runtimes").await?;
        Ok(unique(ready_providers(&out, "read runtimes")?.iter().filter_map(|p| string(&p["name"]))))
    }
}

/// The bundle of a branch as the run body carries it.
pub fn bundle_base64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}
