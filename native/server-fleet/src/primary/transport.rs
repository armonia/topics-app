//! The calls a switch makes to its receiver (`primaryTransport` of
//! `routes/primary-switch-trigger.ts`), with the same identity and epoch headers
//! as every call to a node.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use url::Url;

use super::role::PrimaryRole;
use super::switch_run::{CommitAnswer, ConfirmAnswer};
use crate::nodes::transport::{FetchRequest, FetchResponse, Transport};

pub const INCOMING_PATH: &str = "/api/nodes/primary/incoming";
pub const HAVE_PATH: &str = "/api/nodes/primary/have";
pub const COMMIT_PATH: &str = "/api/nodes/primary/commit";
pub const CONFIRM_PATH: &str = "/api/nodes/primary/confirm";
pub const CONFIRM_HEADER: &str = "x-topics-switch-confirm";

const UPLOAD_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const COMMIT_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const CONFIRM_TIMEOUT: Duration = Duration::from_secs(10);

/// The bundle carries the whole DB, node tokens and the licence: it leaves only
/// over an encrypted channel. `https:` anywhere, or plain `http:` to this
/// computer's loopback, which is what an ssh tunnel to the node looks like.
pub fn encrypted_channel_error(base_url: &str) -> Option<String> {
    let Ok(url) = Url::parse(base_url) else { return Some("the node address is not a URL".into()) };
    if url.scheme() == "https" {
        return None;
    }
    let host = url.host_str().unwrap_or("");
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if url.scheme() == "http" && matches!(bare, "127.0.0.1" | "::1" | "localhost") {
        return None;
    }
    let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
    Some(format!(
        "the node is reached over {}://{host}{port}, which is not encrypted: pair it over https or an ssh tunnel to 127.0.0.1",
        url.scheme()
    ))
}

pub struct PrimaryTransport<T: Transport> {
    pub transport: T,
    pub base_url: String,
    pub token: String,
    pub role: Arc<PrimaryRole>,
    pub user_agent: String,
}

fn ok(status: u16) -> bool {
    (200..300).contains(&status)
}

fn body_json(response: &FetchResponse) -> Option<Value> {
    response.body.as_ref().ok().and_then(|b| serde_json::from_slice(b).ok()).filter(|v: &Value| !v.is_null())
}

impl<T: Transport> PrimaryTransport<T> {
    fn headers(&self, extra: &[(&str, &str)]) -> Vec<(String, String)> {
        let mut headers = vec![("User-Agent".to_string(), self.user_agent.clone()), ("Cookie".to_string(), format!("topics_device={}", self.token))];
        headers.extend(self.role.outgoing_headers().into_iter().map(|(n, v)| (n.to_string(), v)));
        headers.extend(extra.iter().map(|(n, v)| (n.to_string(), v.to_string())));
        headers
    }

    async fn send(&self, method: &'static str, path: &str, headers: Vec<(String, String)>, body: Option<Vec<u8>>, timeout: Duration) -> Result<FetchResponse, String> {
        let url = format!("{}{path}", self.base_url);
        self.transport.fetch(FetchRequest { method, url, headers, body, timeout }).await
    }

    pub async fn upload(&self, name: &str, offset: u64, bytes: Vec<u8>) -> Result<(), String> {
        let encoded: String = url::form_urlencoded::byte_serialize(name.as_bytes()).collect::<String>().replace('+', "%20");
        let path = format!("{INCOMING_PATH}?name={encoded}&offset={offset}");
        let headers = self.headers(&[("content-type", "application/octet-stream")]);
        let res = self.send("PUT", &path, headers, Some(bytes), UPLOAD_TIMEOUT).await?;
        if ok(res.status) {
            return Ok(());
        }
        let text = res.body.map(|b| String::from_utf8_lossy(&b).chars().take(200).collect::<String>()).unwrap_or_default();
        Err(format!("upload of {name} at {offset}: HTTP {} {text}", res.status))
    }

    /// A refusal or any failure answers nothing, so everything ships, but the note says why.
    pub async fn already_there(&self, files: &[Value]) -> (Vec<String>, Option<String>) {
        let mut have = Vec::new();
        for slice in files.chunks(500) {
            let body = json!({ "files": slice }).to_string().into_bytes();
            let headers = self.headers(&[("content-type", "application/json")]);
            match self.send("POST", HAVE_PATH, headers, Some(body), COMMIT_TIMEOUT).await {
                Ok(res) if !ok(res.status) => {
                    let note = format!("the receiver refused the lookup of pre-copied files (HTTP {}); every file ships again", res.status);
                    return (Vec::new(), Some(note));
                }
                Ok(res) => {
                    let names = body_json(&res).and_then(|b| serde_json::from_value::<Vec<String>>(b.get("have")?.clone()).ok());
                    have.extend(names.unwrap_or_default());
                }
                Err(error) => return (Vec::new(), Some(format!("the lookup of pre-copied files failed ({error}); every file ships again"))),
            }
        }
        (have, None)
    }

    pub async fn commit(&self, manifest: &Value) -> CommitAnswer {
        let headers = self.headers(&[("content-type", "application/json")]);
        let body = manifest.to_string().into_bytes();
        let res = match self.send("POST", COMMIT_PATH, headers, Some(body), COMMIT_TIMEOUT).await {
            Ok(res) => res,
            Err(error) => return CommitAnswer::Unknown { error },
        };
        let body = body_json(&res).unwrap_or(Value::Null);
        if ok(res.status) && body["counts"].is_object() {
            return CommitAnswer::Accepted { counts: body["counts"].clone() };
        }
        // An explicit refusal names its code; anything else (5xx, a proxy page) is not a no.
        if let Some(code) = body["code"].as_str().filter(|_| (400..500).contains(&res.status)) {
            let error = body["error"].as_str().map_or_else(|| format!("HTTP {}", res.status), str::to_string);
            return CommitAnswer::Refused { code: code.into(), error };
        }
        CommitAnswer::Unknown { error: format!("HTTP {}", res.status) }
    }

    /// No device credential: after the restore the receiver runs on our DB, so the commit's secret is the proof.
    fn proof_headers(&self, secret: &str) -> Vec<(String, String)> {
        vec![("User-Agent".into(), self.user_agent.clone()), (CONFIRM_HEADER.into(), secret.into())]
    }

    pub async fn confirm(&self, secret: &str) -> ConfirmAnswer {
        // Restarting, or not listening yet: asked again at the next poll.
        let Ok(res) = self.send("GET", CONFIRM_PATH, self.proof_headers(secret), None, CONFIRM_TIMEOUT).await else {
            return ConfirmAnswer::Waiting;
        };
        let Some(body) = body_json(&res).filter(|_| ok(res.status)) else { return ConfirmAnswer::Waiting };
        let text = |key: &str| body[key].as_str().filter(|s| !s.is_empty()).map(str::to_string);
        match body["state"].as_str() {
            Some("restored") if body["primary"] == true => ConfirmAnswer::Restored { warning: text("warning") },
            Some("failed") => ConfirmAnswer::Failed { error: text("error").unwrap_or_else(|| "the restore failed".into()) },
            _ => ConfirmAnswer::Waiting,
        }
    }

    pub async fn abandon(&self, secret: &str) -> bool {
        self.send("POST", CONFIRM_PATH, self.proof_headers(secret), None, CONFIRM_TIMEOUT).await.is_ok_and(|res| ok(res.status))
    }
}
