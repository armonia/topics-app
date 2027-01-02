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
    let text = body.to_string();
    let after = text.split("go in ").nth(1).unwrap_or_else(|| panic!("no evidence folder in the context: {body}"));
    // The body is JSON text, where every backslash of a Windows path is doubled.
    PathBuf::from(after.split(" (create it").next().unwrap().replace(r"\\", r"\"))
}

fn write(dir: &Path, name: &str) -> String {
    std::fs::create_dir_all(dir).unwrap();
    let path = dir.join(name);
    std::fs::write(&path, name).unwrap();
    path.to_string_lossy().into_owned()
}

/// @covers WORKTREE-23
#[tokio::test(flavor = "multi_thread")]
async fn what_a_chat_puts_in_its_folder_can_be_attached() {
    let (_at, app) = built("chat-evidence-attach").await;
    // The two roots of an installed server: its database folder and the app data folder.
    assert_ne!(app.ctx.data_dir, super::capacity::peaks::app_data_dir(&app));
    let dir = folder_told(&app, "t").await;
    // A name only: nothing is written outside the scratch folders of this test.
    let shot = dir.join("schema.png").to_string_lossy().into_owned();
    assert!(super::tasks_api::media_allowed(&app, &shot), "refused as an attachment: {shot}");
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
    let closer = CardCloser::new(Arc::new(host), Arc::new(ports), app.ctx.db.clone(), super::capacity::peaks::app_data_dir(&app), waits);
    closer.also_clean(app.ctx.data_dir.clone());
    super::worktrees::arm_closer_for_test(&app, closer.clone());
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

    let former = app.ctx.data_dir.join("media").join("chat-evidence").join("t");
    let old = write(&former, "old.png");
    write(&former, "old-scratch.png");
    let said = format!("MEDIA:{old}");
    app.ctx
        .db
        .write(move |db| db.execute("INSERT INTO messages (id, session_key, role, content, timestamp) VALUES ('old', 'topic:t', 'assistant', ?1, '2026-01-01T00:00:00Z')", [&said]))
        .await
        .unwrap();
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
        if !dir.exists() && !former.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(!dir.exists(), "the folder stayed");
    assert!(!former.exists(), "the folder of an earlier release stayed");
    let said: String = app.ctx.db.read_blocking(|db| db.query_row("SELECT content FROM messages WHERE id = 'old'", [], |r| r.get(0))).unwrap();
    let moved = PathBuf::from(said.trim_start_matches("MEDIA:"));
    assert!(moved.starts_with(app.ctx.data_dir.join("media").join("chat-attachments")), "{moved:?}");
    assert_eq!(std::fs::read_to_string(&moved).unwrap(), "old.png");

    let content: String = app.ctx.db.read_blocking(|db| db.query_row("SELECT content FROM messages WHERE id = 'm'", [], |r| r.get(0))).unwrap();
    let now = PathBuf::from(content.split("MEDIA:").nth(1).unwrap().trim());
    for rel in ["styles/site.css", "img/one a.png", "img/two.png", "img/three.png", "img/back.png"] {
        assert!(now.with_file_name("").join(rel).exists(), "{rel}");
    }
    assert!(!now.with_file_name("img").join("stray.png").exists());
    // A rewritten path keeps the separators of the system it was written on.
    let rewritten = std::fs::read_to_string(&now).unwrap().replace('\\', "/");
    assert!(rewritten.contains("chat-attachments/t/full.png") && !rewritten.contains("media/chat-evidence"), "{rewritten}");
    let kept = PathBuf::from(content.split("MEDIA:").nth(2).unwrap());
    assert!(kept.ends_with("media/chat-attachments/t/shown.png"), "{kept:?}");
    assert_eq!(std::fs::read_to_string(&kept).unwrap(), "shown.png");
    assert!(!kept.with_file_name("frame.png").exists() && !kept.with_file_name("scratch.png").exists());
    assert!(other.join("theirs.png").exists());

    // Left behind while the server was down: the start-up pass finds it.
    write(&former, "late.png");
    closer.close_leftovers();
    for _ in 0..200 {
        if !former.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(!former.exists(), "the left folder stayed");

    let (status, body) = ask(&app, "DELETE", "/api/topics/t", json!({ "archived": false }), false).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(folder_told(&app, "t").await, dir);
}

/// The server's own end of turn is what gives a loose folder its owner.
#[tokio::test(flavor = "multi_thread")]
async fn the_end_of_a_turn_gives_the_folder_it_wrote_to_the_chat() {
    let (_at, app) = built("chat-loose-folder").await;
    let media = super::capacity::peaks::app_data_dir(&app).join("media");
    // Unique: the app data folder of the tests may be shared.
    let folder = media.join(format!("loose-takes-{}", std::process::id()));
    super::worktrees::loose_folders::claim(&app);
    let started = topics_server_core::js::now_ms();
    tokio::time::sleep(Duration::from_millis(50)).await;
    write(&folder, "1.png");
    let call = json!([{ "name": "bash", "args": { "command": format!("cp /tmp/1.png {}/1.png", folder.display()) }, "status": "success", "startedAt": started, "endedAt": topics_server_core::js::now_ms() }]).to_string();
    app.ctx
        .db
        .write(move |db| {
            let sql = "INSERT INTO messages (id, session_key, role, content, tool_calls, timestamp, sort_order) VALUES (?1, 'topic:t', ?2, 'x', ?3, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?4)";
            db.execute(sql, topics_server_core::rusqlite::params!["u", "user", "[]", 1])?;
            db.execute(sql, topics_server_core::rusqlite::params!["a", "assistant", call, 2])
        })
        .await
        .unwrap();
    app.services.get::<topics_server_chat::api::TurnEnded>().announce("topic:t");
    let record = folder.join(".topics-owners");
    for _ in 0..500 {
        if record.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let said = std::fs::read_to_string(&record).expect("an owner");
    assert!(said.starts_with(&format!("chat-evidence/t\t{started}\t")), "{said}");
    let _ = std::fs::remove_dir_all(&folder);
}
