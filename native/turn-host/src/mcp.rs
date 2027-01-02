//! MCP calls of the native runtime. The machine's MCP servers stay in the
//! Topics server: a tool named `mcp__<server>__<tool>` is called with
//! `POST <server.baseUrl>/api/mcp/call`, body `{ name, input, sessionKey }`,
//! answer `{ result: { content, isError? }, specs? }`. Also the filter a
//! sub-agent's profile puts on the tool list (`toolAllowedByPolicy`,
//! `subagent-tool-policy.ts`).
//!
//! Only a request that never left (connection refused) or a 502/503 from a
//! server not yet ready is sent again: a restart can land while the server
//! runs the tool, and a blind retry would run a send or a post twice. Any
//! other failure answers "outcome unknown" and the model decides. The
//! exceptions are the calls that wait on the server for a person or for the
//! board's checks (`asked_again`): a server that dies holding one is asked
//! again, under the same `callId`. A Stop ends the wait.
//!
//! The Topics tools (`TOOL_HANDLERS`) take the same road: the host sends a
//! name listed in `spec.topicsTools` (and only with `spec.topics` set, as
//! `opts.topics && isTopicsTool`) to `POST <server.baseUrl>/api/topics-tools/call`, body
//! `{ name, input, sessionKey, profile, callId }` from `spec.topics`. The server runs
//! `executeTopicsTool` there and answers in the same shape; images in a result
//! (`browser_screenshot` with `inline`, or an MCP tool's) come back as
//! `images: [{ mediaType, data, label }]` and reach the model as image blocks.
//! Closing the request stops the tool on the server.
//!
//! `skill` reads the user's skill folders through the server too, at `POST
//! <server.baseUrl>/api/skills/load`, body `{ name, cwd }` (the model's `name`
//! as it came, `cwd` the workspace): the name gate of `slash-command-source.ts`
//! stays in one place, and the server answers with its own `loadSkill`.
//!
//! The deferral of MCP and Topics schemas behind `tool_search` lives in `deferral.rs`.

use base64::Engine;
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tokio::sync::watch;

const DEFAULT_WAIT_MS: u64 = 10 * 60_000;
const SUBAGENT_TOOLS: &[&str] = &["spawn_agent", "send_to_agent", "read_agent", "list_agents", "stop_agent"];
const CHILD_FORBIDDEN: &str = "ask_user_question";

pub fn is_mcp(name: &str) -> bool {
    name.starts_with("mcp__")
}

/// `opts.topics && isTopicsTool(name)`: the table's names travel in the spec.
pub fn is_topics_tool(spec: &Value, name: &str) -> bool {
    spec["topics"].is_object() && in_topics_table(spec, name)
}

/// `isTopicsTool(name)`: a name of the server's table, whether or not this turn may call it.
pub fn in_topics_table(spec: &Value, name: &str) -> bool {
    spec["topicsTools"].as_array().is_some_and(|names| names.iter().any(|n| n.as_str() == Some(name)))
}

/// `toolAllowedByPolicy`: a sub-agent's profile narrows what the turn may offer and run.
pub fn tool_allowed(spec: &Value, name: &str) -> bool {
    let policy = &spec["policy"];
    if !policy.is_object() {
        return true;
    }
    if name == CHILD_FORBIDDEN || name == format!("mcp__topics__{CHILD_FORBIDDEN}") {
        return false;
    }
    if policy["noDelegation"].as_bool().unwrap_or(false) && SUBAGENT_TOOLS.contains(&name) {
        return false;
    }
    match policy["allowed"].as_array() {
        Some(list) => list.iter().any(|a| a.as_str() == Some(name)),
        None => true,
    }
}

/// `detectUserInputRequest`'s names: the server builds the form's schema from the raw input.
pub fn asks_the_person(spec: &Value, name: &str, input: &Value) -> bool {
    if spec["policy"].is_object() {
        return false;
    }
    name == "AskUserQuestion"
        || name == "ask_user_question"
        || name.ends_with("__ask_user_question")
        || (is_mcp(name) && input.get("requestedSchema").is_some())
}

/// The tools one request offers: the spec's own and the MCP ones, narrowed by the profile.
pub fn offered_tools(spec: &Value) -> Vec<Value> {
    ["tools", "mcpTools"]
        .iter()
        .filter_map(|k| spec[k].as_array())
        .flatten()
        .filter(|t| t["name"].as_str().is_none_or(|n| tool_allowed(spec, n)))
        .cloned()
        .collect()
}

