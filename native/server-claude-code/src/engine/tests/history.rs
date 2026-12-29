//! Twins of `claude-code-forced-close-history.integration.test.ts` (CCLI-06): a
//! chat whose CLI session does not hold its history gets the recap again.
//! @covers CCLI-06

use std::path::PathBuf;

use topics_server_core::rusqlite::{params, Connection};

use super::harness::*;

const ID: &str = "11111111-1111-4111-8111-111111111111";
const INTERRUPTED: &str = r#"{"type":"user","message":{"role":"user","content":"[Request interrupted by user]"}}"#;

/// A provider whose chats work in their own folder, where the transcripts are.
fn provider(name: &str) -> (H, PathBuf) {
    let dir = std::env::temp_dir().join(format!("engine-history-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("a workspace");
    let workspace = dir.display().to_string();
    (H::with(|o| o.config.workspace = Some(workspace)), dir)
}

/// A mandate, its verdict and the message about to be sent.
fn history(h: &H, key: &str) {
    let db = Connection::open(&h.db).expect("the test database");
    let mut parent: Option<String> = None;
    for (n, (role, content)) in [("user", "MANDATE"), ("assistant", "VERDICT"), ("user", "pick up from here")].iter().enumerate() {
        let id = format!("{key}-{n}");
        db.execute(
            "INSERT INTO messages (id, session_key, role, content, parent_id, branch_index, partial) VALUES (?, ?, ?, ?, ?, 0, 0)",
            params![id, key, role, content, parent],
        )
        .expect("a message row");
        parent = Some(id);
    }
}

/// The chat already has a CLI session, so its next spawn is a `--resume`.
fn session(h: &H, key: &str) {
    let db = Connection::open(&h.db).expect("the test database");
    db.execute("INSERT INTO claude_code_sessions (session_key, claude_session_id) VALUES (?, ?)", params![key, ID])
        .expect("a session row");
}

async fn answer(h: &H, key: &str, send: tokio::task::JoinHandle<SendOutcome>) {
    h.broker.line(key, &result("ok"));
    send.await.expect("the send");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_resume_sends_the_recap_when_the_transcript_never_got_the_chat() {
    let answered = r#"{"type":"assistant","message":{"role":"assistant","model":"claude-x","content":[]}}"#;
    let synthetic = r#"{"type":"assistant","message":{"role":"assistant","model":"<synthetic>","content":[]}}"#;
    let recapped = r#"{"type":"user","message":{"role":"user","content":"<conversation_recap>"}}"#;
    let (h, dir) = provider("resume");
    for (key, transcript, owed) in [
        ("interrupted", Some([INTERRUPTED].join("\n")), true),
        ("synthetic", Some([INTERRUPTED, synthetic].join("\n")), true),
        ("answered", Some([INTERRUPTED, answered].join("\n")), false),
        ("recapped", Some([recapped, INTERRUPTED].join("\n")), false),
        // No transcript: the resume is refused and the recovery starts over.
        ("absent", None, false),
    ] {
        session(&h, key);
        history(&h, key);
        let file = dir.join(format!("{ID}.jsonl"));
        let _ = std::fs::remove_file(&file);
        if let Some(lines) = transcript {
            std::fs::write(&file, lines).expect("a transcript");
        }
        let t = Tape::new();
        let send = h.send(key, "pick up from here", &t);
        h.wrote(key, 1).await;
        let written = h.broker.written(key)[0].clone();
        assert_eq!(written.contains("MANDATE") && written.contains("VERDICT"), owed, "{key}: {written}");
        answer(&h, key, send).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_recap_is_owed_until_the_message_is_written() {
    let (h, _) = provider("spawning");
    history(&h, "k");
    lock(&h.broker.0).spawn_delay_ms = 200;
    let t = Tape::new();
    let send = h.send("k", "go on", &t);
    until("the turn to open", || h.pooled("k") && h.pp("k", |pp| pp.stream_handler.is_some())).await;
    h.p.unregister_stream_handler("k", None);
    assert!(send.await.expect("the send").not_sent);
    assert!(h.broker.written("k").is_empty());

    let t = Tape::new();
    let send = h.send("k", "pick up from here", &t);
    h.wrote("k", 1).await;
    assert!(h.broker.written("k")[0].contains("MANDATE"));
    answer(&h, "k", send).await;
    // Written once: the next message goes alone.
    let t = Tape::new();
    let send = h.send("k", "and again", &t);
    h.wrote("k", 2).await;
    assert!(!h.broker.written("k")[1].contains("MANDATE"));
    answer(&h, "k", send).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_resume_refused_by_the_result_sends_the_message_again() {
    let (h, _) = provider("refused");
    session(&h, "k");
    history(&h, "k");
    let t = Tape::new();
    let send = h.send("k", "pick up from here", &t);
    h.wrote("k", 1).await;
    let miss = format!("No conversation found with session ID: {ID}");
    h.broker.line("k", &json!({ "type": "result", "is_error": true, "subtype": "error_during_execution", "errors": [miss] }));
    assert!(!t.ended(), "{:?}", t.methods());
    h.broker.exit("k", Some(1));
    h.wrote("k", 2).await;
    assert!(h.broker.written("k")[1].contains("MANDATE"));
    answer(&h, "k", send).await;
    assert_eq!(t.done().as_deref(), Some("ok"));
}
