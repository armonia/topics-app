//! A cloud delivery of a card that asks for pictures, end to end (the cases of
//! `dispatch-overflow.visual-return.test.ts`): the real engine, cloud lane and git,
//! a fake sessions API on the loopback and a real origin that the "session" pushes to.

use std::sync::{Arc, Mutex};

use axum::extract::{Path as Segment, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_fleet::machine::store::MachineStore;
use topics_server_remote_agents::cloud::node::{CLOUD_NODE_BASE_URL, CLOUD_NODE_HOST, CLOUD_NODE_NAME};
use topics_server_shared::services::cloud_visual_proof::{NO_PICTURES_NOTE, PROOF_DIR};

use super::e2e_tests::{git, server, World};
use crate::wire::remote_agents::CloudLane;

const COMPARE: &str = "Allega le immagini di confronto della pagina sul ramo."; // allow-italian: card words
const PNG: [u8; 9] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00];

#[derive(Default)]
struct Sessions {
    /// The first message of each session.
    prompts: Vec<String>,
    /// The events of the session of the same index.
    events: Vec<Vec<Value>>,
}

type Shared = Arc<Mutex<Sessions>>;

async fn create(State(state): State<Shared>, Json(body): Json<Value>) -> Json<Value> {
    let mut all = state.lock().unwrap();
    all.prompts.push(body.to_string());
    all.events.push(Vec::new());
    Json(json!({ "id": format!("session_{}", all.prompts.len()) }))
}

async fn events(State(state): State<Shared>, Segment(id): Segment<String>) -> Json<Value> {
    let all = state.lock().unwrap();
    let index: usize = id.trim_start_matches("session_").parse().unwrap_or(1);
    let data = all.events.get(index - 1).cloned().unwrap_or_default();
    let last = data.last().map(|e| e["uuid"].clone());
    Json(json!({ "data": data, "has_more": false, "last_id": last }))
}

fn fake_api() -> (String, Shared) {
    let state = Shared::default();
    let router = Router::new()
        .route("/v1/environment_providers", get(|| async { Json(json!({ "environments": [{ "environment_id": "env", "kind": "anthropic_cloud", "state": "active" }] })) }))
        .route("/v1/sessions", post(create))
        .route("/v1/sessions/{id}/events", get(events).post(|| async { Json(json!({})) }))
        .route("/v1/sessions/{id}/archive", post(|| async { Json(json!({})) }))
        .with_state(state.clone());
    let listener = server().block_on(tokio::net::TcpListener::bind("127.0.0.1:0")).unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    server().spawn(async move { axum::serve(listener, router).await.unwrap() });
    (url, state)
}

struct Cloud {
    world: World,
    sessions: Shared,
    machine: String,
}

impl Cloud {
    /// The card is pinned to the cloud; its words ask for no picture yet.
    fn new() -> Cloud {
        let (url, sessions) = fake_api();
        let world = World::new(&[]);
        world.app.services.find::<CloudLane>().expect("the cloud lane").base.set(Some(&url));
        let store = world.app.services.find::<MachineStore>().expect("the machine store");
        let row = server().block_on(store.upsert_node(CLOUD_NODE_HOST, CLOUD_NODE_NAME, CLOUD_NODE_BASE_URL, None)).unwrap();
        let machine = row.id.as_str().unwrap().to_string();
        let cloud = Cloud { world, sessions, machine };
        cloud.db().execute("UPDATE tasks SET text = 'Header', requires = NULL, machine_id = ?1 WHERE id = 'card'", [&cloud.machine]).unwrap();
        cloud
    }

    fn db(&self) -> Connection {
        Connection::open(topics_server_db::database_file_path(&self.world.app.ctx.data_dir, false)).unwrap()
    }

    fn launched(&self, session: usize) -> String {
        self.world.until("launch on the cloud", |w| self.sessions.lock().unwrap().prompts.len() == session && w.card()["status"] == "in_progress");
        self.sessions.lock().unwrap().prompts[session - 1].clone()
    }

