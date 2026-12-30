//! A card that waits for a pull request, over the server as it is built: the routes that
//! write the wait, the rounds of the engine that read it, and a GitHub that answers by hand.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use topics_server_dispatcher::api::Dispatch;
use topics_server_dispatcher::engine::Handle;
use topics_server_review::api::ci::{PrReader, PrSnapshot};
use topics_server_review::ports::ci::Got;
use topics_server_tasks_api::{Request, TasksApi};

use super::host::CardPrReads;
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

struct World {
    app: Arc<App>,
    engine: Arc<Handle>,
    github: Arc<GitHub>,
    board: String,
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
    app.ctx
        .db
        .write(move |db| {
            db.execute("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p', 'repo', 'repo', ?, 'x', 'x')", [path])?;
            db.execute_batch("INSERT OR IGNORE INTO app_settings (id) VALUES (1); UPDATE app_settings SET auto_dispatch = 1, worktree_disk_floor_gb = 1")
        })
        .await
        .unwrap();
    let github = Arc::new(GitHub::default());
    World { app, engine, github, board }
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
        self.app.services.swap(Arc::new(CardPrReads::new(self.github.clone())));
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
