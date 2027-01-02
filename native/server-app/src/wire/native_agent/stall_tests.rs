//! A headless turn that says nothing, in the real turn host: the judge ends the
//! one whose model stopped in the middle of a sentence, and is not even asked
//! about the one whose command is long and silent.

use std::os::unix::fs::PermissionsExt;
use std::time::Duration;

use topics_server_chat::turn::headless_turns::{run_headless_turn, HeadlessOptions};
use topics_server_providers::registry::Registry;

use super::*;
use crate::wire::chat::{Headless, TurnEnds};

const IDLE_MS: i64 = 1500;

pub(super) struct Bench {
    pub base: PathBuf,
    pub app: Arc<App>,
}

impl Drop for Bench {
    fn drop(&mut self) {
        end_daemon(&self.app);
        let _ = std::fs::remove_dir_all(&self.base);
    }
}

/// The server on `url`, with a judge that finds every turn stuck and notes that
/// it was asked.
pub(super) async fn bench(name: &str, url: &str) -> Bench {
    let base = std::env::current_exe().unwrap().parent().unwrap().join(format!("{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    for dir in ["work", "home/.claude", "root"] {
        std::fs::create_dir_all(base.join(dir)).unwrap();
    }
    let credentials = json!({"claudeAiOauth":{"accessToken":"stub-token","refreshToken":"stub-refresh","expiresAt":4102444800000u64}});
    std::fs::write(base.join("home/.claude/.credentials.json"), credentials.to_string()).unwrap();
    let judge = base.join("claude");
    std::fs::write(&judge, format!("#!/bin/sh\ncase \"$1\" in --version) echo 2.1.220; exit 0;; esac\ncat >> '{}'\necho '{{\"type\":\"result\",\"result\":\"stuck\"}}'\n", base.join("asked").display())).unwrap();
    std::fs::set_permissions(&judge, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::env::set_var("TOPICS_CLAUDE_CLI_PATH", &judge);

    let app = built(&base, url);
    let work = base.join("work").to_string_lossy().into_owned();
    let registry = app.services.get::<Registry>();
    registry.register(&ProviderConfig::new("claude-code")).unwrap();
    registry.register(&ProviderConfig::new("native").with("defaultWorkspace", Some(work.clone()))).unwrap();
    let topic = format!("INSERT INTO topics (id, name, slug, session_key, provider, project_path, created_at, updated_at) VALUES ('s','s','s','topic:s','topics','{work}','x','x')");
    app.ctx.db.write(move |db| db.execute_batch(&topic)).await.unwrap();
    crate::wire::chat::start(&app);
    Bench { base, app }
}

impl Bench {
    /// A turn as the dispatcher runs a card's, to its end.
    pub async fn turn(&self) -> Value {
        let headless = self.app.services.get::<Headless>();
        let options = HeadlessOptions { timeout_ms: 0, idle_ms: Some(IDLE_MS) };
        let turn = tokio::task::spawn_blocking(move || run_headless_turn(&*headless, "topic:s", "go", options, None, &[]));
        tokio::time::timeout(Duration::from_secs(40), turn).await.expect("the turn never ended").unwrap().unwrap()
    }

    fn asked(&self) -> String {
        std::fs::read_to_string(self.base.join("asked")).unwrap_or_default()
    }

    /// The text of the answer, and whether its row is still open.
    pub fn answer(&self) -> (String, bool) {
        let read = |db: &topics_server_core::rusqlite::Connection| {
            db.query_row("SELECT content, partial FROM messages WHERE session_key = 'topic:s' AND role = 'assistant'", [], |r| Ok((r.get(0)?, r.get::<_, i64>(1)? != 0)))
        };
        self.app.ctx.db.read_blocking(read).unwrap()
    }
}

/// A model that begins its answer and never goes on, with the connection open.
async fn stalled() -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let mut request = vec![0u8; 1 << 16];
                let read = socket.read(&mut request).await.unwrap_or(0);
                if !request[..read].starts_with(b"POST /v1/messages") {
                    let _ = socket.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}").await;
                    return;
                }
                let begun = sse(&[
                    json!({"type":"message_start","message":{"usage":{"input_tokens":1}}}),
                    json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
                    json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"I was about to"}}),
                ]);
                let _ = socket.write_all(format!("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n{begun}").as_bytes()).await;
                // Held open until the other side lets go.
                while socket.read(&mut request).await.is_ok_and(|n| n > 0) {}
            });
        }
    });
    url
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_whose_model_stops_mid_sentence_is_ended_by_the_judge() {
    let _machine = MACHINE.lock().await;
    let bench = bench("stall", &stalled().await).await;
    let end = bench.turn().await;
    assert_eq!((&end["end"], &end["cause"]), (&json!("cancelled"), &json!("stall")), "{end}");
    assert!(bench.asked().contains("I was about to"), "the judge reads the end of the chat: {}", bench.asked());
    // Its process goes with it, or the next turn of the card finds it there.
    let registry = bench.app.services.get::<Registry>();
    for _ in 0..200 {
        if !bench.answer().1 && registry.turn_alive("topic:s") != Some(true) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(bench.answer(), ("I was about to".into(), false));
    assert_ne!(registry.turn_alive("topic:s"), Some(true), "the turn host works on after the stop");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_long_silent_command_is_not_a_stall() {
    let _machine = MACHINE.lock().await;
    let url = stub(vec![("bash", json!({ "command": "sleep 5; echo built > proof" }))]).await;
    let bench = bench("long-tool", &url).await;
    let end = bench.turn().await;
    assert_eq!(end["end"], "end_turn", "{end}");
    assert_eq!(bench.asked(), "", "the judge was asked about a running command");
    assert_eq!(std::fs::read_to_string(bench.base.join("work/proof")).unwrap().trim(), "built");
    assert_eq!(bench.answer(), ("done".into(), false));
    assert!(bench.app.services.get::<TurnEnds>().read("topic:s").is_none(), "the end is taken once");
}
