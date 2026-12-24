//! OAuth 2.1 for remote MCP servers (`mcp-oauth.ts`): discovery, dynamic client
//! registration, PKCE with a loopback redirect, refresh. No token, code or
//! response body is ever logged or put in an error.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use futures_util::future::{BoxFuture, FutureExt};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use topics_server_core::js;

use crate::access::auth::http_client;
use crate::access::{pretty, truthy};
use crate::ports::McpInheritance;

const AUTHORIZATION_WINDOW: Duration = Duration::from_secs(5 * 60);
const REFRESH_MARGIN_MS: f64 = 60_000.0;
const HTTP_TIMEOUT: Duration = Duration::from_secs(15);
const INCOMPLETE: (&str, &str) =
    ("Sign-in did not complete", "You can close this tab and try again from the MCP servers panel.");

#[derive(Debug, Clone, Default, PartialEq)]
pub struct BearerChallenge {
    pub resource_metadata_url: Option<String>,
    pub scope: Option<String>,
}

/// A `Bearer` challenge, or `None` for any other scheme.
pub fn parse_www_authenticate(header: Option<&str>) -> Option<BearerChallenge> {
    let trimmed = header.filter(|h| !h.is_empty())?.trim();
    let scheme = trimmed.get(..6)?;
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    if !scheme.eq_ignore_ascii_case("bearer") || trimmed[6..].starts_with(word) {
        return None;
    }
    let mut out = BearerChallenge::default();
    // The same pairs the TypeScript pattern finds: `name = "value"`.
    let Ok(params) = regex::Regex::new(r#"([a-zA-Z_][a-zA-Z0-9_-]*)\s*=\s*"([^"]*)""#) else { return Some(out) };
    for found in params.captures_iter(trimmed) {
        match &found[1] {
            "resource_metadata" => out.resource_metadata_url = Some(found[2].to_string()),
            "scope" => out.scope = Some(found[2].to_string()),
            _ => {}
        }
    }
    Some(out)
}

fn origin(url: &reqwest::Url) -> String {
    url.origin().ascii_serialization()
}

fn parse_url(url: &str) -> Result<reqwest::Url, String> {
    reqwest::Url::parse(url).map_err(|_| format!("invalid URL: {url}"))
}

/// Where an issuer's metadata can be: RFC 8414 first, then the appended shape.
pub fn authorization_server_metadata_urls(issuer: &str) -> Result<Vec<String>, String> {
    let url = parse_url(issuer)?;
    let path = url.path().trim_end_matches('/');
    let origin = origin(&url);
    let mut out = vec![
        format!("{origin}/.well-known/oauth-authorization-server{path}"),
        format!("{origin}/.well-known/openid-configuration{path}"),
    ];
    if !path.is_empty() {
        out.push(format!("{origin}{path}/.well-known/oauth-authorization-server"));
        out.push(format!("{origin}{path}/.well-known/openid-configuration"));
    }
    out.dedup();
    Ok(out)
}

async fn fetch_json(url: &str, body: Option<&Value>) -> Result<Value, String> {
    let client = http_client(url);
    let request = match body {
        Some(body) => client.post(url).header("content-type", "application/json").body(js::stringify(body)),
        None => client.get(url),
    };
    let res = request.timeout(HTTP_TIMEOUT).send().await.map_err(|e| e.without_url().to_string())?;
    if !res.status().is_success() {
        return Err(format!("{url}: HTTP {}", res.status().as_u16()));
    }
    res.json().await.map_err(|e| e.without_url().to_string())
}

struct AuthServer {
    issuer: String,
    authorization_endpoint: String,
    token_endpoint: String,
    registration_endpoint: Option<String>,
}

async fn discover_authorization_server(issuer: &str) -> Result<AuthServer, String> {
    let mut failed = 0;
    for candidate in authorization_server_metadata_urls(issuer)? {
        let Ok(doc) = fetch_json(&candidate, None).await else {
            failed += 1;
            continue;
        };
        let text = |key: &str| doc.get(key).and_then(Value::as_str).map(str::to_string);
        let authorization_endpoint = text("authorization_endpoint").unwrap_or_default();
        let token_endpoint = text("token_endpoint").unwrap_or_default();
        if authorization_endpoint.is_empty() || token_endpoint.is_empty() {
            continue;
        }
        return Ok(AuthServer {
            issuer: text("issuer").unwrap_or_else(|| issuer.to_string()),
            authorization_endpoint,
            token_endpoint,
            registration_endpoint: text("registration_endpoint"),
        });
    }
    let tried = if failed == 0 { "every".to_string() } else { failed.to_string() };
    Err(format!("no OAuth metadata at {issuer} (tried {tried} well-known path)"))
}

/// The authorization server and scope for an MCP url.
async fn discover_protected_resource(mcp_url: &str, challenge: Option<&BearerChallenge>) -> Result<(String, String), String> {
    let named = challenge.and_then(|c| c.resource_metadata_url.clone()).filter(|u| !u.is_empty());
    let metadata_url = match named {
        Some(url) => url,
        None => format!("{}/.well-known/oauth-protected-resource", origin(&parse_url(mcp_url)?)),
    };
    let doc = fetch_json(&metadata_url, None).await?;
    let strings = |key: &str| -> Vec<String> {
        let items = doc.get(key).and_then(Value::as_array);
        items.into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect()
    };
    let Some(first) = strings("authorization_servers").into_iter().find(|s| !s.is_empty()) else {
        return Err(format!("{metadata_url}: no authorization_servers"));
    };
    let scope = challenge
        .and_then(|c| c.scope.clone())
        .filter(|s| !s.is_empty())
        .or_else(|| Some(strings("scopes_supported").join(" ")).filter(|s| !s.is_empty()))
        .unwrap_or_else(|| "openid offline_access".into());
    Ok((first, scope))
}

/// Asks the MCP url itself by making the call that gets refused.
async fn challenge_from_mcp_url(mcp_url: &str) -> Option<BearerChallenge> {
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} });
    let res = http_client(mcp_url)
        .post(mcp_url)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .body(js::stringify(&body))
        .timeout(HTTP_TIMEOUT)
        .send()
        .await
        .ok()?;
    parse_www_authenticate(res.headers().get("www-authenticate").and_then(|v| v.to_str().ok()))
}

