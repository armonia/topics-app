//! The same proof as `server/services/chat-evidence.test.ts`, through the
//! server's own routes: a chat writes three files and shows one, is archived,
//! and the folder goes while the shown file still opens.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};

use super::chat_evidence::Doors;
use super::switch_on_tests::{ask, built};
use crate::App;

/// The folder the chat is told about, read off its own context.
async fn folder_told(app: &Arc<App>, id: &str) -> PathBuf {
    let (status, body) = ask(app, "GET", &format!("/api/topics/{id}/context-preview"), Value::Null, false).await;
    assert_eq!(status, 200, "{body}");
    let text = body.to_string();
    let after = text.split("go in ").nth(1).unwrap_or_else(|| panic!("no evidence folder in the context: {body}"));
    PathBuf::from(after.split(" (create it").next().unwrap())
}

fn write(dir: &Path, name: &str) -> String {
    std::fs::create_dir_all(dir).unwrap();
    let path = dir.join(name);
    std::fs::write(&path, name).unwrap();
    path.to_string_lossy().into_owned()
}

#[tokio::test(flavor = "multi_thread")]
async fn archiving_a_chat_removes_its_evidence_and_keeps_what_it_showed() {
    let (_at, app) = built("chat-evidence").await;
    let bin = app.ctx.data_dir.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let into = bin.clone();
    app.services.put(Arc::new(Doors {
        trash: Some(Arc::new(move |path: &Path| topics_server_files::move_to_trash_dir(path, &into, false))),
        list_only: false,
        // The machine's own reading is refused in some containers, and then a folder rightly stays.
        read_processes: || Ok(Vec::new()),
    }));
    app.ctx
        .db
        .write(|db| db.execute("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('o', 'o', 'o', 'topic:o', 'x', 'x')", []))
        .await
        .unwrap();
    let dir = folder_told(&app, "t").await;
    let other = folder_told(&app, "o").await;
    assert!(dir.ends_with("media/chat-evidence/t"), "{dir:?}");
    assert_ne!(dir, other);

    // A sub-agent writes into the folder of the chat that launched it.
    app.ctx
        .db
        .write(|db| {
            db.execute("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('c', 'c', 'c', 'topic:c', 'x', 'x')", [])?;
            db.execute("INSERT INTO subagents (id, parent_session_key, name, cwd, state, created_at, runtime, session_key) VALUES ('c', 'topic:t', 'c', '/', 'running', 'x', 'topics', 'topic:c')", [])
        })
        .await
        .unwrap();
    assert_eq!(folder_told(&app, "c").await, dir);

    let shown = write(&dir, "shown.png");
    let listed = write(&dir, "frame.png");
    write(&dir, "scratch.png");
    write(&other, "theirs.png");
    let text = format!("Here it is\nMEDIA:{shown}");
    let blocks = json!([{ "kind": "tool", "toolCall": { "name": "Bash", "args": { "command": format!("ls {listed}") } } }]).to_string();
    app.ctx
        .db
        .write(move |db| {
            db.execute(
                "INSERT INTO messages (id, session_key, role, content, blocks, timestamp) VALUES ('m', 'topic:t', 'assistant', ?1, ?2, '2026-01-01T00:00:00Z')",
                [&text, &blocks],
            )
        })
        .await
        .unwrap();

    let (status, body) = ask(&app, "DELETE", "/api/topics/t", json!({ "archived": true }), false).await;
    assert_eq!(status, 200, "{body}");
    for _ in 0..200 {
        if !dir.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(!dir.exists(), "the folder stayed");

    let content: String = app.ctx.db.read_blocking(|db| db.query_row("SELECT content FROM messages WHERE id = 'm'", [], |r| r.get(0))).unwrap();
    let kept = PathBuf::from(content.split("MEDIA:").nth(1).unwrap());
    assert!(kept.ends_with("media/chat-attachments/t/shown.png"), "{kept:?}");
    assert_eq!(std::fs::read_to_string(&kept).unwrap(), "shown.png");
    assert!(!kept.with_file_name("frame.png").exists() && !kept.with_file_name("scratch.png").exists());
    assert!(other.join("theirs.png").exists());

    let (status, body) = ask(&app, "DELETE", "/api/topics/t", json!({ "archived": false }), false).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(folder_told(&app, "t").await, dir);
}
