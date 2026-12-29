//! The same proof as `server/services/chat-evidence.test.ts`, through the
//! server's own routes: a chat writes three files and shows one, is archived,
//! and the folder goes while the shown file still opens.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_worktrees::api::{CardCloser, CloseWaits};
use topics_server_worktrees::cleanup::stand_in::{ScriptedHost, StandIn};

use super::switch_on_tests::{ask, built};
use crate::App;

/// The folder the chat is told about, read off its own context.
async fn folder_told(app: &Arc<App>, id: &str) -> PathBuf {
    let (status, body) = ask(app, "GET", &format!("/api/topics/{id}/context-preview"), Value::Null, false).await;
    assert_eq!(status, 200, "{body}");
    // Read from the string itself: in the serialized JSON a Windows path has its backslashes doubled.
    fn told(value: &Value) -> Option<&str> {
        match value {
            Value::String(text) => text.split_once("go in ").map(|(_, after)| after),
            Value::Array(items) => items.iter().find_map(told),
            Value::Object(fields) => fields.values().find_map(told),
            _ => None,
        }
    }
    let after = told(&body).unwrap_or_else(|| panic!("no evidence folder in the context: {body}"));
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
    // The machine's own Trash and process list stay out: a folder is the Trash here.
    let host: ScriptedHost = serde_json::from_value(json!({
        "settings": { "abandonDays": 7, "gcForeign": "off", "maxPerProject": 20, "quarantineDays": 7, "savedOnly": true },
        "trash": app.ctx.data_dir.join("bin"),
        "reportDir": app.ctx.data_dir.join("reports"),
    }))
    .unwrap();
    let ports: StandIn = serde_json::from_value(json!({})).unwrap();
    let waits = CloseWaits { attempts: vec![Duration::from_millis(20); 3], ..CloseWaits::default() };
    let closer = CardCloser::new(Arc::new(host), Arc::new(ports), app.ctx.db.clone(), app.ctx.data_dir.clone(), waits);
    super::worktrees::arm_closer_for_test(&app, closer);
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
    // A shown page takes the files it names, and what they name.
    let (report, img) = (dir.join("report"), dir.join("report").join("img"));
    let full = write(&dir, "full.png");
    for name in ["one a.png", "two.png", "three.png", "back.png", "stray.png"] {
        write(&img, name);
    }
    write(&report.join("styles"), "site.css");
    std::fs::write(report.join("styles/site.css"), r#"body { background: url("../img/back.png") }"#).unwrap();
    let page = write(&report, "index.html");
    std::fs::write(
        &page,
        format!(r#"<link href="styles/site.css?v=2"><img src='img/one%20a.png'><img srcset="img/two.png 1x, img/three.png 2x"><a href="https://example.com/img/stray.png">x</a><img src="{full}">"#),
    )
    .unwrap();
    let text = format!("Here it is\nMEDIA:{page}\nMEDIA:{shown}");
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
    let now = PathBuf::from(content.split("MEDIA:").nth(1).unwrap().trim());
    for rel in ["styles/site.css", "img/one a.png", "img/two.png", "img/three.png", "img/back.png"] {
        assert!(now.with_file_name("").join(rel).exists(), "{rel}");
    }
    assert!(!now.with_file_name("img").join("stray.png").exists());
    // The page keeps the separators it was written with.
    let rewritten = std::fs::read_to_string(&now).unwrap().replace('\\', "/");
    assert!(rewritten.contains("chat-attachments/t/full.png") && !rewritten.contains("media/chat-evidence"), "{rewritten}");
    let kept = PathBuf::from(content.split("MEDIA:").nth(2).unwrap());
    assert!(kept.ends_with("media/chat-attachments/t/shown.png"), "{kept:?}");
    assert_eq!(std::fs::read_to_string(&kept).unwrap(), "shown.png");
    assert!(!kept.with_file_name("frame.png").exists() && !kept.with_file_name("scratch.png").exists());
    assert!(other.join("theirs.png").exists());

    let (status, body) = ask(&app, "DELETE", "/api/topics/t", json!({ "archived": false }), false).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(folder_told(&app, "t").await, dir);
}
