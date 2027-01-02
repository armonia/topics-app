//! The writes, on a small database and a real git repository. The board is a
//! stand-in that keeps the rows the routes read back.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};

use rusqlite::Connection;
use serde_json::{json, Map, Value};
use topics_server_core::{Db, SOLE_WRITER};

use crate::ports::{BoardReply, CardError, Headers, Host, NewCard, NotWired, SettingError};
use crate::{Answer, Body, Call, Env, Identity, Nodes};

const SCHEMA: &str = "
CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT, archived INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0);
CREATE TABLE project_quota (project_id TEXT PRIMARY KEY, paused_at TEXT, hold_until INTEGER);
CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT, text TEXT, status TEXT, dispatch_state TEXT, dispatch_error TEXT,
  claude_task_id TEXT UNIQUE, archived INTEGER DEFAULT 0, base_branch TEXT, assigned_topic_id TEXT, machine_id TEXT,
  delivery_branch TEXT, delivery_commit TEXT, delivery_files_changed INTEGER, delivery_insertions INTEGER, delivery_deletions INTEGER,
  agent_tokens INTEGER, agent_cache_read_tokens INTEGER, agent_cost_cents REAL, requires TEXT, blocked_by_task_id TEXT);
CREATE TABLE task_comments (id TEXT, task_id TEXT, author TEXT, content TEXT, kind TEXT, media TEXT, created_at TEXT);
CREATE TABLE node_devices (device_id TEXT PRIMARY KEY, machine_id TEXT, origin TEXT);
CREATE TABLE node_run_callers (task_id TEXT PRIMARY KEY, device_id TEXT, machine_id TEXT, created_at INTEGER);
CREATE TABLE primary_state (id INTEGER PRIMARY KEY, channel_device_id TEXT);
CREATE TABLE devices (id TEXT PRIMARY KEY, person_id TEXT, revoked_at INTEGER);
CREATE TABLE installation_owners (person_id TEXT, is_default INTEGER);
CREATE TABLE machines (id TEXT, hostname TEXT);
CREATE TABLE task_attempts (task_id TEXT, worktree_id TEXT, idx INTEGER);
CREATE TABLE delegated_node_requests (id TEXT PRIMARY KEY, direction TEXT, purpose TEXT, remote_request_id TEXT, claim_hash TEXT, code TEXT,
  state TEXT, machine_id TEXT, capability_id TEXT, repository_key TEXT, origin_person_id TEXT, origin_device_id TEXT, model TEXT, effort TEXT,
  max_duration_minutes INTEGER, expires_at INTEGER, created_at INTEGER, updated_at INTEGER, authorization_id TEXT, local_project_id TEXT,
  local_person_id TEXT, revoke_pending INTEGER DEFAULT 0, last_error TEXT, base_url TEXT, claim_secret TEXT);
CREATE TABLE delegated_node_authorizations (id TEXT PRIMARY KEY, capability_id TEXT, credential_hash TEXT, subject_person_id TEXT,
  subject_device_id TEXT, machine_id TEXT, repository_key TEXT, model TEXT, effort TEXT, max_duration_minutes INTEGER, max_attempts INTEGER,
  fanout INTEGER, authorized_by_person_id TEXT, authorized_at INTEGER, expires_at INTEGER, revoked_at INTEGER, revoked_by_person_id TEXT);
CREATE TABLE machine_repository_authorizations (id TEXT, machine_id TEXT, repository_key TEXT, authorized_by_person_id TEXT,
  authorized_at INTEGER, revoked_at INTEGER);
CREATE UNIQUE INDEX one_live ON machine_repository_authorizations(machine_id, repository_key) WHERE revoked_at IS NULL;
CREATE TABLE delegated_node_runs (run_id TEXT PRIMARY KEY, origin_task_id TEXT, project_id TEXT, capability_id TEXT, authorization_id TEXT,
  subject_person_id TEXT, subject_device_id TEXT, machine_id TEXT, repository_key TEXT, model TEXT, effort TEXT, max_duration_minutes INTEGER,
  max_attempts INTEGER, fanout INTEGER, expires_at INTEGER, deadline_at INTEGER, created_at INTEGER, revoked_at INTEGER,
  cancel_requested_at INTEGER, cancel_confirmed_at INTEGER, cancel_error TEXT);
