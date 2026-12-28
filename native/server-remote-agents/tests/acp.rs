//! The ACP provider as the registry gets it, on a real database, against a stub
//! agent written in `sh`. Its own behaviour is compared with Bun in `parity/`.
#![cfg(unix)]

mod common;

use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;
use std::time::Duration;

use common::{deps, sql, Heard, Scratch};
use serde_json::{json, Value};
use topics_server_providers::api::{AbortReason, ChatMessage, ChatRole, CompletionOptions, Provider, SendOptions};
use topics_server_remote_agents::acp::Limits;
use topics_server_remote_agents::adapter::{acp_provider, Adapter};

/// Speaks ACP v1. A prompt containing `wait` is answered only at the cancel,
/// `die` ends the process.
const AGENT: &str = r#"#!/bin/sh
log="$1"
version="${2:-1}"
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$log"
  id=$(printf '%s' "$line" | sed -n 's/^{"jsonrpc":"2.0","id":\([0-9]*\),.*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) echo "a banner, not JSON"
      echo "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":$version,\"agentCapabilities\":{\"loadSession\":true}}}" ;;
    *'"method":"session/new"'*)
      echo "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"sessionId\":\"s1\",\"configOptions\":[{\"id\":\"model\",\"currentValue\":\"small\",\"options\":[{\"value\":\"small\"},{\"value\":\"big\"}]}]}}"
      sleep 0.2 # After the answer has been taken in, as a real agent does.
      echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"available_commands_update","availableCommands":[{"name":"model"}]}}}' ;;
    *'"method":"session/load"'*) echo "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ;;
    *'"method":"session/set_model"'*) echo "{\"jsonrpc\":\"2.0\",\"id\":$id,\"error\":{\"code\":-32601,\"message\":\"no\"}}" ;;
    *'"method":"session/prompt"'*)
      case "$line" in
        *die*) exit 3 ;;
        *wait*) waiting=$id
          echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"working"}}}}' ;;
        *)
          echo '{"jsonrpc":"2.0","id":900,"method":"session/request_permission","params":{"options":[{"kind":"reject_once","optionId":"no"},{"kind":"allow_once","optionId":"once"}]}}'
          echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Hel"}}}}'
          echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"lo"}}}}'
          echo "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"stopReason\":\"end_turn\"}}" ;;
      esac ;;
    *'"method":"session/cancel"'*) echo "{\"jsonrpc\":\"2.0\",\"id\":$waiting,\"result\":{\"stopReason\":\"cancelled\"}}" ;;
  esac
done
"#;

fn stub(scratch: &Scratch, extra: &[&str]) -> Value {
    let script = scratch.path("agent.sh");
    std::fs::write(&script, AGENT).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut args = vec![scratch.path("log")];
    args.extend(extra.iter().map(|s| s.to_string()));
    json!({"type": "acp", "name": "stub", "command": script, "args": args})
}

fn log(scratch: &Scratch) -> String {
    std::fs::read_to_string(scratch.path("log")).unwrap_or_default()
}

fn provider(scratch: &Scratch, config: Value) -> (Arc<Adapter>, topics_server_remote_agents::adapter::Deps) {
    let deps = deps(scratch);
    let limits = Limits { previous_prompt: Duration::from_secs(3), kill_grace: Duration::from_millis(500), ..Limits::default() };
    (Arc::new(Adapter::acp(acp_provider(&config, deps.clone(), limits).unwrap())), deps)
}

async fn send(provider: &Arc<Adapter>, key: &str, message: &str) -> Heard {
    let heard = Heard::default();
    provider.send_chat(key, message, heard.handler(), SendOptions { model: Some("big".into()), ..Default::default() }).await.unwrap();
    heard
}

