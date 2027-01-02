//! A card that waits for a pull request, over the server as it is built: the routes that
//! write the wait, the rounds of the engine that read it, and a GitHub that answers by hand.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use topics_server_dispatcher::api::{Dispatch, Wait};
use topics_server_dispatcher::engine::Handle;
use topics_server_review::api::ci::{GhPrReader, PrReader, PrSnapshot, Spawn, Spawned};
use topics_server_review::ports::ci::Got;
use topics_server_tasks_api::{Request, TasksApi};

use super::host::{read_card_pr, CardPrReads};
use super::owners_tests::{app, one};
use crate::wire::dispatcher::boot_without_beat;
use crate::App;

/// What GitHub says about each number; a number nobody set does not exist.
#[derive(Default)]
struct GitHub(Mutex<std::collections::HashMap<i64, PrSnapshot>>);

#[async_trait]
impl PrReader for GitHub {
    async fn read(&self, _repo: &str, number: i64) -> Got<Option<PrSnapshot>> {
        Ok(self.0.lock().unwrap().get(&number).cloned())
    }
}

/// A GitHub that cannot be reached, counting how often it is asked.
#[derive(Default)]
struct Offline(AtomicUsize);

#[async_trait]
impl PrReader for Offline {
    async fn read(&self, _repo: &str, _number: i64) -> Got<Option<PrSnapshot>> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Err("offline".into())
    }
}

/// `gh` that always prints the same answer.
struct Gh(String);

#[async_trait]
impl Spawn for Gh {
    async fn run(&self, _argv: &[String], _cwd: &str, _cap_ms: u64) -> Spawned {
        Spawned { code: 0, out: self.0.clone(), err: String::new() }
    }
}

struct World {
    app: Arc<App>,
    engine: Arc<Handle>,
    github: Arc<GitHub>,
    board: String,
    repo: String,
}

fn git(dir: &std::path::Path, args: &[&str]) {
    let who = ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
    let done = std::process::Command::new("git").args(who).args(args).current_dir(dir).output().unwrap();
    assert!(done.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&done.stderr));
}

async fn world(name: &str) -> World {
    let app = app(name);
    let engine = boot_without_beat(&app);

    let repo = app.ctx.data_dir.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-qb", "main"]);
    git(&repo, &["commit", "-qm", "first", "--allow-empty"]);
    git(&repo, &["remote", "add", "origin", "git@github.com:someone/something.git"]);
    // No test reaches the network: a fetch of that origin fails at once.
    git(&repo, &["config", "core.sshCommand", "false"]);
    let path = repo.to_string_lossy().into_owned();
    let board = topics_server_tasks::pure::board_base::project_id_for_path(&path);
    let checkout = path.clone();
    app.ctx
        .db
        .write(move |db| {
            db.execute("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p', 'repo', 'repo', ?, 'x', 'x')", [path])?;
            db.execute_batch("INSERT OR IGNORE INTO app_settings (id) VALUES (1); UPDATE app_settings SET auto_dispatch = 1, worktree_disk_floor_gb = 1")
        })
        .await
        .unwrap();
    let github = Arc::new(GitHub::default());
    World { app, engine, github, board, repo: checkout }
}

impl World {
    async fn send(&self, method: &str, path: String, body: Value) -> Value {
        let api = self.app.services.get::<TasksApi>();
        let request = Request { method: method.into(), path, headers: vec![("x-topics-action-origin".into(), "interface".into())], body: body.to_string().into_bytes(), ..Default::default() };
        let outcome = tokio::task::spawn_blocking(move || api.handle(&request)).await.unwrap().expect("a route");
        assert!(outcome.reply.status < 300, "{}: {}", outcome.reply.status, String::from_utf8_lossy(&outcome.reply.body));
        serde_json::from_slice(&outcome.reply.body).unwrap()
    }

    async fn card_waiting(&self, pr: i64) -> String {
        let made = self.send("POST", format!("/api/boards/{}/tasks", self.board), json!({ "text": "Build on top of it", "status": "todo", "blockedByPr": pr })).await;
        made["id"].as_str().unwrap().to_string()
    }

