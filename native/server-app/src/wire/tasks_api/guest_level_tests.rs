//! @covers GUEST-12
//!
//! The level the guest's inventory prints on a card is the one its door applies:
//! each listed card is written on through the task routes, as that guest.

use std::collections::BTreeMap;
use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_people::solo::{agent_start, Ask};
use topics_server_tasks_api::{Identity, Request, TasksApi};

use super::owners_tests::{app, one};
use crate::App;

/// A request of the guest's tablet to the routes of the cards.
async fn as_guest(app: &Arc<App>, method: &str, path: &str, body: Value) -> (u16, Value) {
    let api = app.services.get::<TasksApi>();
    let identity = Some(Identity { role: "guest".into(), device_id: Some("tablet".into()) });
    let request = Request { method: method.into(), path: path.into(), body: body.to_string().into_bytes(), identity, ..Default::default() };
    let outcome = tokio::task::spawn_blocking(move || api.handle(&request)).await.unwrap().expect("a route");
    (outcome.reply.status, serde_json::from_slice(&outcome.reply.body).unwrap_or(Value::Null))
}

/// `GET /api/auth/shared` of the tablet: the level of each listed card.
fn inventory(app: &Arc<App>) -> BTreeMap<String, String> {
    let ask = Ask { method: "GET".into(), path: "/api/auth/shared".into(), device_id: Some("tablet".into()), ..Ask::default() };
    let shared = app.ctx.db.read_blocking(move |db| Ok(agent_start::shared(db, 1, &ask, None))).unwrap();
    assert_eq!(shared.status, 200, "{}", shared.body);
    let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
    shared.body["tasks"].as_array().unwrap().iter().map(|t| (text(&t["id"]), text(&t["level"]))).collect()
}

/// Every listed card gives exactly what its level says, and nothing else.
async fn assert_the_door_agrees(app: &Arc<App>) {
    for (id, level) in inventory(app) {
        assert_eq!(as_guest(app, "GET", &format!("/api/tasks/{id}"), Value::Null).await.0, 200, "{id} is listed and does not open");
        let writes = [
            ("comment", "POST", format!("/api/tasks/{id}/comments"), json!({ "content": "from the guest" }), level != "read"),
            ("edit", "PATCH", format!("/api/tasks/{id}"), json!({ "text": format!("{id}, rewritten") }), level == "edit"),
        ];
        for (need, method, path, body, conveyed) in writes {
            let (status, said) = as_guest(app, method, &path, body).await;
            if conveyed {
                assert!(status < 300, "{id} is shown at {level} and refuses {need}: {status} {said}");
            } else {
                assert_eq!((status, &said["code"], &said["need"], &said["have"]), (403, &json!("guest_level_denied"), &json!(need), &json!(level)), "{id}");
            }
        }
        let text: String = one(app, &format!("SELECT text FROM tasks WHERE id = '{id}'"));
        assert_eq!(text, if level == "edit" { format!("{id}, rewritten") } else { "as born".to_string() });
        let comments: i64 = one(app, &format!("SELECT COUNT(*) FROM task_comments WHERE task_id = '{id}' AND author = 'guest:tablet'"));
        assert_eq!(comments, i64::from(level != "read"), "{id}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_inventory_shows_each_card_at_the_level_its_door_applies() {
    let app = app("guest-level");
    let seed = |sql: &'static str| app.ctx.db.write(move |db| db.execute_batch(sql));
    seed(
        "INSERT INTO people (id, display_name, created_at, updated_at) VALUES ('guest', 'Guest', 1, 1);
         INSERT INTO orgs (id, name, created_at, updated_at) VALUES ('team', 'Team', 1, 1);
         INSERT INTO org_members (org_id, person_id, joined_at, updated_at) VALUES ('team', 'guest', 1, 1);
         INSERT INTO devices (id, name, token_hash, created_at, role, person_id) VALUES ('tablet', 'Tablet', 'h', 1, 'guest', 'guest');
         INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES
           ('read', 'p', 'as born', 'backlog', '2026-01-01', '2026-01-01'),
           ('comment', 'p', 'as born', 'backlog', '2026-01-01', '2026-01-01'),
           ('edit', 'p', 'as born', 'backlog', '2026-01-01', '2026-01-01'),
           ('two-rows', 'p', 'as born', 'backlog', '2026-01-01', '2026-01-01'),
           ('unshared', 'p', 'as born', 'backlog', '2026-01-01', '2026-01-01'),
           ('inherited', 'shared', 'as born', 'backlog', '2026-01-01', '2026-01-01'),
           ('inherited-own', 'shared', 'as born', 'backlog', '2026-01-01', '2026-01-01'),
           ('inherited-denied', 'shared', 'as born', 'backlog', '2026-01-01', '2026-01-01');
         INSERT INTO grants (id, subject_type, subject_id, resource_type, resource_id, level, granted_at) VALUES
           ('g1', 'device', 'tablet', 'task', 'read', 'read', 1),
           ('g2', 'person', 'guest', 'task', 'comment', 'comment', 1),
           ('g3', 'device', 'tablet', 'task', 'edit', 'edit', 1),
           ('g4', 'device', 'tablet', 'task', 'two-rows', 'read', 1),
           ('g5', 'org', 'team', 'task', 'two-rows', 'edit', 1),
           ('g6', 'person', 'guest', 'project', 'shared', 'edit', 1),
           ('g7', 'device', 'tablet', 'task', 'inherited-own', 'comment', 1),
           ('g8', 'device', 'tablet', 'task', 'inherited-denied', 'deny', 1);",
    )
    .await
    .unwrap();
    let expected = [("comment", "comment"), ("edit", "edit"), ("inherited", "read"), ("inherited-own", "comment"), ("read", "read"), ("two-rows", "edit")];
    assert_eq!(inventory(&app), BTreeMap::from(expected.map(|(id, level)| (id.to_string(), level.to_string()))));
    assert_the_door_agrees(&app).await;
    for hidden in ["unshared", "inherited-denied"] {
        assert_eq!(as_guest(&app, "GET", &format!("/api/tasks/{hidden}"), Value::Null).await.0, 403, "{hidden}");
    }

    // The owner raises one card: the next inventory and the door move together.
    seed("UPDATE grants SET level = 'edit' WHERE id = 'g1'").await.unwrap();
    assert_eq!(inventory(&app)["read"], "edit");
    assert!(as_guest(&app, "PATCH", "/api/tasks/read", json!({ "text": "raised" })).await.0 < 300);
    assert_eq!(one::<String>(&app, "SELECT text FROM tasks WHERE id = 'read'"), "raised");
}