fn base64url(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn random_token(bytes: usize) -> Result<String, String> {
    let mut buffer = vec![0u8; bytes];
    getrandom::fill(&mut buffer).map_err(|e| e.to_string())?;
    Ok(base64url(&buffer))
}

pub fn pkce_challenge(verifier: &str) -> String {
    base64url(&Sha256::digest(verifier.as_bytes()))
}

/// `(verifier, challenge)`, S256 only.
pub fn create_pkce_pair() -> Result<(String, String), String> {
    let verifier = random_token(32)?;
    let challenge = pkce_challenge(&verifier);
    Ok((verifier, challenge))
}

struct TokenAnswer {
    access_token: String,
    refresh_token: Option<String>,
    expires_at: i64,
}

/// Only the `error` code is reported: the body can echo a code or a token.
async fn post_token(endpoint: &str, form: &[(&str, &str)]) -> Result<TokenAnswer, String> {
    let res = http_client(endpoint)
        .post(endpoint)
        .header("accept", "application/json")
        .form(form)
        .timeout(HTTP_TIMEOUT)
        .send()
        .await
        .map_err(|e| e.without_url().to_string())?;
    let status = res.status();
    let doc: Value = res.json().await.unwrap_or(Value::Null);
    let text = |key: &str| doc.get(key).and_then(Value::as_str).map(str::to_string);
    if !status.is_success() {
        let code = text("error").unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
        return Err(format!("token endpoint refused the request ({code})"));
    }
    let Some(access_token) = text("access_token").filter(|t| !t.is_empty()) else {
        return Err("token endpoint returned no access_token".into());
    };
    let expires_in = doc.get("expires_in").and_then(|v| v.as_f64().or_else(|| v.as_str()?.trim().parse().ok()));
    let expires_at = expires_in
        .filter(|s| s.is_finite() && *s > 0.0)
        .map_or(0, |s| js::now_ms() + (s * 1000.0) as i64);
    Ok(TokenAnswer { access_token, refresh_token: text("refresh_token"), expires_at })
}

// ---- the store on disk -----------------------------------------------------

struct Store {
    servers: Map<String, Value>,
    issuers: Map<String, Value>,
}

/// Where `mcp-oauth.json` lives, resolved on every call.
pub type AppDataDir = Arc<dyn Fn() -> PathBuf + Send + Sync>;

struct Inner {
    data_dir: AppDataDir,
    inheritance: Arc<dyn McpInheritance>,
}

#[derive(Clone)]
pub struct McpOAuth {
    inner: Arc<Inner>,
}

pub struct McpAuthorizationStart {
    /// Where the person has to go; the caller opens it.
    pub authorize_url: String,
    /// True once the tokens are on disk.
    pub completion: BoxFuture<'static, bool>,
}

impl McpOAuth {
    pub fn new(data_dir: AppDataDir, inheritance: Arc<dyn McpInheritance>) -> Self {
        Self { inner: Arc::new(Inner { data_dir, inheritance }) }
    }

    fn store_path(&self) -> PathBuf {
        (self.inner.data_dir)().join("mcp-oauth.json")
    }

    fn read_store(&self) -> Store {
        let raw = std::fs::read(self.store_path()).ok();
        let raw: Value = raw.and_then(|b| serde_json::from_str(&String::from_utf8_lossy(&b)).ok()).unwrap_or(Value::Null);
        let object = |key: &str| raw.get(key).and_then(Value::as_object).cloned().unwrap_or_default();
        Store { servers: object("servers"), issuers: object("issuers") }
    }

    /// Temp beside the target (rename stays on one volume), owner-only.
    fn write_store(&self, store: Store) -> Result<(), String> {
        let path = self.store_path();
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let tmp = PathBuf::from(format!("{}.{}.tmp", path.display(), std::process::id()));
        let body = pretty(&json!({ "servers": store.servers, "issuers": store.issuers }));
        let written = write_private(&tmp, body.as_bytes()).and_then(|()| std::fs::rename(&tmp, &path));
        written.map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            e.to_string()
        })
    }

    /// One registered client per issuer, reused.
    async fn client_id_for(&self, meta: &AuthServer, redirect_uri: &str) -> Result<String, String> {
        let cached = self.read_store().issuers.get(&meta.issuer).and_then(|i| i.get("clientId")?.as_str().map(str::to_string));
        if let Some(cached) = cached.filter(|c| !c.is_empty()) {
            return Ok(cached);
        }
        let Some(endpoint) = meta.registration_endpoint.as_deref().filter(|e| !e.is_empty()) else {
            return Err(format!("{}: no registration_endpoint and no client registered", meta.issuer));
        };
        let request = json!({
            "client_name": "Topics",
            "redirect_uris": [redirect_uri],
            "token_endpoint_auth_method": "none",
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
        });
        let doc = fetch_json(endpoint, Some(&request)).await?;
        let Some(client_id) = doc.get("client_id").and_then(Value::as_str).filter(|c| !c.is_empty()) else {
            return Err(format!("{endpoint}: registration returned no client_id"));
        };
        let mut store = self.read_store();
        store.issuers.insert(meta.issuer.clone(), json!({ "clientId": client_id }));
        self.write_store(store)?;
        Ok(client_id.to_string())
    }

    fn configured_http_url(&self, server: &str) -> Option<String> {
        let def = self.inner.inheritance.resolve().servers?.remove(server)?;
        def.get("url")?.as_str().filter(|u| !u.is_empty()).map(str::to_string)
    }

    /// Everything that can fail for a reason worth showing is awaited here; the
    /// callback listener lives until the redirect or five minutes.
    pub async fn start_authorization(&self, server: &str) -> Result<McpAuthorizationStart, String> {
        let Some(mcp_url) = self.configured_http_url(server) else {
            return Err(format!("server '{server}' is not a configured http MCP server"));
        };
        let challenge = challenge_from_mcp_url(&mcp_url).await;
        let (authorization_server, scope) = discover_protected_resource(&mcp_url, challenge.as_ref()).await?;
        let meta = discover_authorization_server(&authorization_server).await?;
        let (verifier, code_challenge) = create_pkce_pair()?;
        let state = random_token(16)?;

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|e| e.to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let redirect_uri = format!("http://127.0.0.1:{port}/callback");
        let client_id = self.client_id_for(&meta, &redirect_uri).await?;
        let authorize_url = authorize_url(
            &meta.authorization_endpoint,
            &[
                ("response_type", "code"),
                ("client_id", &client_id),
                ("redirect_uri", &redirect_uri),
                ("state", &state),
                ("code_challenge", &code_challenge),
                ("code_challenge_method", "S256"),
                ("scope", &scope),
                // RFC 8707: an audience-bound token.
                ("resource", &mcp_url),
            ],
        )?;

        let (settle, settled) = oneshot::channel::<bool>();
        let exchange = Arc::new(Exchange {
            oauth: self.clone(),
            server: server.to_string(),
            issuer: meta.issuer,
            token_endpoint: meta.token_endpoint,
            client_id,
            redirect_uri,
            verifier,
            state,
            mcp_url,
            settle: Mutex::new(Some(settle)),
        });
        let completion = async move { settled.await.unwrap_or(false) }.boxed().shared();
        let done = completion.clone();
        tokio::spawn(async move {
            let deadline = tokio::time::sleep(AUTHORIZATION_WINDOW);
            tokio::pin!(deadline);
            let done = done;
            tokio::pin!(done);
            loop {
                tokio::select! {
                    _ = &mut deadline => break,
                    _ = &mut done => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { break };
                        tokio::spawn(serve_callback(stream, exchange.clone()));
                    }
                }
            }
            exchange.finish(false);
        });
        Ok(McpAuthorizationStart { authorize_url, completion: completion.boxed() })
    }

    /// The `Authorization` header of one server, or `None` when nothing usable
    /// is stored. A failed refresh leaves the record alone.
    pub async fn authorization_header(&self, server: &str, force_refresh: bool) -> Option<String> {
        let entry = self.read_store().servers.remove(server).filter(|e| truthy(Some(e)))?;
        let text = |key: &str| entry.get(key).and_then(Value::as_str).unwrap_or("").to_string();
        let bearer = format!("Bearer {}", text("accessToken"));
        let expires_at = entry.get("expiresAt").and_then(Value::as_f64).unwrap_or(0.0);
        let spent = expires_at > 0.0 && expires_at - js::now_ms() as f64 <= REFRESH_MARGIN_MS;
        if !force_refresh && !spent {
            return Some(bearer);
        }
        let refresh_token = text("refreshToken");
        if refresh_token.is_empty() {
            return (!force_refresh).then_some(bearer);
        }
        let (endpoint, client_id, resource) = (text("tokenEndpoint"), text("clientId"), text("resource"));
        let oauth = self.clone();
        let server = server.to_string();
        // Its own task: a cancelled mount must not lose a rotated refresh token.
        tokio::spawn(async move {
            let form = [
                ("grant_type", "refresh_token"),
                ("refresh_token", refresh_token.as_str()),
                ("client_id", client_id.as_str()),
                ("resource", resource.as_str()),
            ];
            let token = post_token(&endpoint, &form).await.ok()?;
            let mut store = oauth.read_store();
            if let Some(current) = store.servers.get_mut(&server).and_then(Value::as_object_mut) {
                current.insert("accessToken".into(), Value::from(token.access_token.as_str()));
                if let Some(rotated) = token.refresh_token.filter(|t| !t.is_empty()) {
                    current.insert("refreshToken".into(), Value::from(rotated));
                }
                current.insert("expiresAt".into(), Value::from(token.expires_at));
                oauth.write_store(store).ok()?;
            }
            Some(format!("Bearer {}", token.access_token))
        })
        .await
        .ok()
        .flatten()
    }
}