    /// GitHub now says `state`; the answers of the last minute are forgotten.
    fn says(&self, pr: i64, state: &str, successor: Option<i64>) {
        self.github.0.lock().unwrap().insert(pr, PrSnapshot { state: state.into(), successor, ..Default::default() });
        self.reads_through(self.github.clone());
    }

    fn reads_through(&self, reader: Arc<dyn PrReader>) {
        self.app.services.swap(Arc::new(CardPrReads::new(reader)));
    }

    /// Status, chip, the pull request waited for, and how many times the card was taken.
    fn card(&self, id: &str) -> (String, Option<String>, Option<i64>, i64) {
        let sql = "SELECT status, dispatch_state, blocked_by_pr, COALESCE(dispatch_attempts, 0) FROM tasks WHERE id = ?";
        self.app.ctx.db.read_blocking(|db| db.query_row(sql, [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))).unwrap()
    }

    async fn rounds(&self) {
        for _ in 0..5 {
            self.engine.reconcile(false).await;
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    async fn until_taken(&self, id: &str) {
        for _ in 0..200 {
            // The claim itself: what the turn does next depends on the models of the machine.
            if self.thread().contains("todo→in_progress") {
                return;
            }
            self.engine.reconcile(false).await;
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("never taken: {:?} {}", self.card(id), self.thread());
    }

    fn thread(&self) -> String {
        one(&self.app, "SELECT COALESCE(group_concat(content, ' / '), '') FROM task_comments")
    }

    fn assert_held(&self, id: &str, pr: i64) {
        let (status, chip, waits, taken) = self.card(id);
        assert_eq!((status.as_str(), chip.as_deref(), waits, taken), ("todo", Some("waiting"), Some(pr), 0));
        // A named wait: the check of still cards leaves it alone.
        let thread = self.thread();
        assert!(!thread.contains("ferma senza un motivo"), "{thread}"); // allow-italian: card thread text
    }
}

/// @covers KANBAN-PR-WAIT-01
#[tokio::test(flavor = "multi_thread")]
async fn an_open_pull_request_holds_the_card_and_its_merge_starts_it() {
    let world = world("pr-open").await;
    world.says(7, "OPEN", None);
    let id = world.card_waiting(7).await;
    world.rounds().await;
    world.assert_held(&id, 7);
    let reason: String = one(&world.app, "SELECT dispatch_error FROM tasks");
    assert!(reason.contains("#7"), "{reason}");

    world.says(7, "MERGED", None);
    world.until_taken(&id).await;
    assert_eq!(world.card(&id).2, None);
}

/// @covers KANBAN-PR-WAIT-01
#[tokio::test(flavor = "multi_thread")]
async fn a_pull_request_closed_unmerged_asks_and_the_answer_starts_the_card() {
    let world = world("pr-closed").await;
    world.says(7, "OPEN", None);
    let id = world.card_waiting(7).await;
    world.says(7, "CLOSED", None);
    world.rounds().await;
    let (status, chip, waits, taken) = world.card(&id);
    assert_eq!((status.as_str(), chip.as_deref(), waits, taken), ("review", Some("needs_input"), None, 0));

    world.send("POST", format!("/api/boards/{}/tasks/{id}/comments", world.board), json!({ "content": "Parti lo stesso" })).await;
    world.until_taken(&id).await;
}

/// @covers KANBAN-PR-WAIT-01
#[tokio::test(flavor = "multi_thread")]
async fn a_collected_pull_request_is_followed_and_the_wait_can_be_taken_away() {
    let world = world("pr-successor").await;
    world.says(7, "OPEN", None);
    world.says(9, "OPEN", None);
    let id = world.card_waiting(7).await;
    world.says(7, "CLOSED", Some(9));
    world.rounds().await;
    world.assert_held(&id, 9);

    world.send("PATCH", format!("/api/boards/{}/tasks/{id}", world.board), json!({ "blockedByPr": null })).await;
    world.until_taken(&id).await;
}

/// @covers KANBAN-PR-WAIT-01
#[tokio::test(flavor = "multi_thread")]
async fn a_failed_read_keeps_the_wait_and_an_unknown_number_asks() {
    let world = world("pr-offline").await;
    let offline = Arc::new(Offline::default());
    world.reads_through(offline.clone());
    let id = world.card_waiting(7).await;
    world.rounds().await;
    world.assert_held(&id, 7);
    assert!(offline.0.load(Ordering::SeqCst) > 0);

    // This GitHub answers, and has no such number.
    world.reads_through(world.github.clone());
    world.rounds().await;
    let (status, chip, waits, taken) = world.card(&id);
    assert_eq!((status.as_str(), chip.as_deref(), waits, taken), ("review", Some("needs_input"), None, 0));
}

/// @covers KANBAN-PR-WAIT-01
#[tokio::test(flavor = "multi_thread")]
async fn a_wait_declared_during_a_turn_takes_its_window_with_it() {
    let world = world("pr-mid-turn").await;
    world.says(7, "OPEN", None);
    let board = world.board.clone();
    world
        .app
        .ctx
        .db
        .write(move |db| db.execute("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('running', ?, 'a', 'in_progress', '2026-01-01', '2026-01-01')", [board]))
        .await
        .unwrap();
    world.send("PATCH", format!("/api/boards/{}/tasks/running", world.board), json!({ "blockedByPr": 7 })).await;
    let engine = world.engine.clone();
    let wait = Wait { reason: "waiting for the pull request".into(), minutes: Some(60.0), ..Default::default() };
    tokio::task::spawn_blocking(move || engine.defer_wait("running", wait)).await.unwrap().unwrap();
    world.rounds().await;
    world.assert_held("running", 7);

    // The hour of the window is not waited out.
    world.says(7, "MERGED", None);
    world.until_taken("running").await;
}

/// @covers KANBAN-PR-WAIT-01
#[tokio::test(flavor = "multi_thread")]
async fn a_card_sent_back_from_review_is_not_resumed_before_the_merge() {
    let ways = [
        ("pr-rejected", "review", json!({ "decision": "reject", "comment": "wait for the pull request" })),
        ("pr-commented", "comments", json!({ "content": "wait for the pull request" })),
    ];
    for (name, route, body) in ways {
        let world = world(name).await;
        world.says(7, "OPEN", None);
        let board = world.board.clone();
        world
            .app
            .ctx
            .db
            .write(move |db| {
                db.execute_batch("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('old', 'chat', 'chat', 'topic:old', 'x', 'x')")?;
                db.execute("INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, blocked_by_pr, created_at, updated_at) VALUES ('early', ?, 'a', 'review', 'old', 7, '2026-01-01', '2026-01-01')", [board])
            })
            .await
            .unwrap();
        world.send("POST", format!("/api/boards/{}/tasks/early/{route}", world.board), body).await;
        world.rounds().await;
        world.assert_held("early", 7);

        world.says(7, "MERGED", None);
        world.until_taken("early").await;
    }
}

/// @covers KANBAN-PR-WAIT-01
#[tokio::test]
async fn only_a_maintainer_says_which_pull_request_collected_a_closed_one() {
    let cases = [
        ("Dentro #9", "OWNER", Some(9)), // allow-italian: the word the maintainers write
        ("Superseded by #9.", "MEMBER", Some(9)),
        ("Dentro #9", "NONE", None), // allow-italian: the word the maintainers write
        ("Related to #9", "OWNER", None),
    ];
    for (body, author, collected) in cases {
        let answer = json!({ "data": { "repository": { "pullRequest": { "state": "CLOSED", "comments": { "nodes": [{ "body": body, "authorAssociation": author }] } } } } });
        let reader = GhPrReader { spawn: Arc::new(Gh(answer.to_string())), cwd: ".".into() };
        let read = reader.read("owner/name", 7).await.unwrap().unwrap();
        assert_eq!(read.successor, collected, "{body} by {author}");
    }
}

/// @covers KANBAN-PR-WAIT-01
#[tokio::test(flavor = "multi_thread")]
async fn github_is_asked_once_a_minute_for_each_pull_request() {
    let world = world("pr-cache").await;
    let offline = Arc::new(Offline::default());
    world.reads_through(offline.clone());
    for pr in [7, 7, 8] {
        // The failure is kept as well as an answer.
        assert!(read_card_pr(world.app.clone(), world.repo.clone(), pr).await.is_err());
    }
    assert_eq!(offline.0.load(Ordering::SeqCst), 2);
}
