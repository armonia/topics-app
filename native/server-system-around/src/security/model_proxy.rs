//! `services/model-proxy.ts`: lets the CLI of a paired node send its model calls
//! through this Topics. A dedicated loopback listener, two POST paths, nothing else.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use axum::body::{Body, Bytes};
use axum::extract::{Request, State};
use axum::response::Response;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures_util::StreamExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{js, ports::ModelUpstream};

const HASH_SUFFIX: &str = ".model-token.sha256";
pub const MAX_BODY_BYTES: usize = 32 * 1024 * 1024;
pub const HOP_BY_HOP: [&str; 9] = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];
const DROPPED_REQUEST: [&str; 6] = ["authorization", "x-api-key", "cookie", "host", "content-length", "accept-encoding"];
const DROPPED_RESPONSE: [&str; 2] = ["content-length", "content-encoding"];

fn is_machine_id(id: &str) -> bool {
    (1..=128).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `<stateDir>/nodes/<machineId>.model-token.sha256`.
pub fn model_token_path(state_dir: &Path, machine_id: &str) -> Result<PathBuf, String> {
    if !is_machine_id(machine_id) {
        return Err(format!("modelTokenPath: machine id \"{machine_id}\" is not a file name"));
    }
    Ok(state_dir.join("nodes").join(format!("{machine_id}{HASH_SUFFIX}")))
}

fn set_mode(path: &Path, mode: u32) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(mode))
    }
    #[cfg(not(unix))]
    {
        let _ = (path, mode);
        Ok(())
    }
}

/// A fresh token; only its hash is stored, and the old one stops working.
pub fn mint_model_token(state_dir: &Path, machine_id: &str) -> Result<String, String> {
    let file = model_token_path(state_dir, machine_id)?;
    let dir = state_dir.join("nodes");
    let mut random = [0u8; 32];
    getrandom::getrandom(&mut random).map_err(|e| e.to_string())?;
    let token = format!("tmt_{}", URL_SAFE_NO_PAD.encode(random));
    let io = |e: std::io::Error| e.to_string();
    fs::create_dir_all(&dir).map_err(io)?;
    set_mode(&dir, 0o700).map_err(io)?;
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    // Private from the start, as `writeFileSync` with a mode.
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let line = format!("{}\n", js::hex(&Sha256::digest(&token)));
    options.open(&file).and_then(|mut f| std::io::Write::write_all(&mut f, line.as_bytes())).map_err(io)?;
    set_mode(&file, 0o600).map_err(io)?;
    Ok(token)
}

/// `true` when there was a token.
pub fn revoke_model_token(state_dir: &Path, machine_id: &str) -> Result<bool, String> {
    let file = model_token_path(state_dir, machine_id)?;
    if !file.exists() {
        return Ok(false);
    }
    fs::remove_file(file).map_err(|e| e.to_string())?;
    Ok(true)
}

/// Every stored hash is compared, each in constant time.
pub fn machine_for_model_token(state_dir: &Path, presented: &str) -> Option<String> {
    let dir = state_dir.join("nodes");
    let mut names: Vec<String> = fs::read_dir(&dir).ok()?.flatten().filter_map(|e| e.file_name().into_string().ok()).collect();
    names.sort();
    let probe = Sha256::digest(presented);
    let mut found = None;
    for name in names {
        let Some(machine) = name.strip_suffix(HASH_SUFFIX).filter(|m| is_machine_id(m)) else { continue };
        let Ok(stored) = fs::read(dir.join(&name)) else { continue };
        if js::same_bytes(&js::unhex(js::trim(&String::from_utf8_lossy(&stored))), &probe) {
            found = Some(machine.to_string());
        }
    }
    found
}

fn answer(status: u16, headers: &[(String, String)], body: Body) -> Response {
    let mut response = Response::new(body);
    *response.status_mut() = axum::http::StatusCode::from_u16(status).unwrap_or(axum::http::StatusCode::BAD_GATEWAY);
    for (name, value) in headers {
        if let (Ok(name), Ok(value)) = (axum::http::HeaderName::try_from(name.as_str()), axum::http::HeaderValue::try_from(value.as_str())) {
            response.headers_mut().append(name, value);
        }
    }
    response
}

