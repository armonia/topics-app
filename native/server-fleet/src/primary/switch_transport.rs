//! The calls of the sender to the receiver, and which node may be one
//! (`routes/primary-switch-trigger.ts`).

use std::time::Duration;

use serde_json::{json, Value};

use super::role::PrimaryRole;
use super::switch_run::{CommitAnswer, ConfirmAnswer, SwitchTarget};
use crate::nodes::transport::{FetchRequest, FetchResponse, Transport};

const UPLOAD_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const COMMIT_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const CONFIRM_TIMEOUT: Duration = Duration::from_secs(10);
const CONFIRM_HEADER: &str = "x-topics-switch-confirm";

/// The bundle carries the whole DB, node tokens and the licence: `https`
/// anywhere, or plain `http` to this computer's loopback (an ssh tunnel).
pub fn encrypted_channel_error(base_url: &str) -> Option<String> {
    let Ok(url) = url::Url::parse(base_url) else { return Some("the node address is not a URL".into()) };
    if url.scheme() == "https" {
        return None;
    }
    let host = url.host_str().unwrap_or("").trim_matches(['[', ']']);
    if url.scheme() == "http" && matches!(host, "127.0.0.1" | "::1" | "localhost") {
        return None;
    }
    let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
    let shown = format!("{}://{}{port}", url.scheme(), url.host_str().unwrap_or(""));
    Some(format!("the node is reached over {shown}, which is not encrypted: pair it over https or an ssh tunnel to 127.0.0.1"))
}

/// A row of the machines table, as the switch reads it.
#[derive(Debug, Clone, Default)]
pub struct KnownMachine {
    pub id: String,
    pub name: String,
    pub hostname: String,
    pub base_url: String,
}

#[derive(Debug)]
pub struct Resolved {
    pub target: SwitchTarget,
    pub base_url: String,
    pub token: String,
}

/// By id, then name, then hostname. `Err`: `(code, error)`.
pub fn resolve_switch_target(
    local_id: &str,
    machines: &[KnownMachine],
    wanted: &str,
    token_of: &dyn Fn(&str) -> Option<String>,
) -> Result<Resolved, (&'static str, String)> {
    let wanted = wanted.trim();
    let others: Vec<&KnownMachine> = machines.iter().filter(|m| m.id != local_id).collect();
    let by = |field: fn(&KnownMachine) -> &str| others.iter().filter(|m| field(m) == wanted).copied().collect::<Vec<_>>();
    let matches = [by(|m| &m.id), by(|m| &m.name), by(|m| &m.hostname)].into_iter().find(|m| !m.is_empty()).unwrap_or_default();
    let [m] = matches.as_slice() else {
        let error = if matches.is_empty() {
            format!("no other machine is called \"{wanted}\"")
        } else {
            format!("\"{wanted}\" names {} machines: use the id", matches.len())
        };
        return Err(("unknown_machine", error));
    };
    let Some(token) = token_of(&m.id).filter(|t| !t.is_empty() && !m.base_url.is_empty()) else {
        return Err(("unknown_machine", format!("{} is not a paired node of this server", m.name)));
    };
    if let Some(plain) = encrypted_channel_error(&m.base_url) {
        return Err(("plain_channel", plain));
    }
    let target = SwitchTarget { id: m.id.clone(), hostname: m.hostname.clone(), name: m.name.clone() };
    Ok(Resolved { target, base_url: m.base_url.clone(), token })
}

/// The receiver over the network, with the identity and epoch headers of every
/// call to a node.
pub struct Receiver<'a, T: Transport> {
    pub transport: &'a T,
    pub base_url: String,
    pub token: String,
    pub role: &'a PrimaryRole,
    pub version: String,
    pub hostname: String,
}

