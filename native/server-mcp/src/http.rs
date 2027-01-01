//! The one HTTP call the bridge tools make (`scripts/lib/topics-http.ts`).

use std::path::Path;
use std::time::Duration;

use reqwest::Method;
use serde_json::Value;

use crate::js;
use crate::server::Bridge;

/// What Bun's `fetch` says when nobody listens, and when the socket drops.
const REFUSED: &str = "Unable to connect. Is the computer able to access the url?";
const DROPPED: &str = "The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";

/// A tool's failure: the text the agent reads. `status` is set when the server
/// answered (`HttpAnswerError`).
#[derive(Debug, Clone, PartialEq)]
pub struct ToolError {
    pub message: String,
    pub status: Option<u16>,
}

impl<S: Into<String>> From<S> for ToolError {
    fn from(message: S) -> Self {
        ToolError { message: message.into(), status: None }
    }
}

impl ToolError {
    pub fn answer(status: u16, message: String) -> Self {
        ToolError { message, status: Some(status) }
    }
}

pub type Tool<T = String> = Result<T, ToolError>;

/// The daemon's own token, re-read on every request.
pub fn read_daemon_token(topics_home: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(topics_home.join("daemon-state.json")).ok()?;
    let token = serde_json::from_str::<Value>(&raw).ok()?.get("token")?.as_str()?.to_string();
    (token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit())).then_some(token)
}

pub fn client() -> reqwest::Client {
    // The server's certificate on the loopback is self-signed, and only that origin is called.
    // So no authority is ever asked: reading those of the system at each request was 1% of a
    // core at rest, and up to 6% in a burst.
    crate::outbound_client::client_builder().danger_accept_invalid_certs(true).tls_built_in_root_certs(false).no_proxy().build().unwrap_or_default()
}

pub fn said(error: &reqwest::Error) -> String {
    if error.is_connect() { REFUSED.into() } else { DROPPED.into() }
}

/// How one request is bounded and whether it may be sent twice.
#[derive(Default, Clone, Copy)]
pub struct Send {
    /// A budget of the caller, instead of the bridge's own. Never retried.
    pub budget: Option<Duration>,
    /// `None`: only a GET is sent again when no answer came.
    pub retry: Option<bool>,
    /// The turn's Stop drops the connection.
    pub stoppable: bool,
}

pub struct Response {
    pub status: u16,
    pub reason: String,
    /// `None`: the body did not arrive.
    pub body: Option<String>,
}

impl Bridge {
    pub(crate) fn auth_headers(&self) -> Vec<(String, String)> {
        let mut out = Vec::new();
        if let Some(home) = &self.args.topics_home {
            if let Some(token) = read_daemon_token(home) {
                out.push(("X-Daemon-Token".to_string(), token));
            }
            if !self.args.session_key.is_empty() {
                out.extend(self.ports.session_headers(home, &self.args.session_key));
            }
        }
        out
    }

    pub(crate) fn session_path(&self, rest: &str) -> String {
        format!("/api/sessions/{}{rest}", js::encode(&self.args.session_key))
    }

    /// One exchange; `Err` carries the detail of a request that never came back.
    pub(crate) async fn exchange(
        &self,
        method: &str,
        path: &str,
        headers: &[(String, String)],
        body: Option<&str>,
        timeout: Option<Duration>,
    ) -> Result<reqwest::Response, String> {
        let method = Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?;
        let mut request = self.client.request(method, format!("{}{path}", self.args.base_url));
        for (k, v) in headers {
            request = request.header(k, v);
        }
        if let Some(body) = body {
            request = request.body(body.to_string());
        }
        let sent = request.send();
        match timeout {
            // Covers the answer's head only: the body has its own deadline.
            Some(t) => match tokio::time::timeout(t, sent).await {
                Ok(r) => r.map_err(|e| said(&e)),
                Err(_) => Err(self.no_answer()),
            },
            None => sent.await.map_err(|e| said(&e)),
        }
    }

    pub(crate) fn no_answer(&self) -> String {
        format!("no answer in {}s", (self.timings.request.as_millis() as f64 / 1000.0).round())
    }