fn write_private(path: &Path, body: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)?.write_all(body)?;
    #[cfg(unix)]
    std::fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
    Ok(())
}

/// `URL.searchParams.set` for each pair over the endpoint's own query.
fn authorize_url(endpoint: &str, params: &[(&str, &str)]) -> Result<String, String> {
    let mut url = parse_url(endpoint)?;
    let mut pairs: Vec<(String, String)> = url.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
    for (key, value) in params {
        match pairs.iter().position(|(k, _)| k == key) {
            Some(at) => {
                pairs[at].1 = value.to_string();
                let mut i = 0;
                pairs.retain(|(k, _)| {
                    i += 1;
                    k != key || i - 1 <= at
                });
            }
            None => pairs.push((key.to_string(), value.to_string())),
        }
    }
    url.query_pairs_mut().clear().extend_pairs(pairs);
    Ok(url.to_string())
}

struct Exchange {
    oauth: McpOAuth,
    server: String,
    issuer: String,
    token_endpoint: String,
    client_id: String,
    redirect_uri: String,
    verifier: String,
    state: String,
    mcp_url: String,
    settle: Mutex<Option<oneshot::Sender<bool>>>,
}

impl Exchange {
    fn finish(&self, ok: bool) {
        if let Some(settle) = self.settle.lock().unwrap_or_else(|p| p.into_inner()).take() {
            let _ = settle.send(ok);
        }
    }