INSERT INTO installation_owners VALUES ('owner', 1);
";

struct Fake {
    db: Db,
    env: Env,
    root: PathBuf,
    board: AtomicBool,
    delete_status: AtomicU16,
    frames: Mutex<Vec<Value>>,
}

impl Host for Fake {
    fn db(&self) -> &Db {
        &self.db
    }
    fn env(&self) -> &Env {
        &self.env
    }
    fn root(&self) -> &Path {
        &self.root
    }
    fn broadcast(&self, frame: Value) {
        self.frames.lock().unwrap().push(frame);
    }
    fn guard_nodes_call(&self, _: Headers, _: Option<&str>) -> Result<Option<(u16, Vec<(&'static str, &'static str)>, String)>, NotWired> {
        Err(NotWired("primary"))
    }
    fn board_ready(&self) -> Result<(), NotWired> {
        self.board.load(Ordering::SeqCst).then_some(()).ok_or(NotWired("board"))
    }
    fn create_card(&self, db: &Connection, card: &NewCard) -> Result<Value, CardError> {
        self.board_ready()?;
        let id = format!("run-{}", db.query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get::<_, i64>(0)).unwrap());
        db.execute(
            "INSERT INTO tasks (id, project_id, text, status, claude_task_id, base_branch) VALUES (?, ?, ?, 'todo', ?, ?)",
            rusqlite::params![id, card.project_id, card.text, card.idempotency_key, card.base_branch],
        )
        .unwrap();
        Ok(json!({ "id": id }))
    }
    fn add_service_comment(&self, db: &Connection, task: &str, _: &str, content: &str) -> Result<(), CardError> {
        db.execute(
            "INSERT INTO task_comments VALUES (?1 || '-c', ?1, 'system', ?2, 'service', NULL, '2026-01-01')",
            [task, content],
        )
        .unwrap();
        Ok(())
    }
    fn run_doing(&self, task: &str) -> Result<Option<Value>, NotWired> {
        Ok(Some(json!({ "tool": "Bash", "lines": [format!("at work on {task}")], "since": "2026-01-01T00:00:00.000Z" })))
    }
    fn delete_card(&self, _: &str, task: &str) -> Result<Option<BoardReply>, NotWired> {
        let status = self.delete_status.load(Ordering::SeqCst);
        if status == 200 {
            let db = self.db.clone();
            let task = task.to_string();
            tokio::runtime::Handle::current()
                .block_on(db.write(move |db| db.execute("UPDATE tasks SET archived = 1 WHERE id = ?", [&task])))
                .unwrap();
        }
        Ok(Some(BoardReply { status, body: json!({ "code": "blocks_live_dependent" }) }))
    }
    fn answer_card(&self, _: &str, _: &str, answers: &Value) -> Result<Option<BoardReply>, NotWired> {
        let closed = answers[0]["id"] == "gone";
        Ok(Some(BoardReply { status: if closed { 409 } else { 200 }, body: json!({ "error": "closed", "code": "question_closed" }) }))
    }
    fn on_enter_todo(&self, _: &str, _: &str) -> Result<(), NotWired> {
        Ok(())
    }
    fn task_models(&self) -> Result<Vec<String>, NotWired> {
        Ok(vec!["m".into()])
    }
    fn is_stale_model(&self, _: &str) -> Result<bool, NotWired> {
        Ok(false)
    }
    fn local_machine_id(&self) -> Result<String, NotWired> {
        Ok("here".into())
    }
    fn secrets_present(&self, _: &[String]) -> Result<Vec<String>, NotWired> {
        Err(NotWired("secrets"))
    }
    fn notify(&self, _: Value) -> Result<(), NotWired> {
        Ok(())
    }
    fn sweep_run_leftovers(&self, _: &str) -> Result<(), NotWired> {
        Ok(())
    }
    fn worktree_summary(&self) -> Result<Value, NotWired> {
        Err(NotWired("worktrees"))
    }
    fn worktree_entries(&self) -> Result<Value, NotWired> {
        Err(NotWired("worktrees"))
    }
    fn worktree_plan(&self) -> Result<Option<Value>, NotWired> {
        Err(NotWired("worktrees"))
    }
    fn worktree_gc(&self) -> Result<Result<Value, String>, NotWired> {
        Err(NotWired("worktrees"))
    }
    fn forget_worktree_summary(&self) {}
    fn settings(&self) -> Result<Map<String, Value>, NotWired> {
        Ok(Map::new())
    }
    fn validate_settings(&self, body: Map<String, Value>) -> Result<(Map<String, Value>, Vec<SettingError>), NotWired> {
        Ok((body, Vec::new()))
    }
    fn apply_settings(&self, _: Map<String, Value>) -> Result<(), NotWired> {
        Err(NotWired("apply"))
    }
    fn is_verified_person(&self, _: &crate::Call) -> Result<bool, NotWired> {
        Ok(false)
    }
    fn person_only_body(&self, what: &str) -> Result<Value, NotWired> {
        Ok(json!({ "error": what }))
    }
}

