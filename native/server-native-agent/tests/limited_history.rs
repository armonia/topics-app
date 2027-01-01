//! How much history a chat made to be read carries (CHAT-FORK-07).

#[path = "support/session_fakes.rs"]
mod fakes;

use fakes::*;
use topics_server_native_agent::api::{AgentMessage, ChatRole, Content};
use topics_server_native_agent::engine::compaction::{compact, CompactOptions};
use topics_server_native_agent::engine::limited_history::{fit_limited_history, limited_history_chars};

fn chars(messages: &[AgentMessage]) -> usize {
    messages.iter().map(|m| if let Content::Text(t) = &m.content { t.len() } else { 0 }).sum()
}

/// @covers CHAT-FORK-07
#[tokio::test]
async fn a_limited_chat_holds_what_the_window_of_its_model_holds() {
    let w = World::new();
    let api = FakeApi::start(vec![sse_text("ok")]).await;
    let engine = wired_engine(&w, &api);
    let host = engine.host.as_ref();
    // 1.78 million characters, the length of the chat whose first half was never read.
    let thread: Vec<AgentMessage> = (0..1900)
        .map(|i| AgentMessage { role: if i % 2 == 0 { ChatRole::User } else { ChatRole::Assistant }, content: Content::Text(format!("{i:04} {}", "a".repeat(932))) })
        .collect();
    assert_eq!(fit_limited_history(&thread, "m[1m]", host, &engine), thread);
    let small = fit_limited_history(&thread, "m", host, &engine);
    let room = limited_history_chars("m", false, host);
    assert_eq!(room, 330_000);
    assert!(chars(&small) <= room && chars(&small) > room / 2, "{}", chars(&small));
    assert_eq!(small.last(), thread.last());
    // What every other chat gets at a rebuild.
    let ordinary = compact(&thread, CompactOptions { window_tokens: Some(110_000.0), ..CompactOptions::default() }, &engine).messages;
    assert!(chars(&ordinary) < 180_000, "{}", chars(&ordinary));
    assert!(limited_history_chars("m", true, host) < room);
}
