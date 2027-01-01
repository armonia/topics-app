//! The bytes of a turn's own answer, as the window that sent the message reads them.

use std::time::Instant;

use topics_server_providers::{Capability, ChatMessage, CompletionOptions, CompletionResult, ProviderError, SendOutcome, ToolArgs};

use super::*;
use crate::wire::chat::route;
use crate::wire::chat_api::test_provider::only_provider;

/// Starts a tool, says nothing for as long as the test holds it, then ends the turn.
#[derive(Default)]
struct Silent {
    end: Arc<tokio::sync::Notify>,
}

#[async_trait::async_trait]
impl Provider for Silent {
    fn name(&self) -> &str {
        "fake"
    }
    fn capabilities(&self) -> &[Capability] {
        &[Capability::Streaming]
    }
    fn connected(&self) -> bool {
        true
    }
    fn start(&self) {}
    async fn send_chat(&self, _: &str, _: &str, handler: Handler, _: SendOptions) -> Result<SendOutcome, ProviderError> {
        handler.event(StreamEvent::ToolStart { tool_call_id: "tool-1".into(), name: "bash".into(), args: None::<ToolArgs> });
        self.end.notified().await;
        handler.event(StreamEvent::Done { message: None });
        Ok(SendOutcome::default())
    }
    async fn complete(&self, _: Vec<ChatMessage>, _: CompletionOptions) -> Result<CompletionResult, ProviderError> {
        Ok(CompletionResult::default())
    }
}

/// WebKit keeps the last bytes of a burst until later ones arrive: with nothing behind
/// them the window saw a finished tool still running until the ping, 20 s later.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_last_frame_before_a_silence_is_pushed_out_and_the_answer_still_closes() {
    let app = crate::wire::nodes::test_app("sse-nudge");
    let silent = Arc::new(Silent::default());
    only_provider(&app, silent.clone());
    let row = "INSERT INTO topics (id, name, slug, session_key, provider, created_at, updated_at) VALUES ('t', 'Chat', 't', 'topic:t', 'fake', 'x', 'x')";
    app.ctx.db.write(move |db| db.execute_batch(row)).await.expect("topic");
    let body = json!({ "sessionKey": "topic:t", "messages": [{ "role": "user", "content": "go" }] });
    let mut answer = route::post(&app, "/api/chat", body.to_string()).await.expect("route").into_body();

    let (mut seen, mut tool_at, mut nudges) = (String::new(), None, 0);
    let pushed = tokio::time::timeout(Duration::from_secs(15), async {
        while nudges < 3 {
            let chunk = route::next_chunk(&mut answer).await.expect("read").expect("the answer closed on a running tool");
            let chunk = String::from_utf8(chunk).expect("text");
            if chunk.contains("tool_calls") {
                (tool_at, nudges) = (Some(Instant::now()), 0);
            } else if tool_at.is_some() && chunk == ": nudge\n\n" {
                nudges += 1;
            }
            seen += &chunk;
        }
    });
    pushed.await.unwrap_or_else(|_| panic!("nothing followed the tool before the ping"));
    // 120 ms, with room for a busy machine; the ping comes at 20 s.
    let after = tool_at.expect("a tool").elapsed();
    assert!(after < Duration::from_secs(5), "{after:?}: {seen}");

    silent.end.notify_one();
    let rest = tokio::time::timeout(Duration::from_secs(15), async {
        let mut rest = String::new();
        while let Some(chunk) = route::next_chunk(&mut answer).await.expect("read") {
            rest += &String::from_utf8(chunk).expect("text");
        }
        rest
    });
    let rest = rest.await.expect("a nudge kept the answer open after its end");
    assert!(rest.ends_with("data: [DONE]\n\n"), "{rest}");
}