const ORIGIN: &str = "https://example.invalid/tests/nodes.git";

fn setup(name: &str) -> (Arc<Fake>, Arc<Nodes>) {
    let root = std::env::temp_dir().join(format!("nodes-serve-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let repo = repo.to_str().unwrap().to_string();
    for args in [&["init", "-q", "--initial-branch=main"][..], &["remote", "add", "origin", ORIGIN]] {
        assert_eq!(crate::repo::git(&repo, args).0, 0, "{args:?}");
    }
    let file = root.join("t.db");
    let db = Connection::open(&file).unwrap();
    db.execute_batch(&format!("PRAGMA journal_mode = WAL; {SCHEMA}")).unwrap();
    db.execute("INSERT INTO projects (id, path) VALUES ('p', ?)", [&repo]).unwrap();
    let fake = Arc::new(Fake {
        db: Db::new(Some(file), [SOLE_WRITER.to_string()]),
        env: Env { state_dir: root.clone(), secrets_dir: root.join("secrets"), hostname: "here".into(), declared_tools: None, search_path: None },
        root,
        board: AtomicBool::new(true),
        delete_status: AtomicU16::new(200),
        frames: Mutex::default(),
    });
    let nodes = Nodes::new(fake.clone());
    (fake, nodes)
}

fn owner() -> Option<Identity> {
    Some(Identity { owner: true, ..Default::default() })
}

async fn send(nodes: &Arc<Nodes>, method: &str, target: &str, body: Value, identity: Option<Identity>, headers: &[(&str, &str)]) -> (u16, Value, Answer) {
    let (pathname, query) = target.split_once('?').map_or((target, None), |(p, q)| (p, Some(q.to_string())));
    let call = Call {
        method: method.into(),
        pathname: pathname.into(),
        query,
        headers: headers.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(),
        body: if body.is_null() { Vec::new() } else { body.to_string().into_bytes() },
        identity,
        peer: Some("127.0.0.1".parse().unwrap()),
        via_tunnel: false,
    };
    let nodes = nodes.clone();
    let answer = tokio::task::spawn_blocking(move || nodes.handle(&call)).await.unwrap();
    let body = match &answer.body {
        Body::Json(value) => value.clone(),
        _ => Value::Null,
    };
    (answer.status, body, answer)
}

fn count(fake: &Fake, sql: &str) -> i64 {
    fake.db.read_blocking(|db| db.query_row(sql, [], |r| r.get(0))).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_run_is_born_once_and_reborn_when_its_copy_is_finished() {
    let (fake, nodes) = setup("run");
    let run = json!({ "originTaskId": "card", "text": "Do it", "originUrl": ORIGIN });
    let (status, first, _) = send(&nodes, "POST", "/api/nodes/runs", run.clone(), owner(), &[]).await;
    assert_eq!(status, 201, "{first}");
    let (status, again, _) = send(&nodes, "POST", "/api/nodes/runs", run.clone(), owner(), &[]).await;
    assert_eq!((status, &again["runId"]), (200, &first["runId"]));
    // MACHINE-87: only a run at work says what it is doing.
    let report = format!("/api/nodes/runs/{}", first["runId"].as_str().unwrap());
    let (_, idle, _) = send(&nodes, "GET", &report, Value::Null, owner(), &[]).await;
    assert!(idle.get("doing").is_none(), "{idle}");
    fake.db.write(|db| db.execute("UPDATE tasks SET status = 'in_progress'", [])).await.unwrap();
    let (_, busy, _) = send(&nodes, "GET", &report, Value::Null, owner(), &[]).await;
    assert_eq!(busy["doing"]["tool"], "Bash", "{busy}");
    fake.db.write(|db| db.execute("UPDATE tasks SET status = 'review'", [])).await.unwrap();

    // A board that cannot create is found before the old copy is touched.
    fake.board.store(false, Ordering::SeqCst);
    let (status, body, _) = send(&nodes, "POST", "/api/nodes/runs", run.clone(), owner(), &[]).await;
    assert_eq!((status, body["code"].as_str()), (501, Some("not_wired")));
    assert_eq!(count(&fake, "SELECT COUNT(*) FROM tasks WHERE archived = 0 AND claude_task_id IS NOT NULL"), 1);

    fake.board.store(true, Ordering::SeqCst);
    let (status, fresh, _) = send(&nodes, "POST", "/api/nodes/runs", run, owner(), &[]).await;
    assert_eq!(status, 201, "{fresh}");
    assert_ne!(fresh["runId"], first["runId"]);
    assert_eq!(count(&fake, "SELECT COUNT(*) FROM tasks WHERE archived = 1"), 1);
    assert_eq!(fake.frames.lock().unwrap().iter().filter(|f| f["type"] == "task:created").count(), 2);
}

/// A hub's declared branch reaches this checkout: the run starts from it, and
/// git's config holds it until the hub stops declaring it.
///
/// @covers LAND-23
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_run_brings_the_hubs_work_branch_to_the_nodes_checkout() {
    use std::os::unix::fs::PermissionsExt;

    let (fake, nodes) = setup("work-branch");
    let repo = fake.root.join("repo");
    let at = repo.to_str().unwrap().to_string();
    let git = |dir: &str, args: &[&str]| assert_eq!(crate::repo::git(dir, args).0, 0, "{args:?}");
    let bare = fake.root.join("origin.git").to_string_lossy().into_owned();
    git(&at, &["init", "-q", "--bare", &bare]);
    git(&at, &["-c", "user.name=Sam", "-c", "user.email=sam@example.invalid", "commit", "-q", "--allow-empty", "-m", "first"]);
    git(&at, &["push", "-q", &bare, "HEAD:trunk"]);
    // The origin keeps its ssh name; a stand-in for ssh serves the bare repository.
    let ssh = fake.root.join("ssh.sh");
    std::fs::write(&ssh, format!("#!/bin/sh\nexec git upload-pack '{bare}'\n")).unwrap();
    std::fs::set_permissions(&ssh, std::fs::Permissions::from_mode(0o700)).unwrap();
    let origin = "ssh://example.invalid/tests/nodes.git";
    git(&at, &["remote", "set-url", "origin", origin]);
    git(&at, &["config", "core.sshCommand", ssh.to_str().unwrap()]);

    let declared = || crate::repo::git(&at, &["config", "--get", "topics.mainBranch"]).1.trim().to_string();
    let mut run = json!({ "originTaskId": "card", "text": "Do it", "originUrl": origin, "workBranch": "trunk" });
    let (status, body, _) = send(&nodes, "POST", "/api/nodes/runs", run.clone(), owner(), &[]).await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(declared(), "trunk");
    let base: String = fake.db.read_blocking(|db| db.query_row("SELECT base_branch FROM tasks WHERE archived = 0", [], |r| r.get(0))).unwrap();
    assert_eq!(base, "trunk");

    fake.db.write(|db| db.execute("UPDATE tasks SET status = 'review'", [])).await.unwrap();
    run.as_object_mut().unwrap().remove("workBranch");
    let (status, body, _) = send(&nodes, "POST", "/api/nodes/runs", run.clone(), owner(), &[]).await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(declared(), "");

    // One set here by hand stays, whether the hub declares another or none.
    git(&at, &["config", "topics.mainBranch", "by-hand"]);
    for hub in [Some("trunk"), None] {
        fake.db.write(|db| db.execute("UPDATE tasks SET status = 'review'", [])).await.unwrap();
        let fields = run.as_object_mut().unwrap();
        fields.remove("workBranch");
        if let Some(branch) = hub {
            fields.insert("workBranch".into(), json!(branch));
        }
        let (status, body, _) = send(&nodes, "POST", "/api/nodes/runs", run.clone(), owner(), &[]).await;
        assert_eq!(status, 201, "{body}");
        assert_eq!(declared(), "by-hand");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_node_names_the_runs_it_still_holds_open() {
    let (fake, nodes) = setup("open-runs");
    for card in ["held", "finished", "archived"] {
        let run = json!({ "originTaskId": card, "text": "Do it", "originUrl": ORIGIN });
        let (status, born, _) = send(&nodes, "POST", "/api/nodes/runs", run, owner(), &[]).await;
        assert_eq!(status, 201, "{born}");
    }
    let states = "UPDATE tasks SET status = 'review' WHERE claude_task_id = 'node-run:held';
         UPDATE tasks SET status = 'done' WHERE claude_task_id = 'node-run:finished';
         UPDATE tasks SET archived = 1 WHERE claude_task_id = 'node-run:archived';
         INSERT INTO tasks (id, project_id, text, status, claude_task_id) VALUES
             ('guest-run', 'p', 't', 'todo', 'node-run:delegated:cap:card'), ('own-card', 'p', 't', 'todo', NULL)";
    fake.db.write(move |db| db.execute_batch(states)).await.unwrap();

    let (status, body, _) = send(&nodes, "GET", "/api/nodes/runs", Value::Null, owner(), &[]).await;
    let held = body["runs"].as_array().unwrap();
    assert_eq!((status, held.len(), held[0]["originTaskId"].as_str()), (200, 1, Some("held")), "{body}");
    // The id is the one the run is closed with.
    let (status, _, _) = send(&nodes, "GET", &format!("/api/nodes/runs/{}", held[0]["runId"].as_str().unwrap()), Value::Null, owner(), &[]).await;
    assert_eq!(status, 200);

    let guest = Some(Identity { owner: false, device_id: Some("visitor".into()), ..Default::default() });
    let (status, _, _) = send(&nodes, "GET", "/api/nodes/runs", Value::Null, guest, &[]).await;
    assert_eq!(status, 403);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_guest_and_a_foreign_node_start_nothing() {
    let (fake, nodes) = setup("guest");
    let run = json!({ "originTaskId": "card", "text": "Do it", "originUrl": ORIGIN });
    let guest = Some(Identity { owner: false, device_id: Some("visitor".into()), ..Default::default() });
    for path in ["/api/nodes/runs", "/api/nodes/delegated-runs"] {
        let (status, _, _) = send(&nodes, "POST", path, run.clone(), guest.clone(), &[]).await;
        assert_eq!(status, 403, "{path}");
    }
    fake.db
        .write(|db| db.execute_batch("INSERT INTO node_devices VALUES ('other', 'm', 'paired'); INSERT INTO primary_state VALUES (1, 'primary')"))
        .await
        .unwrap();
    let other = Some(Identity { owner: true, device_id: Some("other".into()), ..Default::default() });
    let (status, body, _) = send(&nodes, "POST", "/api/nodes/runs", run, other.clone(), &[]).await;
    assert_eq!((status, body["code"].as_str()), (403, Some("node_run_scope")));
    let (status, body, _) = send(&nodes, "GET", "/api/nodes/worktrees", Value::Null, other, &[]).await;
    assert_eq!((status, body["code"].as_str()), (403, Some("node_scope")));
    assert_eq!(count(&fake, "SELECT COUNT(*) FROM tasks"), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_delegated_run_lives_and_dies_with_its_authorization() {
    let (fake, nodes) = setup("delegated");
    let ask = json!({ "purpose": "authorization", "repositoryKey": "example.invalid/tests/nodes", "originMachineId": "o", "capabilityId": "cap",
        "originDeviceId": "d", "originPersonId": null, "model": "m", "effort": "high", "maxDurationMinutes": 30 });
    let (status, opened, _) = send(&nodes, "POST", "/api/nodes/delegated-requests", ask, None, &[]).await;
    assert_eq!(status, 201, "{opened}");
    let base = format!("/api/nodes/delegated-requests/{}", opened["requestId"].as_str().unwrap());
    let claim = opened["claim"].as_str().unwrap();
    let (status, _, _) = send(&nodes, "POST", &format!("{base}/approve"), json!({ "projectId": "p" }), owner(), &[]).await;
    assert_eq!(status, 200);
    let (status, claimed, answer) = send(&nodes, "GET", &format!("{base}/claim?claim={claim}"), Value::Null, None, &[]).await;
    assert_eq!((status, &claimed["state"]), (200, &json!("approved")));
    let cookie = answer.headers.iter().find(|(k, _)| *k == "set-cookie").unwrap().1.clone();
    let authorization = fake
        .db
        .read_blocking(|db| Ok(crate::delegated_authorization(db, Some(&cookie), Some("cap"))))
        .unwrap()
        .expect("the cookie is the credential");
    let delegated = Some(Identity { owner: false, device_id: None, delegated_authorization_id: Some(authorization) });
    let capability = [("x-topics-delegated-capability", "cap")];

    let run = json!({ "originTaskId": "card", "text": "Do it", "originUrl": ORIGIN });
    let mut policy = run.clone();
    policy["model"] = json!("other");
    let (status, _, _) = send(&nodes, "POST", "/api/nodes/delegated-runs", policy, delegated.clone(), &capability).await;
    assert_eq!(status, 400);
    let (status, born, _) = send(&nodes, "POST", "/api/nodes/delegated-runs", run, delegated.clone(), &capability).await;
    assert_eq!(status, 201, "{born}");
    let report = format!("/api/nodes/delegated-runs/{}", born["runId"].as_str().unwrap());
    let (status, seen, _) = send(&nodes, "GET", &report, Value::Null, delegated.clone(), &capability).await;
    assert_eq!((status, &seen["status"]), (200, &json!("todo")));
    // MACHINE-87: the delegated report never says what the run is doing.
    fake.db.write(|db| db.execute("UPDATE tasks SET status = 'in_progress'", [])).await.unwrap();
    let (_, working, _) = send(&nodes, "GET", &report, Value::Null, delegated.clone(), &capability).await;
    assert_eq!(working["status"], "in_progress");
    assert!(working.get("doing").is_none(), "{working}");
    let (status, _, _) = send(&nodes, "GET", "/api/nodes/worktrees", Value::Null, delegated.clone(), &capability).await;
    assert_eq!(status, 403);

    // A cancel the board refuses for good is not reported as done.
    fake.delete_status.store(409, Ordering::SeqCst);
    let (status, body, _) = send(&nodes, "DELETE", &format!("{base}/owner-revoke"), Value::Null, owner(), &[]).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(count(&fake, "SELECT COUNT(*) FROM delegated_node_requests WHERE state = 'revoked'"), 0);
    assert_eq!(count(&fake, "SELECT COUNT(*) FROM delegated_node_requests WHERE last_error = 'blocked:blocks_live_dependent'"), 1);
    let (status, _, _) = send(&nodes, "GET", &report, Value::Null, delegated, &capability).await;
    assert_eq!(status, 404);
}

#[tokio::test(flavor = "multi_thread")]
async fn letting_the_cleanup_remove_needs_the_person() {
    let (_fake, nodes) = setup("gc-mode");
    // The fake host signs nobody: a preview passes, the write is refused before it is applied.
    let ask = json!({ "gcMode": "remove" });
    let (status, body, _) = send(&nodes, "PUT", "/api/nodes/worktree-policy", ask, owner(), &[]).await;
    assert_eq!((status, body["error"].as_str()), (403, Some("letting the cleanup remove worktrees")), "{body}");
    // Clearing a `list` falls back to the default, which removes: the preview
    // says so, and the write needs the same signature.
    let (status, body, _) = send(&nodes, "PUT", "/api/nodes/worktree-policy", json!({ "gcMode": "saved", "dryRun": true }), owner(), &[]).await;
    assert_eq!(status, 200, "{body}");
    assert!(body["gcModeLoosens"].is_boolean(), "{body}");
    // Back to `list` is free: it reaches the write.
    let (status, _, _) = send(&nodes, "PUT", "/api/nodes/worktree-policy", json!({ "gcMode": "list" }), owner(), &[]).await;
    assert_eq!(status, 501);
}
