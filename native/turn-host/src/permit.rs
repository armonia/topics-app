//! The one-time permission a person gives by picking an option that shows a
//! command (AGENT-PERMIT-01). The server holds it: this process can only spend
//! it, with the ticket its own turn was born with. Any doubt is a no.

use crate::guards::{Lift, Refusal};
use serde_json::{json, Value};
use std::time::Duration;

const TAKE: &str = "/api/chat/command-permit/take";

/// The refusal the model reads, or `None` when the person's click lets the command through.
pub async fn settle(spec: &Value, input: &Value, refusal: Refusal) -> Option<String> {
    // A sub-agent has no ticket: its parent's permission is not its own.
    let Some(ticket) = spec["guards"]["permitTicket"].as_str().filter(|_| !spec["policy"].is_object()) else { return Some(refusal.said) };
    if refusal.lift == Lift::ByPerson && take(spec, ticket, input).await {
        return None;
    }
    Some(format!("{}{}", refusal.said, refusal.lift.hint()))
}

async fn take(spec: &Value, ticket: &str, input: &Value) -> bool {
    let Some(base) = spec["server"]["baseUrl"].as_str().filter(|b| !b.is_empty()) else { return false };
    let (Some(http), Some(token)) = (crate::mcp::client(), spec["server"]["topicsHome"].as_str().and_then(crate::mcp::daemon_token)) else { return false };
    let body = json!({ "command": input["command"], "cwd": input["cwd"] }).to_string();
    let request = http
        .post(format!("{}{TAKE}", base.trim_end_matches('/')))
        .timeout(Duration::from_secs(10))
        .header("content-type", "application/json")
        .header("X-Daemon-Token", token)
        .header("X-Topics-Turn-Ticket", ticket)
        .body(body);
    // Never sent twice: an answer that was lost may have spent it.
    let Ok(answer) = request.send().await else { return false };
    let accepted = answer.status().is_success();
    let Ok(bytes) = answer.bytes().await else { return false };
    accepted && serde_json::from_slice::<Value>(&bytes).is_ok_and(|said| said["allowed"] == true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// A server that gives one answer; what it was sent comes back.
    async fn server(status: u16, answer: &str) -> (String, tokio::task::JoinHandle<String>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = format!("http://{}", listener.local_addr().unwrap());
        let answer = format!("HTTP/1.1 {status} Said\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{answer}", answer.len());
        let heard = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut said = Vec::new();
            let mut piece = [0u8; 4096];
            while !said.contains(&b'}') {
                let read = socket.read(&mut piece).await.unwrap();
                if read == 0 {
                    break;
                }
                said.extend_from_slice(&piece[..read]);
            }
            socket.write_all(answer.as_bytes()).await.unwrap();
            let _ = socket.shutdown().await;
            String::from_utf8_lossy(&said).into_owned()
        });
        (at, heard)
    }

    fn home(name: &str) -> std::path::PathBuf {
        let home = std::env::temp_dir().join(format!("turn-host-permit-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("daemon-state.json"), json!({ "token": "a".repeat(64) }).to_string()).unwrap();
        home
    }

    fn refused(lift: Lift) -> Refusal {
        Refusal { said: "No.".into(), lift }
    }

    /// @covers AGENT-PERMIT-01
    #[tokio::test]
    async fn only_a_clear_yes_of_the_server_lets_the_command_through() {
        let home = home("answers");
        let input = json!({ "command": "git reset --hard", "cwd": "/w" });
        let spec = |base: &str| json!({ "sessionKey": "s", "guards": { "permitTicket": "ticket" }, "server": { "baseUrl": base, "topicsHome": home } });
        let (at, heard) = server(200, r#"{"allowed":true}"#).await;
        assert_eq!(settle(&spec(&at), &input, refused(Lift::ByPerson)).await, None);
        let heard = heard.await.unwrap();
        assert!(heard.contains(TAKE) && heard.to_lowercase().contains("x-topics-turn-ticket: ticket"), "{heard}");
        assert!(heard.contains(r#"{"command":"git reset --hard","cwd":"/w"}"#), "the command and its folder, and no chat named: {heard}");

        for (status, answer) in [(200, r#"{"allowed":false}"#), (500, r#"{"allowed":true}"#), (401, r#"{"error":"x"}"#), (200, "ok"), (200, r#"{"allowed":"true"}"#)] {
            let (at, _) = server(status, answer).await;
            let said = settle(&spec(&at), &input, refused(Lift::ByPerson)).await;
            assert!(said.as_ref().is_some_and(|said| said.starts_with("No.") && said.contains("approve_command")), "{status} {answer}: {said:?}");
        }
        // Nobody listens.
        assert!(settle(&spec("http://127.0.0.1:1"), &input, refused(Lift::ByPerson)).await.is_some());
        std::fs::remove_dir_all(home).unwrap();
    }

    /// @covers AGENT-PERMIT-01
    #[tokio::test]
    async fn a_refusal_of_another_kind_and_a_sub_agent_never_ask_the_server() {
        let home = home("silent");
        let (at, heard) = server(200, r#"{"allowed":true}"#).await;
        let mut spec = json!({ "guards": { "permitTicket": "ticket" }, "server": { "baseUrl": at, "topicsHome": home } });
        let input = json!({ "command": "x" });
        assert_eq!(settle(&spec, &input, refused(Lift::OtherRule)).await, Some("No.".into()));
        assert!(settle(&spec, &input, refused(Lift::Never)).await.is_some_and(|said| said.starts_with("No.") && !said.contains("approve_command")));
        spec["policy"] = json!({ "allowed": null, "noDelegation": false });
        assert_eq!(settle(&spec, &input, refused(Lift::ByPerson)).await, Some("No.".into()));
        assert!(!heard.is_finished(), "nobody called");
        heard.abort();
        std::fs::remove_dir_all(home).unwrap();
    }
}