    /// The session pushes its branch (with the pictures added and removed, or without) and ends.
    fn delivers(&self, session: usize, pictures: bool) {
        let prompt = self.launched(session);
        let from = prompt.find("claude/card-").expect("the branch of the prompt");
        let branch: String = prompt[from..].chars().take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-')).collect();
        // Only now does the card ask: a card that asks from the start does not launch on a machine with no browser.
        self.db().execute("UPDATE tasks SET description = ?1 WHERE id = 'card' AND (description IS NULL OR description = '')", [COMPARE]).unwrap();
        let root = &self.world.folder.0;
        let name = format!("session-{session}");
        let clone = root.join(&name);
        git(root, &["clone", "-q", "origin.git", &name]);
        git(&clone, &["config", "user.name", "Sam Rossi"]);
        git(&clone, &["config", "user.email", "sam@example.invalid"]);
        git(&clone, &["checkout", "-qb", &branch]);
        std::fs::write(clone.join(format!("done-{session}.txt")), "done in the cloud\n").unwrap();
        git(&clone, &["add", "-A"]);
        git(&clone, &["commit", "-qm", "cloud work\n\nChange: internal"]);
        if pictures {
            std::fs::create_dir(clone.join(PROOF_DIR)).unwrap();
            std::fs::write(clone.join(PROOF_DIR).join("before.png"), PNG).unwrap();
            git(&clone, &["add", "-f", PROOF_DIR]);
            git(&clone, &["commit", "-qm", "pictures"]);
            git(&clone, &["rm", "-rq", PROOF_DIR]);
            git(&clone, &["commit", "-qm", "remove pictures"]);
        }
        git(&clone, &["push", "-q", "origin", &branch]);
        self.sessions.lock().unwrap().events[session - 1] =
            vec![json!({ "uuid": format!("r{session}"), "type": "result", "subtype": "success", "result": "Le immagini che ti ho inviato." })]; // allow-italian: what the session says
    }

    fn told(&self) -> usize {
        self.world.thread().iter().filter(|c| c.starts_with(NO_PICTURES_NOTE)).count()
    }

    fn media(&self) -> Vec<String> {
        let db = self.db();
        let mut rows = db.prepare("SELECT media FROM task_comments WHERE task_id = 'card' AND media IS NOT NULL").unwrap();
        let found = rows.query_map([], |r| r.get::<_, String>(0)).unwrap().map(Result::unwrap).collect();
        found
    }
}

/// @covers KANBAN-CLOUD-PICTURES-01
#[test]
fn a_cloud_delivery_with_its_pictures_enters_review_and_they_are_on_the_card() {
    let cloud = Cloud::new();
    cloud.delivers(1, true);
    cloud.world.until("review", |w| w.card()["status"] == "review");
    assert!(cloud.media().iter().any(|m| m.contains("before.png")), "{:?} {:#?}", cloud.media(), cloud.world.thread());
    assert_eq!(cloud.told(), 0);
}

/// @covers KANBAN-CLOUD-PICTURES-01
#[test]
fn without_pictures_it_goes_back_to_the_session_and_the_second_time_leaves_the_cloud() {
    let cloud = Cloud::new();
    cloud.delivers(1, false);
    cloud.world.until("sent back", |w| {
        assert_ne!(w.card()["status"], "review", "a delivery without pictures entered review: {:#?}", w.thread());
        cloud.told() == 1
    });
    // Same machine: the session's second round, to read why.
    let brief = cloud.launched(2);
    assert!(brief.contains(NO_PICTURES_NOTE), "{brief}");
    assert!(brief.contains(PROOF_DIR), "{brief}");
    assert_eq!(cloud.world.card()["machineId"], cloud.machine.as_str());
    cloud.delivers(2, false);
    cloud.world.until("off the cloud", |w| {
        assert_ne!(w.card()["status"], "review", "a delivery without pictures entered review: {:#?}", w.thread());
        cloud.told() >= 2 && w.card()["machineId"] != cloud.machine.as_str()
    });
    let card = cloud.world.card();
    assert!(card["overflowSkipMachines"].to_string().contains(&cloud.machine), "{card}");
}