    async fn store(&self, code: &str) -> Result<(), String> {
        let form = [
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", &self.redirect_uri),
            ("client_id", &self.client_id),
            ("code_verifier", &self.verifier),
            ("resource", &self.mcp_url),
        ];
        let token = post_token(&self.token_endpoint, &form).await?;
        let mut entry = Map::new();
        entry.insert("issuer".into(), Value::from(self.issuer.as_str()));
        entry.insert("clientId".into(), Value::from(self.client_id.as_str()));
        entry.insert("accessToken".into(), Value::from(token.access_token));
        if let Some(refresh) = token.refresh_token {
            entry.insert("refreshToken".into(), Value::from(refresh));
        }
        entry.insert("expiresAt".into(), Value::from(token.expires_at));
        entry.insert("resource".into(), Value::from(self.mcp_url.as_str()));
        entry.insert("tokenEndpoint".into(), Value::from(self.token_endpoint.as_str()));
        let mut store = self.oauth.read_store();
        store.servers.insert(self.server.clone(), Value::Object(entry));
        self.oauth.write_store(store)
    }

    /// The page for one callback url.
    async fn callback(&self, url: &reqwest::Url) -> (&'static str, &'static str) {
        let get = |key: &str| url.query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned()).filter(|v| !v.is_empty());
        let code = get("code");
        // The state is the whole defence against a forged callback.
        let forged = get("state").as_deref() != Some(&self.state);
        let ok = match code {
            Some(code) if get("error").is_none() && !forged => self.store(&code).await.is_ok(),
            _ => false,
        };
        self.finish(ok);
        if ok {
            ("You are signed in", "You can close this tab and go back to Topics.")
        } else {
            INCOMPLETE
        }
    }
}