fn api_error(status: u16, kind: &str, message: &str) -> Response {
    let body = json!({ "type": "error", "error": { "type": kind, "message": message } }).to_string();
    let headers = [("content-type", "application/json"), ("cache-control", "no-store")].map(|(a, b)| (a.to_string(), b.to_string()));
    answer(status, &headers, Body::from(body))
}

/// Headers as `fetch` sees them: lower case, repeats joined, in name order.
fn joined(headers: &axum::http::HeaderMap) -> BTreeMap<String, String> {
    let mut out: BTreeMap<String, String> = BTreeMap::new();
    for (name, value) in headers {
        let value = String::from_utf8_lossy(value.as_bytes()).into_owned();
        out.entry(name.as_str().to_string())
            .and_modify(|all| {
                all.push_str(", ");
                all.push_str(&value)
            })
            .or_insert(value);
    }
    out
}

fn presented_token(headers: &BTreeMap<String, String>) -> Option<String> {
    let bearer = headers.get("authorization").and_then(|v| {
        let (scheme, rest) = v.split_at_checked(6)?;
        let token = js::trim(rest);
        let spaced = rest.starts_with(char::is_whitespace);
        (scheme.eq_ignore_ascii_case("bearer") && spaced && !token.is_empty() && !token.contains(char::is_whitespace)).then(|| token.to_string())
    });
    bearer.or_else(|| headers.get("x-api-key").map(|v| js::trim(v).to_string()))
}

/// The caller's headers minus its credentials, with the OAuth beta guaranteed.
fn upstream_headers(headers: &BTreeMap<String, String>, access: &str, beta: &str) -> Vec<(String, String)> {
    let mut out: BTreeMap<String, String> = headers
        .iter()
        .filter(|(k, _)| !DROPPED_REQUEST.contains(&k.as_str()) && !HOP_BY_HOP.contains(&k.as_str()))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let mut betas: Vec<String> = out.get("anthropic-beta").map(|v| v.split(',').map(|b| js::trim(b).to_string()).filter(|b| !b.is_empty()).collect()).unwrap_or_default();
    for needed in beta.split(',') {
        if !betas.iter().any(|b| b == needed) {
            betas.push(needed.into());
        }
    }
    out.insert("anthropic-beta".into(), betas.join(","));
    out.insert("authorization".into(), format!("Bearer {access}"));
    out.into_iter().collect()
}

/// The body up to `cap` bytes, `None` beyond it.
async fn read_capped(declared: Option<&String>, body: Body, cap: usize) -> Option<Bytes> {
    if declared.and_then(|d| d.trim().parse::<f64>().ok()).is_some_and(|d| d.is_finite() && d > cap as f64) {
        return None;
    }
    let mut stream = body.into_data_stream();
    let mut all = Vec::new();
    while let Some(chunk) = stream.next().await {
        // A broken upload reads as what arrived, and fails to parse.
        let Ok(chunk) = chunk else { break };
        if all.len() + chunk.len() > cap {
            return None;
        }
        all.extend_from_slice(&chunk);
    }
    Some(all.into())
}

/// Refuses a caller that carries a lower primary epoch than ours.
pub type RejectStale = Arc<dyn Fn(&axum::http::HeaderMap) -> Option<Response> + Send + Sync>;

#[derive(Clone)]
pub struct ModelProxy {
    pub state_dir: PathBuf,
    pub upstream: Arc<dyn ModelUpstream>,
    pub max_body_bytes: usize,
    pub reject_stale: Option<RejectStale>,
}

