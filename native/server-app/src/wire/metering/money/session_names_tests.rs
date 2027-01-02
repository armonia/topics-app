//! Whose processes are these: the rows of the use by session. @covers RES-ATTR-01

use topics_server_providers::core::procs::{clear_session_cli_pid, set_session_cli_pid};

use super::*;
use crate::wire::nodes::test_app;

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_with_processes_says_its_topic_and_its_project() {
    let app = test_app("session-names");
    let chat = "INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES ('t-names', 'A chat', 'a-chat', 'topic:names', '/work/site', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')";
    app.ctx.db.write(|db| db.execute(chat, [])).await.unwrap();
    set_session_cli_pid("topic:names", Some(4_000_001));
    let rows = agent_sessions(&app);
    clear_session_cli_pid("topic:names");
    let row = rows.iter().find(|r| r["sessionId"] == "topic:names").expect("the chat is in the list");
    assert_eq!((&row["topicId"], &row["projectPath"], &row["projectSource"]), (&json!("t-names"), &json!("/work/site"), &json!("topic")), "{row}");
}