pub struct McpOut {
    pub content: String,
    pub is_error: bool,
    /// The refreshed MCP tool list, when the server sent one.
    pub specs: Option<Value>,
    pub images: Vec<crate::images::RawImage>,
}

fn err(content: impl Into<String>) -> McpOut {
    McpOut { content: content.into(), is_error: true, specs: None, images: Vec::new() }
}

/// `result.images` of an answer: base64 bytes, labelled; the format is read from the bytes later.
fn images_of(result: &Value, name: &str) -> Vec<crate::images::RawImage> {
    let b64 = base64::engine::general_purpose::STANDARD;
    let Some(list) = result["images"].as_array() else { return Vec::new() };
    list.iter()
        .filter_map(|img| {
            let bytes = b64.decode(img["data"].as_str()?).ok()?;
            Some(crate::images::RawImage { label: img["label"].as_str().unwrap_or(name).to_string(), bytes })
        })
        .collect()
}

/// The client for the Topics server: it serves https with a self-signed certificate on loopback.
pub fn client() -> Option<reqwest::Client> {
    crate::outbound_client::client_builder().danger_accept_invalid_certs(true).build().ok()
}

fn max_wait() -> Duration {
    let set = |name: &str| std::env::var(name).ok().and_then(|v| v.trim().parse::<u64>().ok()).filter(|n| *n > 0);
    let ms = set("TOPICS_TURN_HOST_MCP_WAIT_MS").unwrap_or(DEFAULT_WAIT_MS);
    Duration::from_millis(ms)
}

/// `readDaemonToken`: the 64-hex token the server keeps in `daemon-state.json`.
pub fn daemon_token(topics_home: &str) -> Option<String> {
    let raw = std::fs::read(std::path::Path::new(topics_home).join("daemon-state.json")).ok()?;
    let token = serde_json::from_slice::<Value>(&raw).ok()?["token"].as_str()?.to_string();
    (token.len() == 64 && token.chars().all(|c| c.is_ascii_hexdigit())).then_some(token)
}