impl ModelProxy {
    pub async fn handle(&self, request: Request) -> Response {
        let (head, body) = request.into_parts();
        let search = head.uri.query().filter(|q| !q.is_empty()).map(|q| format!("?{q}")).unwrap_or_default();
        let target = match (&head.method, head.uri.path()) {
            (&axum::http::Method::POST, "/v1/messages") => Some(format!("{}{search}", self.upstream.messages_url())),
            (&axum::http::Method::POST, "/v1/messages/count_tokens") => Some(format!("{}/count_tokens{search}", self.upstream.messages_url())),
            _ => None,
        };
        let Some(target) = target else { return api_error(404, "not_found_error", "Not found") };
        if let Some(stale) = self.reject_stale.as_ref().and_then(|reject| reject(&head.headers)) {
            return stale;
        }
        let headers = joined(&head.headers);
        let machine = presented_token(&headers)
            .filter(|t| !t.is_empty())
            .and_then(|t| machine_for_model_token(&self.state_dir, &t))
            .filter(|m| self.upstream.machine_exists(m));
        let Some(machine) = machine else { return api_error(401, "authentication_error", "Invalid or missing model token") };

        let started = Instant::now();
        let cap = self.max_body_bytes;
        let Some(body) = read_capped(headers.get("content-length"), body, cap).await else {
            return api_error(413, "request_too_large", &format!("Request body exceeds {cap} bytes"));
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&String::from_utf8_lossy(&body)) else {
            return api_error(400, "invalid_request_error", "Body must be JSON");
        };
        let Some(model) = parsed["model"].as_str().filter(|m| m.starts_with("claude-")) else {
            return api_error(400, "invalid_request_error", "Only claude-* models are served here");
        };
        let Some(mut access) = self.upstream.access_token().await.filter(|t| !t.is_empty()) else {
            return api_error(503, "api_error", "No Claude login on the coordinator");
        };

        let beta = self.upstream.beta_header();
        let send = |bearer: String| self.upstream.send(target.clone(), upstream_headers(&headers, &bearer, &beta), body.clone());
        let done = |status: u16| eprintln!("[ModelProxy] machine={machine} model={model} status={status} ms={}", started.elapsed().as_millis());
        let mut result = send(access.clone()).await;
        if result.as_ref().is_ok_and(|r| r.status == 401) {
            if let Some(renewed) = self.upstream.recover_after_401(access.clone()).await.filter(|t| !t.is_empty()) {
                access = renewed;
                result = send(access).await;
            }
        }
        match result {
            Ok(upstream) => {
                done(upstream.status);
                let headers: Vec<(String, String)> = upstream
                    .headers
                    .into_iter()
                    .map(|(k, v)| (k.to_ascii_lowercase(), v))
                    .filter(|(k, _)| !HOP_BY_HOP.contains(&k.as_str()) && !DROPPED_RESPONSE.contains(&k.as_str()))
                    .collect();
                let mut response = answer(upstream.status, &headers, upstream.body);
                // Bun names an untyped streamed body.
                response.headers_mut().entry(axum::http::header::CONTENT_TYPE).or_insert(axum::http::HeaderValue::from_static("application/octet-stream"));
                response
            }
            Err(error) => {
                done(502);
                api_error(502, "api_error", &format!("Upstream unreachable: {error}"))
            }
        }
    }
}

/// `TOPICS_MODEL_PROXY_PORT`, or `None`: the listener is off.
pub fn model_proxy_port(raw: Option<&str>) -> Option<u16> {
    let n: f64 = js::trim(raw.filter(|r| !r.is_empty())?).parse().ok()?;
    (n.fract() == 0.0 && (1.0..=65535.0).contains(&n)).then_some(n as u16)
}

/// The only place the proxy is served: loopback, its own port. Port 0 picks one.
pub async fn listen(port: u16, proxy: ModelProxy) -> std::io::Result<(u16, tokio::task::JoinHandle<()>)> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let port = listener.local_addr()?.port();
    let router = axum::Router::new().fallback(|State(proxy): State<ModelProxy>, request: Request| async move { proxy.handle(request).await }).with_state(proxy);
    let server = tokio::spawn(async move {
        if let Err(error) = axum::serve(listener, router).await {
            eprintln!("[ModelProxy] listener stopped: {error}");
        }
    });
    Ok((port, server))
}
