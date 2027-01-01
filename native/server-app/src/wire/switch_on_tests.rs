//! The rows of `before-switch-on.md`, asked to the server's own routes on a
//! freshly migrated database: «Approva per me» and where the notices go.

use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Body;
use axum::http::Request;
use base64::Engine;
use serde_json::{json, Value};
use topics_server_core::{Caller, Ctx, Role};
use topics_server_db::{MigrationSource, OpenOptions, SystemEnv};
use topics_server_native_agent::host::{session::Sessions, NativeAgent};
use topics_server_native_agent::ports::SessionHost;
use tower::ServiceExt;

use crate::App;

pub(crate) struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The app, with a chat `t` working in a registered folder of its own.
pub(crate) async fn built(name: &str) -> (Scratch, Arc<App>) {
    built_with_front(name, 1).await
}

/// The same app, whose frames for the windows go to the front listening on `port`.
pub(crate) async fn built_with_front(name: &str, port: u16) -> (Scratch, Arc<App>) {
    let at = Scratch(std::env::temp_dir().join(format!("topics-switch-on-{name}-{}", std::process::id())));
    let _ = std::fs::remove_dir_all(&at.0);
    let repo = at.0.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let data = at.0.join("data");
    let options = OpenOptions { data_dir: data.clone(), migrations: MigrationSource::Embedded, retired: false, fenced: false };
    drop(topics_server_db::Database::open(&options, &SystemEnv).unwrap());
    let bun = topics_server_core::Bun::new(port, "test");
    let ctx = Ctx {
        db: topics_server_core::Db::new(Some(topics_server_db::database_file_path(&data, false)), [topics_server_core::SOLE_WRITER.to_string()]),
        home: at.0.join("home"),
        data_dir: data,
        caller: Caller::unknown(),
        events: topics_server_core::Events::new(bun.clone()),
        bun,
    };
    let app = App::build(ctx, at.0.clone(), 1);
    let path = repo.to_string_lossy().into_owned();
    app.ctx
        .db
        .write(move |db| {
            db.execute("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p', 'p', 'p', ?1, 'x', 'x')", [&path])?;
            db.execute("INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES ('t', 'n', 'n', 'topic:t', ?1, 'x', 'x')", [&path])?;
            Ok(())
        })
        .await
        .unwrap();
    (at, app)
}

/// A request of this computer's owner, as its window sends it.
pub(crate) async fn ask(app: &Arc<App>, method: &str, path: &str, body: Value, agent: bool) -> (u16, Value) {
    let mut request = Request::builder().method(method).uri(path).header("host", "localhost").header("content-type", "application/json");
    if agent {
        request = request.header("x-topics-session-token", "an-agent");
    } else {
        request = request.header("x-topics-action-origin", "interface");
    }
    let mut request = request.body(Body::from(body.to_string())).unwrap();
    request.extensions_mut().insert(Caller { role: Some(Role::Owner), address: std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST), via_tunnel: false, ..Caller::unknown() });
    let response = app.router().with_state(app.ctx.clone()).oneshot(request).await.unwrap();
    let status = response.status().as_u16();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned())))
}

fn chat(app: &Arc<App>, id: &str) -> (Option<String>, String) {
    let id = id.to_string();
    app.ctx.db.read_blocking(|db| db.query_row("SELECT permission_policy, autonomy_level FROM topics WHERE id = ?1", [&id], |r| Ok((r.get(0)?, r.get(1)?)))).unwrap()
}