fn callback_page((title, detail): (&str, &str)) -> String {
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>Topics</title>\
<style>body{{font-family:system-ui,sans-serif;background:#101014;color:#e6e6ea;\
display:flex;align-items:center;justify-content:center;height:100vh;margin:0}}\
div{{text-align:center;max-width:28rem;padding:0 1.5rem}}h1{{font-size:1.05rem;font-weight:600;margin:0 0 .5rem}}\
p{{font-size:.85rem;color:#9a9aa6;margin:0;line-height:1.5}}</style></head>\
<body><div><h1>{title}</h1><p>{detail}</p></div></body></html>"
    )
}

/// One request of the loopback listener: the head is all it needs.
async fn serve_callback(mut stream: TcpStream, exchange: Arc<Exchange>) {
    let mut head = Vec::new();
    let read = async {
        let mut chunk = [0u8; 2048];
        while head.len() < 64 * 1024 && !head.windows(4).any(|w| w == b"\r\n\r\n") {
            match stream.read(&mut chunk).await {
                Ok(n) if n > 0 => head.extend_from_slice(&chunk[..n]),
                _ => break,
            }
        }
    };
    if tokio::time::timeout(HTTP_TIMEOUT, read).await.is_err() {
        return;
    }
    let text = String::from_utf8_lossy(&head);
    let target = text.split_whitespace().nth(1).unwrap_or("");
    let url = reqwest::Url::parse(&format!("http://127.0.0.1{target}")).ok().filter(|u| u.path() == "/callback");
    let response = match url {
        Some(url) => {
            let page = callback_page(exchange.callback(&url).await);
            format!(
                "HTTP/1.1 200 OK\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{page}",
                page.len()
            )
        }
        None => "HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n".to_string(),
    };
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}
