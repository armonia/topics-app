//! `GET /api/plan` over a migrated database with seeded rows.

use std::net::IpAddr;

use topics_server_core::{Bun, Caller, Db, SOLE_WRITER};
use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};

use super::*;

async fn get(ctx: &Ctx, uri: &str) -> (StatusCode, Value) {
    let response = plan_route(None, ctx.clone(), Method::GET, uri.parse().unwrap(), Bytes::new()).await;
    let status = response.status();
    let body = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (status, serde_json::from_slice(&body).unwrap_or_default())
}

#[tokio::test]
async fn the_plan_answers_with_the_seeded_projects() {
    let base = std::env::temp_dir().join(format!("wire-plan-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let data = base.join("data");
    let options = OpenOptions { data_dir: data.clone(), migrations: MigrationSource::default(), retired: false, fenced: false };
    let database = Database::open(&options, &SystemEnv).unwrap();
    let db = database.connection();
    db.execute_batch(
        "INSERT INTO projects (id, name, path, slug, created_at, updated_at) VALUES ('u1', 'Alpha', '/nowhere/alpha', 'alpha', 'now', 'now');
         INSERT INTO plan_areas (id, project_id, name, position, created_at, updated_at) VALUES ('a1', 'zeta-abc123', 'Area', 0, 'now', 'now');
         INSERT INTO plan_milestones (id, area_id, title, position, created_at, updated_at) VALUES ('m1', 'a1', 'First', 0, 'now', 'now');
         INSERT INTO tasks (id, text, project_id, status, created_at, updated_at) VALUES ('t1', 'placed', 'zeta-abc123', 'todo', '2000-01-01', '2000-01-01');
         INSERT INTO tasks (id, text, project_id, status, created_at, updated_at) VALUES ('t2', 'waiting', 'zeta-abc123', 'review', 'now', 'now');
         INSERT INTO tasks (id, text, project_id, status, created_at, updated_at) VALUES ('t3', 'closed', 'beta-abc123', 'done', 'now', 'now');
         INSERT INTO tasks (id, text, project_id, status, created_at, updated_at) VALUES ('t4', 'loose', 'beta-abc123', 'todo', 'now', 'now');
         INSERT INTO plan_task_links (task_id, milestone_id, created_at) VALUES ('t1', 'm1', 'now');",
    )
    .unwrap();
    let path = database.opened().path.clone();
    database.close(&SystemEnv).unwrap();
    let bun = Bun::new(1, "test");
    let ctx = Ctx {
        db: Db::new(Some(path), [SOLE_WRITER.to_string()]),
        home: base.clone(),
        data_dir: data,
        caller: Caller::new(None, IpAddr::from([127, 0, 0, 1]), false),
        events: Events::new(bun.clone()),
        bun,
    };

    let (status, plan) = get(&ctx, "/api/plan").await;
    assert_eq!(status, StatusCode::OK, "{plan}");
    let names: Vec<&str> = plan["projects"].as_array().unwrap().iter().filter_map(|p| p["name"].as_str()).collect();
    // The project with a card in review goes first, before the alphabet.
    assert_eq!(names, ["zeta", "beta"]);
    let zeta = &plan["projects"][0];
    assert_eq!(zeta["activity"], json!({ "state": "review", "count": 1 }));
    assert_eq!(zeta["areas"][0]["milestones"][0]["tasks"][0]["id"], "t1");
    assert_eq!(zeta["unplaced"]["tasks"][0]["id"], "t2");
    assert_eq!(plan["projects"][1]["unplaced"]["tasks"].as_array().unwrap().len(), 1);

    let (_, plan) = get(&ctx, "/api/plan?projectId=beta-abc123&includeDone=1").await;
    assert_eq!(plan["includeDone"], true);
    assert_eq!(plan["projects"].as_array().unwrap().len(), 1);
    assert_eq!(plan["projects"][0]["unplaced"]["tasks"].as_array().unwrap().len(), 2);
    let _ = std::fs::remove_dir_all(&base);
}
