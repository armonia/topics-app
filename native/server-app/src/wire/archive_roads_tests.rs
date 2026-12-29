//! EVERY ROAD THAT ARCHIVES A CHAT DOES THE SAME THINGS, the Rust twin of
//! `server/routes/archive-roads.test.ts`.
//!
//! Three chats are prepared alike and each is archived through the server's own
//! routes: `DELETE /api/topics/{id}`, the bulk archive of a project, and the
//! choice of a card's attempt, which discards the other one. Every effect is
//! read back. A step a road skips on purpose goes in [`skipped`], with its reason.
//!
//! @covers TOPIC-ARCHIVE-01

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_attention::api::topic_subject;
use topics_server_attention::attention::store::{AttentionStore, TurnEnd};
use topics_server_claude_code::api::{Phase, SessionTracker};
use topics_server_claude_code::session::tracker::Tracker;
use topics_server_core::rusqlite::params;
use topics_server_fleet::api::commands::Commands;
use topics_server_fleet::commands::StartCommand;
use topics_server_native_agent::chat_procs::{self, ChatProcess};
use topics_server_native_agent::host::chat_processes;
use topics_server_shared::server::ask_user_bridge::AskUserBridge;
use topics_server_worktrees::api::{CardCloser, CloseWaits};
use topics_server_worktrees::cleanup::stand_in::{ScriptedHost, StandIn};

use super::switch_on_tests::{ask, built_with_front};
use crate::App;

const ROADS: [&str; 3] = ["delete", "bulk", "reap"];

/// The reason each road writes on the retirement row: the only wanted difference.
fn reason(road: &str) -> &'static str {
    match road {
        "delete" => "archive",
        "bulk" => "bulk-archive",
        _ => "attempt-reap",
    }
}

/// Effects a road leaves out on purpose: `(effect, why)`.
fn skipped(_road: &str) -> &'static [(&'static str, &'static str)] {
    &[]
}

type Frames = Arc<Mutex<Vec<Value>>>;

/// The front the server posts its window frames to.
async fn front() -> (u16, Frames) {
    let frames = Frames::default();
    let seen = frames.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let router = axum::Router::new().fallback(move |body: axum::body::Bytes| {
        seen.lock().unwrap().extend(serde_json::from_slice(&body).ok());
        async { "{}" }
    });
    tokio::spawn(async move { axum::serve(listener, router).await });
    (port, frames)
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null"])
        .args(args)
        .current_dir(dir)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}

fn checkpoints(project: &Path) -> String {
    git(project, &["for-each-ref", "refs/topics/checkpoints"])
}