#[tokio::test(flavor = "multi_thread")]
async fn a_turn_streams_grants_permissions_and_is_remembered() {
    let scratch = Scratch::new("acp-turn");
    let (provider, deps) = provider(&scratch, stub(&scratch, &[]));
    assert!(provider.connected());
    let heard = send(&provider, "chat:1", "hi").await;
    assert_eq!(heard.kinds(), ["textDelta", "textDelta", "done"]);
    assert_eq!(heard.all()[1]["fullText"], "Hello");
    let done = &heard.all()[2]["message"];
    assert_eq!((done["result"].as_str(), done["turnEnd"]["end"].as_str()), (Some("Hello"), Some("end_turn")));
    // The agent logs the answer once it reads it, which may be after the turn.
    for _ in 0..200 {
        if log(&scratch).contains(r#""optionId":"once""#) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(log(&scratch).contains(r#""optionId":"once""#));
    assert_eq!(deps.commands.commands_for(Some("chat:1"), "stub", None).unwrap().1, "session");
    assert_eq!(provider.default_model().as_deref(), Some("small"));
    assert_eq!(provider.list_models().await.unwrap().unwrap(), ["small", "big"]);
    assert_eq!(provider.owns_session("chat:1"), Some(true));
    let remembered = || {
        let db = topics_server_core::rusqlite::Connection::open(scratch.0.join("topics.db")).unwrap();
        db.query_row("SELECT COUNT(*) FROM provider_sessions WHERE session_key = 'chat:1'", [], |r| r.get::<_, i64>(0)).unwrap()
    };
    assert_eq!(remembered(), 1);

    // The method the agent lacks is asked once.
    send(&provider, "chat:1", "again").await;
    assert_eq!(log(&scratch).matches("session/set_model").count(), 1);
    assert_eq!(log(&scratch).matches("session/new").count(), 1);

    // After a restart the remembered session is loaded, not replaced.
    provider.stop().await;
    assert!(!provider.connected());
    provider.start();
    send(&provider, "chat:1", "back").await;
    assert!(log(&scratch).contains("session/load"));
    assert_eq!(log(&scratch).matches("session/new").count(), 1);

    // `/clear` forgets it.
    provider.reset_session("chat:1").await.unwrap();
    assert_eq!(remembered(), 0);
    send(&provider, "chat:1", "fresh").await;
    assert_eq!(log(&scratch).matches("session/new").count(), 2);

    let diagnostic = provider.diagnose().await.unwrap();
    assert_eq!(diagnostic.requirements.len(), 3);
    provider.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_cancels_and_a_new_prompt_waits_for_the_old_one() {
    let scratch = Scratch::new("acp-stop");
    let (provider, _) = provider(&scratch, stub(&scratch, &[]));
    let first = Heard::default();
    let running = {
        let (provider, handler) = (provider.clone(), first.handler());
        tokio::spawn(async move { provider.send_chat("chat:1", "wait please", handler, SendOptions::default()).await })
    };
    first.wait("textDelta").await;
    assert!(provider.has_pending_send("chat:1").await);
    provider.abort("chat:1", None, AbortReason::User).await.unwrap();
    running.await.unwrap().unwrap();
    let end = &first.wait("aborted").await["message"]["turnEnd"];
    assert_eq!((end["end"].as_str(), end["cause"].as_str()), (Some("cancelled"), Some("user")));

    // A second prompt supersedes the one still running, and runs after it.
    let old = Heard::default();
    let running = {
        let (provider, handler) = (provider.clone(), old.handler());
        tokio::spawn(async move { provider.send_chat("chat:1", "wait again", handler, SendOptions::default()).await })
    };
    old.wait("textDelta").await;
    let new = send(&provider, "chat:1", "next").await;
    running.await.unwrap().unwrap();
    assert_eq!(old.wait("aborted").await["message"]["turnEnd"]["cause"], "superseded");
    assert_eq!(new.kinds(), ["textDelta", "textDelta", "done"]);
    provider.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dead_agent_is_an_error_and_a_newer_protocol_is_refused() {
    let scratch = Scratch::new("acp-die");
    let (provider, _) = provider(&scratch, stub(&scratch, &[]));
    let heard = send(&provider, "chat:1", "die now").await;
    assert_eq!(heard.all(), vec![json!({"type": "error", "error": "PROCESS_DIED_3"})]);
    assert_eq!(provider.owns_session("chat:1"), Some(false));

    let scratch = Scratch::new("acp-v2");
    let (provider, _) = self::provider(&scratch, stub(&scratch, &["2"]));
    let heard = send(&provider, "chat:1", "hi").await;
    assert_eq!(heard.all(), vec![json!({"type": "error", "error": "ACP_VERSION_UNSUPPORTED_2"})]);
    assert!(!provider.connected());
    assert_eq!(provider.diagnose().await.unwrap().last_error.as_deref(), Some("ACP_VERSION_UNSUPPORTED_2"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_completion_uses_a_throwaway_session_and_the_topic_folder_wins() {
    let scratch = Scratch::new("acp-complete");
    let (provider, _) = provider(&scratch, stub(&scratch, &[]));
    let project = scratch.path("project");
    std::fs::create_dir_all(&project).unwrap();
    sql(&scratch, &format!("INSERT INTO topics VALUES ('chat:p', '{project}', NULL, NULL)"));
    let messages = vec![ChatMessage { role: ChatRole::System, content: "be short".into() }];
    let result = provider.complete(messages, CompletionOptions::default()).await.unwrap();
    assert_eq!(result.content, "Hello");
    assert!(log(&scratch).contains("[system] be short"));
    send(&provider, "chat:p", "hi").await;
    assert!(log(&scratch).contains(&format!(r#""cwd":"{project}""#)));
    provider.stop().await;
}