/// @covers PERSON-SIG-08
#[tokio::test(flavor = "multi_thread")]
async fn the_level_picker_run_command_child_chats_and_the_native_engine_read_the_policy() {
    let (_at, app) = built("policy").await;
    let force = json!({ "command": "git push --force origin main" });
    let native = Sessions(app.services.find::<NativeAgent>().unwrap());

    // Nobody chose: «Approva per me», which the native engine runs as auto-apply.
    assert_eq!(native.policy_autonomy("topic:t").as_deref(), Some("auto-apply"));

    // The picker writes the policy, and the legacy level with it.
    let (status, body) = ask(&app, "PATCH", "/api/topics/t", json!({ "permissionPolicy": "ask" }), false).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(chat(&app, "t"), (Some("ask".into()), "ask".into()));
    assert_eq!(native.policy_autonomy("topic:t").as_deref(), Some("ask"));

    // `run_command` has the fixed refusals of `Bash`.
    let (status, body) = ask(&app, "POST", "/api/sessions/topic:t/commands/run", force, false).await;
    assert_eq!(status, 403, "{body}");
    assert!(body["error"].as_str().is_some_and(|e| e.contains("refused by a fixed rule")), "{body}");

    // A chat born from a tighter one is pinned to its policy.
    let (status, body) = ask(&app, "POST", "/api/sessions/topic:t/new-topic", json!({ "title": "child" }), false).await;
    assert_eq!(status, 200, "{body}");
    let child: String = app.ctx.db.read_blocking(|db| db.query_row("SELECT id FROM topics WHERE id != 't'", [], |r| r.get(0))).unwrap();
    assert_eq!(chat(&app, &child), (Some("ask".into()), "ask".into()));

    // Loosening is the person's, on the chat, the project and the app default.
    for (method, path, patch) in [
        ("PATCH", "/api/topics/t", json!({ "permissionPolicy": "yolo" })),
        ("PATCH", "/api/projects/p", json!({ "permissionPolicy": "yolo" })),
        ("PUT", "/api/app-settings", json!({ "defaultPermissionPolicy": "yolo" })),
    ] {
        let (status, body) = ask(&app, method, path, patch, true).await;
        assert_eq!(status, 403, "{method} {path}: {body}");
    }
    assert_eq!(chat(&app, "t"), (Some("ask".into()), "ask".into()));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_persons_notice_preferences_are_written_read_and_tried() {
    let (_at, app) = built("notices").await;
    let off = json!({ "phone": false });

    let (status, body) = ask(&app, "PUT", "/api/notifications/preferences/finished", off.clone(), true).await;
    assert_eq!(status, 403, "an agent must not turn them off: {body}");
    let (status, body) = ask(&app, "PUT", "/api/notifications/preferences/finished", off, false).await;
    assert_eq!((status, &body["phone"], &body["mac"]), (200, &json!(false), &json!(true)), "{body}");

    let (status, body) = ask(&app, "GET", "/api/notifications/preferences", Value::Null, false).await;
    assert_eq!(status, 200);
    let finished = body["types"].as_array().and_then(|types| types.iter().find(|t| t["type"] == "finished")).unwrap();
    assert_eq!(finished["phone"], false);

    // One change to several types: refused to an agent, all or none, the rest untouched.
    let night = json!({ "types": ["look", "finished"], "patch": { "sound": { "volume": 30, "quietHours": { "from": "22:00", "to": "08:00" } } } });
    assert_eq!(ask(&app, "PUT", "/api/notifications/preferences", night.clone(), true).await.0, 403);
    let wrong = json!({ "types": ["broken", "nope"], "patch": { "mac": false } });
    assert_eq!(ask(&app, "PUT", "/api/notifications/preferences", wrong, false).await.0, 400);
    let (status, body) = ask(&app, "PUT", "/api/notifications/preferences", night, false).await;
    assert_eq!((status, &body["types"][4]["sound"]["quietHours"]["from"], &body["types"][4]["phone"]), (200, &json!("22:00"), &json!(false)), "{body}");
    assert_eq!((&body["types"][0]["sound"]["volume"], &body["types"][1]["mac"], &body["types"][3]["sound"]["volume"]), (&json!(50), &json!(true), &json!(30)), "{body}");

    // The person's own sound: refused to an agent, kept, given to the type it was chosen for, and read back.
    let own = json!({ "sound": { "id": "own" } });
    let (status, _) = ask(&app, "PUT", "/api/notifications/preferences/finished", own.clone(), false).await;
    assert_eq!(status, 400, "there is no file yet");
    let mut wav = b"RIFF\x28\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x44\xac\0\0\x88\x58\x01\0\x02\0\x10\0data\x04\0\0\0".to_vec();
    wav.extend([1, 0, 2, 0]);
    let file = json!({ "type": "finished", "name": "Bell", "wav": base64::engine::general_purpose::STANDARD.encode(&wav) });
    assert_eq!(ask(&app, "PUT", "/api/notifications/own-sound", file.clone(), true).await.0, 403);
    assert_eq!(ask(&app, "GET", "/api/notifications/own-sound", Value::Null, false).await.0, 404);
    let (status, body) = ask(&app, "PUT", "/api/notifications/own-sound", file, false).await;
    assert_eq!((status, &body["ownSound"]), (200, &json!("Bell")), "{body}");
    assert_eq!((&body["types"][4]["sound"]["id"], &body["types"][4]["phone"]), (&json!("own"), &json!(false)));
    let (status, body) = ask(&app, "GET", "/api/notifications/own-sound", Value::Null, false).await;
    assert_eq!(status, 200);
    assert!(body.as_str().is_some_and(|text| text.starts_with("RIFF")), "{body}");
    assert_eq!(ask(&app, "PUT", "/api/notifications/preferences/look", own, false).await.0, 200);

    let (status, body) = ask(&app, "POST", "/api/notifications/test", json!({ "type": "finished" }), false).await;
    assert_eq!((status, &body["type"]), (200, &json!("finished")), "{body}");
    assert!(body["channels"].is_object() || body["channels"].is_array(), "{body}");
}