    async fn once(&self, method: &str, path: &str, headers: &[(String, String)], body: Option<&str>, deadline: Duration, stoppable: bool) -> Result<Response, String> {
        let all = async {
            let response = self.exchange(method, path, headers, body, None).await?;
            let status = response.status();
            let text = response.text().await.ok();
            Ok(Response { status: status.as_u16(), reason: status.canonical_reason().unwrap_or("").to_string(), body: text })
        };
        let bounded = async { tokio::time::timeout(deadline, all).await.unwrap_or_else(|_| Err(self.no_answer())) };
        if !stoppable {
            return bounded.await;
        }
        tokio::select! {
            r = bounded => r,
            _ = self.stopped() => Err(self.no_answer()),
        }
    }

    pub(crate) async fn http(&self, method: &str, path: &str, body: Option<&Value>, how: Send) -> Tool<Option<Value>> {
        let mut headers = self.auth_headers();
        if body.is_some() {
            headers.push(("Content-Type".into(), "application/json".into()));
        }
        headers.push(("X-Topics-Action-Origin".into(), "mcp".into()));
        let body = body.map(js::stringify);
        let deadline = how.budget.unwrap_or(self.timings.request);
        let lost = |detail: String| ToolError::from(format!("{method} {path}: {detail} (topics-app unreachable?)"));
        let may_retry = how.budget.is_none() && !(how.stoppable && self.is_stopped()) && how.retry.unwrap_or(method == "GET");

        let send = || self.once(method, path, &headers, body.as_deref(), deadline, how.stoppable);
        let response = match send().await {
            Ok(r) => r,
            Err(detail) if !may_retry => return Err(lost(detail)),
            Err(_) => send().await.map_err(lost)?,
        };
        let ok = (200..300).contains(&response.status);
        let Some(text) = response.body else {
            if !ok {
                return Err(ToolError::answer(response.status, format!("HTTP {}: {}", response.status, response.reason)));
            }
            return Err(lost(DROPPED.into()));
        };
        let parsed: Option<Value> = if text.is_empty() { None } else { serde_json::from_str(&text).ok() };
        let said = parsed.as_ref().and_then(|p| js::field(p, "error")).filter(|e| js::truthy(Some(e)));
        if !ok {
            let msg = match said {
                Some(e) => js::text(Some(e)),
                None if !text.is_empty() => text.clone(),
                None => response.reason.clone(),
            };
            let extra = parsed
                .as_ref()
                .and_then(|p| js::array(p, "available"))
                .map(|a| format!(" (available: {})", a.iter().map(|v| if v.is_null() { String::new() } else { js::text(Some(v)) }).collect::<Vec<_>>().join(", ")))
                .unwrap_or_default();
            let dupes: Vec<String> = parsed
                .as_ref()
                .and_then(|p| js::array(p, "duplicates"))
                .into_iter()
                .flatten()
                .filter_map(|d| {
                    let id = js::string(d, "id")?;
                    Some(match js::string(d, "text") {
                        Some(t) => format!("{id} «{t}»"),
                        None => id.to_string(),
                    })
                })
                .filter(|s| !s.is_empty())
                .collect();
            let twins = if dupes.is_empty() { String::new() } else { format!(". Card già aperte: {}", dupes.join("; ")) };
            return Err(ToolError::answer(response.status, format!("HTTP {}: {msg}{extra}{twins}", response.status)));
        }
        if let Some(e) = said {
            return Err(ToolError::answer(response.status, js::text(Some(e))));
        }
        Ok(parsed)
    }

    /// The answer, or `{}` when there is none: every field then reads as absent.
    pub(crate) async fn call(&self, method: &str, path: &str, body: Option<&Value>) -> Tool<Value> {
        Ok(self.http(method, path, body, Send::default()).await?.unwrap_or(Value::Null))
    }

    pub(crate) async fn get(&self, path: &str) -> Tool<Value> {
        self.call("GET", path, None).await
    }
}

/// `createOutageClock`: a gap longer than any awake attempt is the process
/// asleep, and counts as one attempt at most.
pub struct OutageClock {
    last: Option<i64>,
    down: i64,
    max_step: i64,
}

impl OutageClock {
    pub fn new(max_step: Duration) -> Self {
        OutageClock { last: None, down: 0, max_step: max_step.as_millis() as i64 }
    }

    pub fn reset(&mut self) {
        self.last = None;
        self.down = 0;
    }

    /// One more failed attempt at `now` (wall clock, ms); the outage so far.
    pub fn fail(&mut self, now: i64) -> i64 {
        if let Some(last) = self.last {
            self.down += (now - last).max(0).min(self.max_step);
        }
        self.last = Some(now);
        self.down
    }
}
