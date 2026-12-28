//! What the server's own routes tell the windows, and what they leave in the database.

use std::sync::Arc;

use serde_json::{json, Value};

use super::nodes::{heard_app, Heard};
use super::switch_on_tests::ask;
use crate::App;

/// A server with a project `p` and a chat `t` in it, and what it publishes.
async fn built(name: &str) -> (Arc<App>, Heard) {
    let (app, heard) = heard_app(name).await;
    let path = app.root.to_string_lossy().into_owned();
    app.ctx
        .db
        .write(move |db| {
            db.execute("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p', 'p', 'p', ?1, 'x', 'x')", [&path])?;
            db.execute("INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES ('t', 'n', 'n', 'topic:t', ?1, 'x', 'x')", [&path])?;
            Ok(())
        })
        .await
        .unwrap();
    (app, heard)
}

async fn ok(app: &Arc<App>, method: &str, path: &str, body: Value) -> Value {
    let (status, answer) = ask(app, method, path, body, false).await;
    assert!((200..300).contains(&status), "{method} {path}: {status} {answer}");
    answer
}

async fn count(app: &Arc<App>, sql: &'static str) -> i64 {
    app.ctx.db.read(move |db| db.query_row(sql, [], |r| r.get(0))).await.unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_notification_a_pinned_question_and_a_pane_delta_are_published() {
    let (app, heard) = built("notes").await;
    ok(&app, "POST", "/api/notifications", json!({ "kind": "turn-done", "title": "done", "dedupeKey": "k" })).await;
    assert_eq!(heard.first("attention:history").await["row"]["title"], "done");

    ok(&app, "POST", "/api/sessions/topic:t/open-questions", json!({ "question": "Which one?", "class": "decision" })).await;
    assert_eq!(heard.first("open-questions:updated").await["questions"][0]["question"], "Which one?");
    assert_eq!(count(&app, "SELECT COUNT(*) FROM open_questions").await, 1);

    ok(&app, "PUT", "/api/ui-state", json!({ "sidebar-width": { "width": 3 } })).await;
    assert!(heard.first("ui-state:patch").await["entries"]["sidebar-width"]["data"]["width"] == 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_closed_version_of_a_big_card_is_recorded_and_its_forecast_published() {
    let (app, heard) = built("plan").await;
    app.ctx
        .db
        .write(|db| {
            db.execute("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('d1', 'p', 'one', 'todo', '2026-06-18T00:00:00Z', '2026-06-18T00:00:00Z')", [])?;
            Ok(())
        })
        .await
        .unwrap();
    let card = json!({ "projectId": "p", "title": "Search", "branches": [{ "area": "A", "cards": ["d1"] }] });
    ok(&app, "PUT", "/api/plan/big-cards?projectId=p", card).await;
    ok(&app, "GET", "/api/plan/forecast?projectId=p&title=Search", Value::Null).await;
    assert_eq!(heard.first("plan:forecast").await["projectId"], "p");

    assert_eq!(count(&app, "SELECT COUNT(*) FROM plan_closed_versions").await, 0);
    ok(&app, "PUT", "/api/plan/big-cards?projectId=p", json!({ "projectId": "p", "title": "Search", "closed": true })).await;
    assert_eq!(count(&app, "SELECT COUNT(*) FROM plan_closed_versions WHERE title_key = 'search'").await, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn goal_steps_and_a_plan_source_are_written() {
    let (app, _heard) = built("rows").await;
    ok(&app, "PUT", "/api/sessions/topic:t/goal", json!({ "content": "ship" })).await;
    ok(&app, "PUT", "/api/sessions/topic:t/goal/steps", json!({ "steps": [{ "content": "one" }, { "content": "two" }] })).await;
    assert_eq!(count(&app, "SELECT COUNT(*) FROM topic_goal_steps").await, 2);

    app.ctx
        .db
        .write(|db| {
            db.execute("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('d1', 'p', 'one', 'todo', 'x', 'x')", [])?;
            Ok(())
        })
        .await
        .unwrap();
    ok(&app, "POST", "/api/plan/sources?projectId=p", json!({ "projectId": "p", "taskId": "d1", "kind": "branch", "label": "topics/x" })).await;
    assert_eq!(count(&app, "SELECT COUNT(*) FROM plan_sources WHERE task_id = 'd1'").await, 1);

}

/// The writers no route of a bare server reaches, on the migrated schema.
#[tokio::test(flavor = "multi_thread")]
async fn what_the_background_parts_remember_lands_in_their_tables() {
    let (app, _heard) = built("memory").await;
    let written = app.ctx.db.write(|db| {
        db.execute("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('c', 'p', 'one', 'todo', 'x', 'x')", [])?;
        topics_server_tasks::side::cards::outcome_news::write_told(db, "topic:t", "c", &["done".into()], "x").unwrap();
        topics_server_chat::external::chat_move::set_move_grant(db, "topic:t", true, "human", "x")?;
        topics_server_prefs::readable_view::store_spec(db, "sig", "Bash", None)?;
        topics_server_prefs::readable_view::store_phrase(db, "Bash", None)?;
        topics_server_tasks::side::runs::attempts::set_no_local_checks_reservation(db, "c", Some(2.0)).unwrap();
        Ok(())
    });
    written.await.unwrap();
    for sql in [
        "SELECT COUNT(*) FROM card_outcome_told WHERE task_id = 'c'",
        "SELECT COUNT(*) FROM chat_move_grants WHERE session_key = 'topic:t'",
        "SELECT COUNT(*) FROM readable_view_cache WHERE signature = 'sig'",
        "SELECT COUNT(*) FROM tool_phrase_cache WHERE tool_name = 'Bash'",
        "SELECT COUNT(*) FROM task_no_local_check_reservations WHERE reservation_gb = 2.0",
    ] {
        assert_eq!(count(&app, sql).await, 1, "{sql}");
    }
}

/// A node that says yes to whatever a paired computer asks about its request.
async fn yes_node() -> String {
    let door = axum::Router::new().fallback(|| async { axum::Json(json!({ "ok": true })) });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, door).await });
    address
}

#[tokio::test(flavor = "multi_thread")]
async fn a_delegation_the_node_approved_is_recorded_and_its_catalog_revoked() {
    use axum::body::Body;
    use tower::ServiceExt;
    let (app, _heard) = built("delegation").await;
    let node = yes_node().await;
    app.ctx
        .db
        .write(move |db| {
            db.execute("INSERT INTO people (id, display_name, created_at, updated_at) VALUES ('me', 'me', 1, 1)", [])?;
            db.execute("INSERT OR REPLACE INTO installation_owners (person_id, added_at, is_default) VALUES ('me', 1, 1)", [])?;
            db.execute("INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, last_heartbeat_at, last_seen_at, created_at, updated_at) VALUES ('m', 'm', 'h', 'a', 'p', '1', 'x', 'x', 'x', 'x')", [])?;
            db.execute(
                "INSERT INTO delegated_node_requests (id, direction, purpose, remote_request_id, claim_secret, code, state, machine_id, base_url, repository_key,
                   origin_device_id, authorization_id, models_json, expires_at, created_at, updated_at)
                 VALUES ('r', 'origin', 'catalog', 'auth-1', 's', 'c', 'approved', 'm', ?1, 'repo', 'd', 'auth-1', '[]', 9999999999999, 1, 1)",
                [&node],
            )?;
            Ok(())
        })
        .await
        .unwrap();
    let ask = |method: &'static str| {
        let app = app.clone();
        async move {
            let mut request = axum::http::Request::builder().method(method).uri("/api/machines/delegated-requests/r").header("host", "localhost").body(Body::empty()).unwrap();
            request.extensions_mut().insert(topics_server_core::Caller::unknown());
            let response = app.router().with_state(app.ctx.clone()).oneshot(request).await.unwrap();
            assert!(response.status().is_success(), "{method}: {}", response.status());
        }
    };
    ask("GET").await;
    assert_eq!(count(&app, "SELECT COUNT(*) FROM machine_repository_authorizations WHERE machine_id = 'm' AND repository_key = 'repo'").await, 1);
    assert_eq!(count(&app, "SELECT COUNT(*) FROM machine_delegated_model_catalogs WHERE revoked_at IS NULL").await, 1);
    ask("DELETE").await;
    assert_eq!(count(&app, "SELECT COUNT(*) FROM machine_delegated_model_catalogs WHERE revoked_at IS NOT NULL").await, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_switch_of_chat_and_a_note_of_memory_are_told() {
    let (app, heard) = built("switch").await;
    app.ctx.db.write(|db| db.execute("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('u', 'Other', 'u', 'topic:u', 'x', 'x')", []).map(drop)).await.unwrap();
    ok(&app, "POST", "/api/sessions/topic:t/switch-topic", json!({ "topicId": "u" })).await;
    assert_eq!(heard.first("topic:switch").await["toSessionKey"], "topic:u");

    ok(&app, "PUT", "/api/memory/t", json!({ "content": "remember" })).await;
    assert_eq!(heard.first("memory:updated").await["topicId"], "t");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_default_provider_is_told_to_the_windows() {
    let (app, heard) = built("gateway").await;
    let registry = app.services.get::<topics_server_providers::registry::registry::Registry>();
    for engine in ["muse", "openai"] {
        registry.register(&topics_server_providers::registry::config::ProviderConfig::new(engine)).expect("engine");
    }
    let other = registry.list().iter().map(|p| p.name.clone()).find(|name| Some(name.as_str()) != registry.default_name().as_deref()).expect("two providers");
    ok(&app, "PUT", "/api/app-settings", json!({ "aiProvider": other })).await;
    assert_eq!(heard.first("gateway:status").await["connected"], true);
}