async fn eventually(mut done: impl FnMut() -> bool) -> bool {
    for _ in 0..200 {
        if done() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    done()
}

/// What a road has to undo, and where to look for it.
struct Chat {
    id: String,
    key: String,
    project: PathBuf,
    evidence: PathBuf,
    /// Left by a command of the chat, as the guard records it.
    left: ChatProcess,
    child: std::process::Child,
    /// The leader of a running command owned by the topic.
    command_pid: i64,
}

async fn count(app: &Arc<App>, sql: &'static str, value: String) -> i64 {
    app.ctx.db.read_blocking(|db| db.query_row(sql, [&value], |r| r.get(0))).unwrap()
}

async fn prepare(app: &Arc<App>, root: &Path, road: &str) -> Chat {
    let (id, key) = (format!("arch-{road}"), format!("topic:arch-{road}"));
    let project = root.join("projects").join(road);
    std::fs::create_dir_all(&project).unwrap();
    git(&project, &["init", "-q"]);
    std::fs::write(project.join("file.txt"), "one\n").unwrap();
    git(&project, &["add", "."]);
    git(&project, &["commit", "-qm", "one"]);
    let head = git(&project, &["rev-parse", "HEAD"]);
    // A turn checkpoint of this chat, under the slug of its session key.
    git(&project, &["update-ref", &format!("refs/topics/checkpoints/{}/000001-before", key.replace(':', "-")), head.trim()]);

    let path = project.to_string_lossy().into_owned();
    let (topic, session) = (id.clone(), key.clone());
    app.ctx
        .db
        .write(move |db| {
            db.execute("INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES (?1, ?1, ?1, ?2, ?3, 'x', 'x')", params![topic, session, path])?;
            db.execute("INSERT INTO unread (topic_id, last_read_at, unread_count) VALUES (?1, '2026-01-01T00:00:00.000Z', 3)", params![topic])?;
            db.execute("INSERT INTO ui_state (key, value) VALUES (?1, ?2)", params![format!("chat-state-{topic}"), json!({ "openChatTopicIds": [topic] }).to_string()])?;
            db.execute("INSERT INTO ui_state (key, value) VALUES (?1, '{}')", params![format!("topic-browser:{topic}")])?;
            db.execute("INSERT INTO claude_code_sessions (session_key, claude_session_id, created_at, updated_at) VALUES (?1, ?2, 'x', 'x')", params![session, format!("csid-{topic}")])
        })
        .await
        .unwrap();

    let tracker = app.services.find::<Tracker>().unwrap();
    tracker.ingest_hook(&json!({ "session_id": format!("csid-{id}"), "hook_event_name": "UserPromptSubmit" }), None);
    assert!(tracker.get_session_by_key(&key).is_some_and(|s| !matches!(s.phase, Phase::Dormant)), "{road}: no live session");

    let attention = app.services.find::<Mutex<AttentionStore>>().unwrap();
    {
        let mut store = attention.lock().unwrap();
        store.turn_started(&topic_subject(&id), None, None);
        store.turn_ended(&topic_subject(&id), TurnEnd { turn_id: Some("m1".into()), outcome: Some("done".into()), ..TurnEnd::default() });
        assert_eq!(store.get_attention(&topic_subject(&id))["lit"], true, "{road}: subject not lit");
    }
    app.services.find::<AskUserBridge>().unwrap().begin_ask(&key, None, None);

    let evidence = app.ctx.data_dir.join("media").join("chat-evidence").join(&id);
    std::fs::create_dir_all(&evidence).unwrap();
    std::fs::write(evidence.join("scratch.png"), "x").unwrap();

    let child = Command::new("sleep").arg("60").spawn().unwrap();
    let left = ChatProcess { pid: child.id().try_into().unwrap(), started: chat_procs::started_of(child.id().try_into().unwrap()).unwrap(), keep: false };
    chat_processes::record(&app.ctx.db, &key, std::slice::from_ref(&left));

    let commands = app.services.find::<Commands>().unwrap();
    let input = StartCommand {
        project_path: project.to_string_lossy().into_owned(),
        cwd: project.to_string_lossy().into_owned(),
        command: "sleep 60".into(),
        session_key: key.clone(),
        topic_id: Some(id.clone()),
        ..StartCommand::default()
    };
    let command_pid = app.ctx.db.read_blocking(|db| Ok(commands.start_command_process(db, input).unwrap().unwrap().pid)).unwrap();

    Chat { id, key, project, evidence, left, child, command_pid }
}

fn running(pid: i64) -> bool {
    // A zombie is over.
    std::fs::read_to_string(format!("/proc/{pid}/stat")).map_or_else(
        |_| Command::new("ps").args(["-o", "stat=", "-p", &pid.to_string()]).output().is_ok_and(|o| !o.stdout.is_empty() && !o.stdout.starts_with(b"Z")),
        |stat| !stat.rsplit(')').next().unwrap_or_default().trim_start().starts_with('Z'),
    )
}

/// The road, through the route a window or an agent calls.
async fn archive(app: &Arc<App>, road: &str, chat: &Chat) {
    let (status, body) = match road {
        "delete" => ask(app, "DELETE", &format!("/api/topics/{}", chat.id), json!({ "archived": true }), false).await,
        "bulk" => ask(app, "POST", "/api/topics/bulk-archive", json!({ "projectPath": chat.project, "archived": true }), false).await,
        _ => {
            let (status, card) = ask(app, "POST", "/api/boards/_none/tasks", json!({ "text": "fan out" }), false).await;
            assert!(status < 300, "{card}");
            let (card_id, project) = (card["id"].as_str().unwrap().to_string(), card["projectId"].as_str().unwrap().to_string());
            let (task, loser) = (card_id.clone(), chat.id.clone());
            app.ctx
                .db
                .write(move |db| {
                    db.execute("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('winner', 'w', 'w', 'topic:winner', 'x', 'x')", [])?;
                    for (idx, attempt, topic) in [(1, "won", "winner"), (2, "lost", loser.as_str())] {
                        db.execute(
                            "INSERT INTO task_attempts (id, task_id, idx, topic_id, state, created_at) VALUES (?1, ?2, ?3, ?4, 'delivered', '2026-01-01T00:00:00.000Z')",
                            params![attempt, task, idx, topic],
                        )?;
                    }
                    Ok(())
                })
                .await
                .unwrap();
            ask(app, "POST", &format!("/api/boards/{project}/tasks/{card_id}/attempts/won/select"), json!({}), false).await
        }
    };
    assert_eq!(status, 200, "{road}: {body}");
}

async fn effects_of(app: &Arc<App>, root: &Path, frames: &Frames, road: &str) -> Vec<(&'static str, bool)> {
    let mut chat = prepare(app, root, road).await;
    archive(app, road, &chat).await;
    let id = chat.id.clone();
    let bridge = app.services.find::<AskUserBridge>().unwrap();
    let tracker = app.services.find::<Tracker>().unwrap();
    let attention = app.services.find::<Mutex<AttentionStore>>().unwrap();
    let retired = count(app, "SELECT COUNT(*) FROM retirements WHERE ref_id || ' ' || reason = ?1", format!("{id} {}", reason(road))).await;
    let state: String = app.ctx.db.read_blocking(|db| db.query_row("SELECT value FROM ui_state WHERE key = ?1", [format!("chat-state-{id}")], |r| r.get(0))).unwrap();
    let lit = attention.lock().unwrap().get_attention(&topic_subject(&id))["lit"] == true;
    vec![
        ("archived", count(app, "SELECT archived FROM topics WHERE id = ?1", id.clone()).await == 1),
        ("broadcast", eventually(|| frames.lock().unwrap().iter().any(|f| f["type"] == "topic:archived" && f["topic"]["id"] == id.as_str())).await),
        ("unread zero", count(app, "SELECT unread_count FROM unread WHERE topic_id = ?1", id.clone()).await == 0),
        ("gone from ui_state", !state.contains(&format!(r#""openChatTopicIds":["{id}"]"#))),
        ("browser window gone", count(app, "SELECT COUNT(*) FROM ui_state WHERE key = ?1", format!("topic-browser:{id}")).await == 0),
        ("session parked", tracker.get_session_by_key(&chat.key).is_some_and(|s| matches!(s.phase, Phase::Dormant))),
        ("question released", eventually(|| !bridge.has_pending_ask(&chat.key)).await),
        ("attention idle", !lit),
        ("retired", retired == 1),
        ("evidence folder gone", eventually(|| !chat.evidence.exists()).await),
        ("topic processes stopped", eventually(|| !running(chat.command_pid)).await),
        ("chat process stopped", eventually(|| chat.child.try_wait().unwrap().is_some() || chat_procs::started_of(chat.left.pid).as_ref() != Some(&chat.left.started)).await),
        ("checkpoints dropped", eventually(|| checkpoints(&chat.project).is_empty()).await),
    ]
}

#[tokio::test(flavor = "multi_thread")]
async fn every_road_that_archives_a_chat_does_every_step() {
    let (port, frames) = front().await;
    let (at, app) = built_with_front("archive-roads", port).await;
    // The machine's own Trash and process list stay out: a folder is the Trash here.
    let host: ScriptedHost = serde_json::from_value(json!({
        "settings": { "abandonDays": 7, "gcForeign": "off", "maxPerProject": 20, "quarantineDays": 7, "savedOnly": true },
        "trash": app.ctx.data_dir.join("bin"),
        "reportDir": app.ctx.data_dir.join("reports"),
    }))
    .unwrap();
    let ports: StandIn = serde_json::from_value(json!({})).unwrap();
    let waits = CloseWaits { attempts: vec![Duration::from_millis(20); 3], ..CloseWaits::default() };
    super::worktrees::arm_closer_for_test(&app, CardCloser::new(Arc::new(host), Arc::new(ports), app.ctx.db.clone(), app.ctx.data_dir.clone(), waits).into());
    let root = app.ctx.data_dir.parent().unwrap().to_path_buf();
    let _keep = at;

    let mut missed = Vec::new();
    for road in ROADS {
        for (effect, done) in effects_of(&app, &root, &frames, road).await {
            let expected = !skipped(road).iter().any(|(name, _)| *name == effect);
            if done != expected {
                missed.push(format!("{road}: {effect} is {done}"));
            }
        }
    }
    assert!(missed.is_empty(), "{missed:#?}");
}