/// True when the request provably never reached a server: nothing listens yet.
fn never_left(e: &reqwest::Error) -> bool {
    let mut cur: Option<&(dyn std::error::Error + 'static)> = Some(e);
    while let Some(c) = cur {
        if let Some(io) = c.downcast_ref::<std::io::Error>() {
            return io.kind() == std::io::ErrorKind::ConnectionRefused;
        }
        cur = c.source();
    }
    false
}

/// Waits `ms`, or until a Stop: true when it ran to the end.
async fn pause(ms: u64, abort: &mut watch::Receiver<Option<String>>) -> bool {
    if abort.borrow().is_some() {
        return false;
    }
    tokio::select! {
        _ = tokio::time::sleep(Duration::from_millis(ms)) => true,
        _ = abort.changed() => false,
    }
}

/// One MCP call through the server, retried while the server is down. `say` is
/// told what the MCP server says of the call while it runs (CHAT-TOOL-20).
pub async fn call(spec: &Value, name: &str, input: &Value, abort: watch::Receiver<Option<String>>, say: crate::web::Say<'_>) -> McpOut {
    let body = json!({"name": name, "input": input, "sessionKey": spec["sessionKey"]});
    post(spec, "/api/mcp/call", "MCP call", name, body, abort, Some(say)).await
}

/// One Topics tool through the server, with the context `spec.topics` gives `executeTopicsTool`.
pub async fn call_topics(spec: &Value, name: &str, input: &Value, abort: watch::Receiver<Option<String>>) -> McpOut {
    let topics = &spec["topics"];
    let mut body = json!({"name": name, "input": input, "sessionKey": topics["sessionKey"], "callId": call_id()});
    if let Some(profile) = topics["profile"].as_str() {
        body["profile"] = json!(profile);
    }
    post(spec, "/api/topics-tools/call", "Topics tool call", name, body, abort, None).await
}

/// `skill` through the server: the model's `name` untouched (absent stays absent), the workspace as `cwd`.
pub async fn load_skill(spec: &Value, input: &Value, abort: watch::Receiver<Option<String>>) -> McpOut {
    let mut body = json!({"cwd": spec["workspace"]});
    if let Some(name) = input.get("name") {
        body["name"] = name.clone();
    }
    post(spec, "/api/skills/load", "skill load", "skill", body, abort, None).await
}

/// The identity of one call, the same at every attempt: the mail register answers
/// a key it already decided instead of asking the person again (`mailDeliveryKey`).
fn call_id() -> String {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    format!("{nanos:x}-{:x}-{n:x}", std::process::id())
}

/// The Topics tools that may be called again after the server died holding them,
/// because what they wait for is kept or asked anew, never done twice:
/// `ask_user_question` (the same question is one panel, the answer is on its
/// row), `send_mail` (one key, one send), `google_call` (a write asks the person
/// before it runs) and a delivery through `update_task` (the server resumes the
/// checks of the same card). Their loops live in `outbound-tools.ts` and
/// `board-tools.ts` and die with the server that runs them.
fn asked_again(name: &str, input: &Value) -> bool {
    match name {
        CHILD_FORBIDDEN | "send_mail" | "google_call" => true,
        "update_task" => input["status"] == "review",
        _ => false,
    }
}

/// An attempt that lasted this long was held by a live server: its loss starts a new outage.
const HELD_FOR: Duration = Duration::from_secs(5);

/// How long a refused token is worth sending again. A restarted server listens
/// before it writes its new token (`boot/post-listen.ts`), and refuses the old
/// one meanwhile; past this the refusal is about something else.
const REFUSED_FOR: Duration = Duration::from_secs(60);

/// Takes the progress lines (`{"progress": text}`) off the start of an answer still coming.
fn progress_of(bytes: &mut Vec<u8>) -> Vec<String> {
    let mut said = Vec::new();
    while let Some(end) = bytes.iter().position(|b| *b == b'\n') {
        // Any other line is the answer's own.
        let Some(text) = crate::json_text::parse_bytes(&bytes[..end]).ok().and_then(|v| v["progress"].as_str().map(str::to_string)) else { break };
        said.push(text);
        bytes.drain(..=end);
    }
    said
}

/// A tool call to the server at `path`, retried while it provably never left, while it is one that may be `asked_again`,
/// or while the server refuses the token: that check comes before any tool runs, so nothing is done twice.
async fn post(spec: &Value, path: &str, what: &str, name: &str, body: Value, mut abort: watch::Receiver<Option<String>>, mut say: Option<crate::web::Say<'_>>) -> McpOut {
    let base = spec["server"]["baseUrl"].as_str().unwrap_or("").trim_end_matches('/');
    let url = format!("{base}{path}");
    let Some(http) = client() else { return err(format!("{what} failed: no HTTP client")) };
    let repeatable = path == "/api/topics-tools/call" && asked_again(name, &body["input"]);
    // The budget is for the outage, not for the call: a question can wait for hours before a restart.
    let mut down_since: Option<Instant> = None;
    let mut refused_since: Option<Instant> = None;
    let mut wait: u64 = 250;
    loop {
        if abort.borrow().is_some() {
            return err(format!("{what} not sent: the turn was stopped"));
        }
        let mut req = http.post(&url).header("content-type", "application/json").body(body.to_string());
        // Read at every attempt: a restarted server may have written a new one.
        if let Some(t) = spec["server"]["topicsHome"].as_str().and_then(daemon_token) {
            req = req.header("X-Daemon-Token", t);
        }
        if say.is_some() {
            req = req.header("X-Topics-Progress", "1");
        }
        let started = Instant::now();
        // Headers and body in one future: a held answer sends its headers long before its result, and a Stop must still end it.
        let exchange = async {
            let mut res = req.send().await?;
            let status = res.status();
            let mut bytes = Vec::new();
            loop {
                match res.chunk().await {
                    Ok(Some(chunk)) => bytes.extend_from_slice(&chunk),
                    Ok(None) => break Ok::<_, reqwest::Error>((status, Ok(bytes))),
                    Err(e) => break Ok((status, Err(e))),
                }
                if let Some(say) = say.as_mut() {
                    progress_of(&mut bytes).into_iter().for_each(|text| say(text));
                }
            }
        };
        let sent = tokio::select! {
            _ = abort.changed() => {
                return err(format!("{what} interrupted: the turn was stopped; it may or may not have run"));
            }
            sent = exchange => sent,
        };
        let refused = matches!(&sent, Ok((status, _)) if status.as_u16() == 401);
        if !refused {
            refused_since = None;
        }
        let not_ready: String = match sent {
            Ok(_) if refused && refused_since.get_or_insert_with(Instant::now).elapsed() <= REFUSED_FOR.min(max_wait()) => {
                "daemon token refused (401)".to_string()
            }
            Ok((status, _)) if status.as_u16() == 502 || status.as_u16() == 503 => {
                format!("server unavailable ({})", status.as_u16())
            }
            // The server went away while it held the call.
            Ok((status, Err(e))) if repeatable && status.is_success() => e.to_string(),
            Ok((status, bytes)) => {
                let parsed: Option<Value> = bytes.ok().and_then(|b| crate::json_text::parse_bytes(&b).ok());
                let Some(v) = parsed.as_ref().filter(|v| status.is_success() && v["result"].is_object()) else {
                    let msg = parsed.as_ref().and_then(|v| v["error"].as_str()).map(str::to_string);
                    return err(msg.unwrap_or_else(|| format!("{what} failed ({})", status.as_u16())));
                };
                let result = &v["result"];
                let content = match &result["content"] {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                };
                return McpOut {
                    content,
                    is_error: result["isError"].as_bool().unwrap_or(false),
                    specs: v["specs"].is_array().then(|| v["specs"].clone()),
                    images: images_of(result, name),
                };
            }
            Err(e) => {
                if !repeatable && !never_left(&e) {
                    return err(format!("{what} outcome unknown, not retried (the server may have run it): {e}"));
                }
                e.to_string()
            }
        };
        if started.elapsed() > HELD_FOR {
            (down_since, wait) = (None, 250);
        }
        if down_since.get_or_insert_with(Instant::now).elapsed() > max_wait() {
            return err(format!("server unreachable for {what}: {not_ready}"));
        }
        if !pause(wait, &mut abort).await {
            return err(format!("{what} not sent: the turn was stopped"));
        }
        wait = (wait * 2).min(2_000);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers SUBAGENT-23
    #[test]
    fn a_profile_narrows_the_tools() {
        let spec = json!({"policy":{"allowed":["read_file","mcp__a__b"],"noDelegation":true}});
        assert!(tool_allowed(&spec, "read_file"));
        assert!(!tool_allowed(&spec, "bash"));
        assert!(!tool_allowed(&json!({"policy":{"allowed":null,"noDelegation":true}}), "spawn_agent"));
        assert!(!tool_allowed(&json!({"policy":{"allowed":null,"noDelegation":false}}), "ask_user_question"));
        assert!(tool_allowed(&json!({}), "anything"));
    }

    #[test]
    fn the_progress_of_a_call_comes_off_its_answer() {
        let mut bytes = b"  {\"progress\":\"one\"}\n {\"progress\":\"two\\nlines\"}\n{\"prog".to_vec();
        assert_eq!(progress_of(&mut bytes), ["one", "two\nlines"]);
        assert_eq!(bytes, b"{\"prog");
        // An answer with a newline of its own stays whole.
        let mut pretty = b"{\n  \"result\": {} }".to_vec();
        assert!(progress_of(&mut pretty).is_empty());
        assert_eq!(pretty, b"{\n  \"result\": {} }");
    }

    #[test]
    fn a_topics_tool_is_a_listed_name_of_a_turn_with_topics() {
        let spec = json!({"topics":{"sessionKey":"topic:a"},"topicsTools":["get_goal"]});
        assert!(is_topics_tool(&spec, "get_goal"));
        assert!(!is_topics_tool(&spec, "read_file"));
        assert!(!is_topics_tool(&json!({"topics":null,"topicsTools":["get_goal"]}), "get_goal"));
    }

    #[test]
    fn only_a_wait_kept_by_the_server_is_asked_again() {
        for name in ["ask_user_question", "send_mail", "google_call"] {
            assert!(asked_again(name, &json!({})), "{name}");
        }
        assert!(asked_again("update_task", &json!({"status":"review"})));
        assert!(!asked_again("update_task", &json!({"status":"todo"})));
        assert!(!asked_again("add_comment", &json!({"status":"review"})));
        assert_ne!(call_id(), call_id());
    }

    #[test]
    fn images_of_an_answer_are_decoded_and_labelled() {
        let out = images_of(&json!({"images":[{"mediaType":"image/png","data":"aGk=","label":"/tmp/s.png"},{"data":"%%"},{"data":"aGk="}]}), "browser_screenshot");
        assert_eq!(out.len(), 2);
        assert_eq!((out[0].label.as_str(), out[0].bytes.as_slice()), ("/tmp/s.png", b"hi".as_slice()));
        assert_eq!(out[1].label, "browser_screenshot");
    }

    #[test]
    fn the_offer_is_the_spec_tools_then_the_mcp_ones() {
        let spec = json!({"tools":[{"name":"read_file"}],"mcpTools":[{"name":"mcp__s__t"}]});
        let names: Vec<String> = offered_tools(&spec).iter().map(|t| t["name"].as_str().unwrap().to_string()).collect();
        assert_eq!(names, ["read_file", "mcp__s__t"]);
    }
}