fn encode(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn body_json(res: &FetchResponse) -> Value {
    res.body.as_ref().ok().and_then(|b| serde_json::from_slice(b).ok()).unwrap_or(Value::Null)
}

fn ok(status: u16) -> bool {
    (200..300).contains(&status)
}

impl<T: Transport> Receiver<'_, T> {
    fn agent(&self) -> (String, String) {
        ("User-Agent".into(), format!("Topics/{} ({})", self.version, self.hostname))
    }

    async fn send(&self, method: &'static str, path: &str, content_type: &str, body: Vec<u8>, timeout: Duration) -> Result<FetchResponse, String> {
        let mut headers = vec![self.agent(), ("Cookie".into(), format!("topics_device={}", self.token))];
        headers.extend(self.role.outgoing_headers().into_iter().map(|(k, v)| (k.to_string(), v)));
        headers.push(("content-type".into(), content_type.into()));
        let url = format!("{}{path}", self.base_url);
        self.transport.fetch(FetchRequest { method, url, headers, body: Some(body), timeout }).await
    }

    pub async fn upload(&self, name: &str, offset: u64, bytes: Vec<u8>) -> Result<(), String> {
        let path = format!("/api/nodes/primary/incoming?name={}&offset={offset}", encode(name));
        let res = self.send("PUT", &path, "application/octet-stream", bytes, UPLOAD_TIMEOUT).await?;
        if ok(res.status) {
            return Ok(());
        }
        let text: String = res.body.map(|b| String::from_utf8_lossy(&b).chars().take(200).collect()).unwrap_or_default();
        Err(format!("upload of {name} at {offset}: HTTP {} {text}", res.status))
    }

    /// Any refusal or failure answers nothing, so everything ships, and says why.
    pub async fn already_there(&self, files: &[Value]) -> (Vec<String>, Option<String>) {
        let mut have = Vec::new();
        for chunk in files.chunks(500) {
            let body = json!({ "files": chunk }).to_string().into_bytes();
            match self.send("POST", "/api/nodes/primary/have", "application/json", body, COMMIT_TIMEOUT).await {
                Ok(res) if ok(res.status) => {
                    have.extend(body_json(&res)["have"].as_array().into_iter().flatten().filter_map(|n| n.as_str().map(str::to_string)));
                }
                Ok(res) => {
                    let note = format!("the receiver refused the lookup of pre-copied files (HTTP {}); every file ships again", res.status);
                    return (Vec::new(), Some(note));
                }
                Err(error) => return (Vec::new(), Some(format!("the lookup of pre-copied files failed ({error}); every file ships again"))),
            }
        }
        (have, None)
    }

    pub async fn commit(&self, manifest: &Value) -> CommitAnswer {
        let body = manifest.to_string().into_bytes();
        let res = match self.send("POST", "/api/nodes/primary/commit", "application/json", body, COMMIT_TIMEOUT).await {
            Ok(res) => res,
            Err(error) => return CommitAnswer::Unknown(error),
        };
        let said = body_json(&res);
        if ok(res.status) && said["counts"].is_object() {
            return CommitAnswer::Accepted(said["counts"].clone());
        }
        // An explicit refusal names its code; anything else (5xx, a proxy page) is not a no.
        if let Some(code) = said["code"].as_str().filter(|_| (400..500).contains(&res.status)) {
            let error = said["error"].as_str().map(str::to_string).unwrap_or_else(|| format!("HTTP {}", res.status));
            return CommitAnswer::Refused { code: code.into(), error };
        }
        CommitAnswer::Unknown(format!("HTTP {}", res.status))
    }

    /// No device credential: after the restore the receiver runs on our DB, so
    /// the commit's secret is the proof.
    async fn confirm_call(&self, method: &'static str, secret: &str) -> Result<FetchResponse, String> {
        let headers = vec![self.agent(), (CONFIRM_HEADER.into(), secret.into())];
        let url = format!("{}/api/nodes/primary/confirm", self.base_url);
        self.transport.fetch(FetchRequest { method, url, headers, body: None, timeout: CONFIRM_TIMEOUT }).await
    }

    pub async fn confirm(&self, secret: &str) -> ConfirmAnswer {
        // Restarting, or not listening yet: asked again at the next poll.
        let Ok(res) = self.confirm_call("GET", secret).await else { return ConfirmAnswer::Waiting };
        let body = body_json(&res);
        if !ok(res.status) || !body.is_object() {
            return ConfirmAnswer::Waiting;
        }
        let text = |key: &str| body[key].as_str().filter(|v| !v.is_empty()).map(str::to_string);
        match body["state"].as_str() {
            Some("restored") if body["primary"] == true => ConfirmAnswer::Restored { warning: text("warning") },
            Some("failed") => ConfirmAnswer::Failed(text("error").unwrap_or_else(|| "the restore failed".into())),
            _ => ConfirmAnswer::Waiting,
        }
    }

    pub async fn abandon(&self, secret: &str) -> bool {
        self.confirm_call("POST", secret).await.is_ok_and(|res| ok(res.status))
    }
}
