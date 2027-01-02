//! The store and the readers against the real schema, called as the engine calls
//! them: from inside a current-thread runtime.

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_core::Ctx;
use topics_server_dispatcher::ports::{HostPorts, TaskStore};
use topics_server_providers::registry::small::{TurnUsage, NATIVE_USAGE};

use super::super::DispatcherHost;
use crate::App;

struct Folder(std::path::PathBuf);

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn folder() -> Folder {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let path = std::env::temp_dir().join(format!("wire-dispatcher-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
    std::fs::create_dir_all(&path).unwrap();
    Folder(std::fs::canonicalize(path).unwrap())
}

fn app(folder: &Folder) -> Arc<App> {
    let data = folder.0.join("data");
    let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
    drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
    let file = topics_server_db::database_file_path(&data, false);
    let bun = topics_server_core::Bun::new(1, "test");
    let ctx = Ctx {
        db: topics_server_core::Db::new(Some(file), [topics_server_core::SOLE_WRITER.to_string()]),
        home: folder.0.join("home"),
        data_dir: data,
        caller: topics_server_core::Caller::unknown(),
        events: topics_server_core::Events::new(bun.clone()),
        bun,
    };
    App::build(ctx, folder.0.clone(), 1)
}

fn sql(app: &Arc<App>, statements: &str) {
    let db = Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
    db.execute_batch(&format!("PRAGMA foreign_keys = OFF; {statements}")).unwrap();
}

fn card(host: &DispatcherHost, id: &str) -> Value {
    host.get(id, None).unwrap().expect("the card")["task"].clone()
}

#[test]
fn the_store_and_the_readers_answer_on_the_engine_thread() {
    let folder = folder();
    // `App::build` wants a runtime for the areas that keep its handle.
    let server = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let app = {
        let _entered = server.enter();
        app(&folder)
    };
    sql(
        &app,
        "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES
           ('c1', 'b', 'first', 'todo', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
           ('c2', 'b', 'second', 'review', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
    );
    let host = DispatcherHost { app: app.clone() };
    let topic = json!({ "id": "t1", "name": "card chat", "slug": "card-chat", "sessionKey": "topic:t1", "archived": false,
        "parentId": null, "links": [], "color": "#5865f2", "icon": "MessageSquare", "systemPrompt": "", "contextFiles": [], "pinnedMessages": [], "sortOrder": 0,
        "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z" });
    server.block_on(app.ctx.db.write(move |db| topics_server_chat_around::utils::topics::save_single_topic(db, &topic))).unwrap();
    let engine = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    engine.block_on(async {
        assert_eq!(host.list(json!({ "scope": "all", "status": "todo", "rootsOnly": true })).unwrap().len(), 1);
        let claimed = host.claim(json!({ "taskId": "c1", "cap": 3, "maxAttempts": 2, "scope": "project" })).unwrap();
        assert_eq!(claimed.expect("claimed")["status"], "in_progress");
        host.set_dispatch_state(json!({ "taskId": "c1", "state": "working" })).unwrap();
        assert_eq!(card(&host, "c1")["dispatchState"], "working");
        host.add_comment(json!({ "taskId": "c1", "author": "system", "kind": "service", "content": "note" })).unwrap();
        host.bind_topic(json!({ "taskId": "c1", "topicId": "t1" })).unwrap();
        host.record_delivery(json!({ "taskId": "c1", "branch": "topics/a", "commit": "abc", "stat": { "filesChanged": 1, "insertions": 2, "deletions": 0 } })).unwrap();
        host.remember_attempt_branch("c1", "topics/old").unwrap();

        let delivered = host.deliver_to_review_by_system(json!({ "taskId": "c1", "reason": "turn over", "cause": "max_turns" })).unwrap();
        assert_eq!(delivered["status"], "review", "{delivered}");

        let closed = host.settle_landed(json!({ "taskId": "c2", "by": "system", "reason": "on main" })).unwrap();
        assert_eq!(closed.expect("the card")["status"], "done");

        assert_eq!(host.live_agents(None).unwrap(), 0);
        assert!(host.agent_spend().unwrap().is_object());
        assert!(!host.is_archived("c1"));
        assert!(host.sweep_waited_out(&|_| true, &|_| false).unwrap().is_empty());
        assert!(host.sweep_parked_children(None, &|_| true).unwrap().is_empty());

        assert_eq!(host.topic_exists("t1"), Some(true));
        assert!(host.topic_model_selection("t1").is_some());
        host.set_topic_routing("t1", true);
        assert_eq!(host.topic_model_selection("t1").expect("binding")["topicsRouting"], true);

        // The readers whose SQL is written here.
        assert_eq!(host.topic_exists("nope"), Some(false));
        assert!(host.topic_model_selection("nope").is_none());
        host.set_topic_routing("nope", true);
        assert_eq!(host.last_session_row_at("topic:nope"), None);
        assert!(!host.has_open_question("topic:nope"));
        assert!(host.get_last_agent_text("topic:nope").is_none());
        assert_eq!(host.is_delegated_task("c1").unwrap().unwrap(), false);
        assert!(host.delegated_policy_for_task("c1").is_none());
        assert!(host.resolve_project("unknown").is_none());
        assert!(host.external_sessions_at(&folder.0.to_string_lossy()).is_some());
        assert!(!host.live_client_turn());
        let floor = host.resource_block(json!({ "cardGB": 1.0, "reservedGB": 0.0, "reservedCards": 0, "spendingHere": false, "ourWorkRunning": false }));
        assert!(floor.expect("a verdict").is_object());
        assert!(host.budget_sample().is_some());
        assert!(host.capacity().is_some());

        // What is not there refuses: no project `p` is registered.
        let missing = host.create_worktree("p", Value::Null).expect("a future").await;
        assert!(missing.is_err());
        // The chat of a released card leaves the sidebar.
        assert_eq!(host.topic_exists("t1"), Some(true));
        host.archive_topic("t1").unwrap();
        assert_eq!(host.topic_exists("t1"), Some(false));
    });
}

/// Archiving parks the CLI session, which writes on its own: done inside the
/// writer, the release of a card with a live session never answered again.
#[test]
fn a_card_chat_with_a_session_waiting_on_the_user_is_released() {
    let folder = folder();
    let server = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let app = {
        let _entered = server.enter();
        app(&folder)
    };
    let topic = json!({ "id": "t1", "name": "card chat", "slug": "card-chat", "sessionKey": "topic:t1", "archived": false,
        "parentId": null, "links": [], "color": "#5865f2", "icon": "MessageSquare", "systemPrompt": "", "contextFiles": [], "pinnedMessages": [], "sortOrder": 0,
        "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z" });
    server.block_on(app.ctx.db.write(move |db| topics_server_chat_around::utils::topics::save_single_topic(db, &topic))).unwrap();
    sql(
        &app,
        "INSERT INTO claude_code_sessions (session_key, claude_session_id, created_at, updated_at, phase, phase_updated_at)
         VALUES ('topic:t1', 'cli-1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'awaiting-user', '2026-01-01T00:00:00.000Z')",
    );
    // A thread of its own: a release that hangs must fail the test, not stop the run.
    let (done, answered) = std::sync::mpsc::channel();
    let (host, runtime) = (DispatcherHost { app: app.clone() }, server.handle().clone());
    std::thread::spawn(move || {
        let _entered = runtime.enter();
        let _ = done.send(host.archive_topic("t1").map_err(|e| e.to_string()));
    });
    let answer = answered.recv_timeout(std::time::Duration::from_secs(20));
    if answer.is_err() {
        // The writer is stuck for good: dropping the runtime would wait for it.
        std::mem::forget(server);
        panic!("the release never answered");
    }
    assert_eq!(answer.unwrap(), Ok(()));
    let phase: String = app.ctx.db.read_blocking(|c| c.query_row("SELECT phase FROM claude_code_sessions WHERE claude_session_id = 'cli-1'", [], |r| r.get(0))).unwrap();
    assert_eq!(phase, "dormant");
    assert_eq!(DispatcherHost { app: app.clone() }.topic_exists("t1"), Some(false));
}

/// A projects table that cannot be read is not "no project": the answer is not
/// kept for the beat, or every board asked meanwhile would be parked.
#[test]
fn a_failed_project_read_is_not_kept_as_no_project() {
    let folder = folder();
    let server = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let _entered = server.enter();
    let app = app(&folder);
    let work = folder.0.join("work");
    std::fs::create_dir_all(&work).unwrap();
    let path = work.to_string_lossy().into_owned();
    sql(&app, &format!("INSERT INTO projects (id, slug, name, path, created_at, updated_at) VALUES ('p1', 'work', 'work', '{path}', 'x', 'x')"));
    let host = DispatcherHost { app: app.clone() };
    let board = topics_server_tasks::pure::board_base::project_id_for_path(&path);
    sql(&app, "ALTER TABLE projects RENAME TO projects_away");
    assert!(host.resolve_project(&board).is_none());
    sql(&app, "ALTER TABLE projects_away RENAME TO projects");
    assert_eq!(host.resolve_project(&board).expect("read again at once").path, path);
}

/// @covers IDLE-06
/// 30/12: every beat looked on the disk for the folder of every board ever used, to
/// bring back cards parked for a missing folder, with none parked. A third of the pass.
#[test]
fn a_sweep_asks_only_about_the_boards_it_has_a_card_on() {
    let folder = folder();
    let server = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let _entered = server.enter();
    let app = app(&folder);
    for (id, board, status) in [("c1", "one", "todo"), ("c2", "two", "backlog"), ("c3", "three", "done")] {
        sql(&app, &format!("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('{id}', '{board}', 'Card', '{status}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')"));
    }
    let host = DispatcherHost { app: app.clone() };
    let asked = std::cell::RefCell::new(Vec::new());
    let ask = |board: &str| {
        asked.borrow_mut().push(board.to_string());
        true
    };
    for _ in 0..5 {
        assert!(host.sweep_unresolved_project_parked(&ask).unwrap().is_empty());
        assert!(host.sweep_waited_out(&ask, &|_| false).unwrap().is_empty());
        assert!(host.sweep_machine_waited_out(&ask).unwrap().is_empty());
        assert!(host.sweep_parked_children(Some("dispatcher"), &ask).unwrap().is_empty());
    }
    assert!(asked.borrow().is_empty(), "asked about {:?} with no card to move", asked.borrow());

    // A card parked for its folder is seen at the next beat, and only its board is asked about.
    let reason = topics_server_tasks::pure::board_base::UNRESOLVED_PROJECT_PARK_REASON;
    sql(&app, &format!("UPDATE tasks SET dispatch_state = 'blocked', dispatch_error = '{reason}' WHERE id = 'c2'"));
    let moved = host.sweep_unresolved_project_parked(&ask).unwrap();
    assert_eq!((moved.len(), card(&host, "c2")["status"].as_str()), (1, Some("todo")));
    assert_eq!(*asked.borrow(), ["two"]);
}

/// The agent attached a picture and the turn ended: the delivery written by the
/// system shows it on the card, as one the agent wrote itself would.
#[test]
fn a_delivery_written_by_the_system_promotes_the_attached_picture() {
    let folder = folder();
    let server = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let _entered = server.enter();
    let app = app(&folder);
    let shot = folder.0.join("shot.png");
    // A PNG header of 800x500 is all the shape reader looks at.
    let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
    png.extend(800u32.to_be_bytes());
    png.extend(500u32.to_be_bytes());
    png.extend([8, 2, 0, 0, 0, 0, 0, 0, 0]);
    std::fs::write(&shot, png).unwrap();
    let media = json!([shot.to_string_lossy()]).to_string();
    sql(
        &app,
        &format!(
            "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('c1', 'b', 'x', 'in_progress', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
             INSERT INTO task_comments (id, task_id, author, content, kind, media, created_at) VALUES ('m1', 'c1', 'agent', 'here it is', 'comment', '{media}', '2026-01-01T00:00:01.000Z')"
        ),
    );
    let host = DispatcherHost { app: app.clone() };
    host.deliver_to_review_by_system(json!({ "taskId": "c1", "reason": "turn over", "cause": "max_turns" })).unwrap();
    assert_eq!(card(&host, "c1")["previewImage"].as_str(), Some(shot.to_string_lossy().as_ref()));
}

/// A card reopened with its work already on main is closed, not run again: a
/// squash land counts, and a commit left on the branch does not.
#[test]
fn a_squash_landed_delivery_reads_as_on_main_unless_the_branch_went_on() {
    let folder = folder();
    // Leaked: the first runtime handed over is kept for the whole process.
    let server: &'static _ = Box::leak(Box::new(tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap()));
    let _entered = server.enter();
    super::set_main_runtime(server.handle().clone());
    let host = DispatcherHost { app: app(&folder) };
    let repo = folder.0.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let git = |args: &[&str]| {
        let out = std::process::Command::new("git").arg("-C").arg(&repo).args(["-c", "user.name=t", "-c", "user.email=t@t"]).args(args).output().unwrap();
        assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };
    let commit = |file: &str, message: &str| {
        std::fs::write(repo.join(file), file).unwrap();
        git(&["add", file]);
        git(&["commit", "-qm", message]);
    };
    git(&["init", "-qb", "main"]);
    commit("base.rs", "base");
    git(&["checkout", "-qb", "topics/a"]);
    commit("feature.rs", "the work");
    let delivered = git(&["rev-parse", "HEAD"]);
    git(&["checkout", "-q", "main"]);
    commit("feature.rs", "the work, squashed (#1)");
    let landed = |branch: Option<&str>| server.block_on(host.delivery_landed(&repo.to_string_lossy(), &delivered, branch).expect("a probe")).unwrap();
    // The squash carries the change: the delivered commit is on main.
    assert_eq!(landed(None), Some(true));
    // Merged whole, then written on again: what is on the branch is not on main.
    git(&["merge", "-qm", "merge", "topics/a"]);
    assert_eq!(landed(Some("topics/a")), Some(true));
    git(&["checkout", "-q", "topics/a"]);
    commit("more.rs", "written after the delivery");
    assert_eq!(landed(Some("topics/a")), Some(false));
}

/// A delivered card waits days in review: its worktree gives back what a build
/// can make again, and keeps the work and the pictures the review looks at.
///
/// @covers WORKTREE-07
#[test]
fn a_delivered_worktree_is_slimmed() {
    let folder = folder();
    let server: &'static _ = Box::leak(Box::new(tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap()));
    let _entered = server.enter();
    let app = app(&folder);
    let tree = folder.0.join("tree");
    std::fs::create_dir_all(tree.join("node_modules/dep")).unwrap();
    std::fs::write(tree.join(".gitignore"), "node_modules\ntest-results\n").unwrap();
    std::fs::write(tree.join("node_modules/dep/index.js"), "x").unwrap();
    std::fs::create_dir_all(tree.join("test-results/card")).unwrap();
    std::fs::write(tree.join("test-results/card/proof.png"), "x").unwrap();
    assert!(std::process::Command::new("git").arg("-C").arg(&tree).args(["init", "-q"]).status().unwrap().success());
    sql(
        &app,
        &format!(
            "INSERT INTO worktrees (id, project_id, name, branch_name, mode, abs_path, status, created_at, updated_at) VALUES ('w1', 'p', 'w', 'topics/w', 'branch', '{}', 'ready', 'x', 'x');
             INSERT INTO topics (id, name, slug, session_key, worktree_id, created_at, updated_at) VALUES ('t1', 'chat', 'chat', 'topic:t1', 'w1', 'x', 'x');
             INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES ('c1', 'b', 'x', 'review', 't1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            tree.display()
        ),
    );
    crate::wire::dispatcher::start(&app);
    let host = DispatcherHost { app: app.clone() };
    server.block_on(host.slim_worktree("c1").expect("the collector")).unwrap();
    assert!(!tree.join("node_modules").exists());
    assert!(tree.join(".gitignore").exists() && tree.join("test-results/card/proof.png").exists());
}

/// An archived project is not among the candidates, so its folder comes back at every
/// resolve: it is recognised without waiting for the writer.
///
/// @covers RUSTSRV-10
#[test]
fn a_known_folder_is_recognised_without_the_writer() {
    let folder = folder();
    let server: &'static _ = Box::leak(Box::new(tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap()));
    let _entered = server.enter();
    let app = app(&folder);
    sql(&app, "INSERT INTO projects (id, name, slug, path, archived, created_at, updated_at) VALUES ('p', 'old', 'old', '/work/old', 1, 'x', 'x')");
    let host = DispatcherHost { app: app.clone() };
    let (release, held) = std::sync::mpsc::channel::<()>();
    let (holding, started) = std::sync::mpsc::channel::<()>();
    let db = app.ctx.db.clone();
    server.spawn(async move {
        db.write(move |_| {
            holding.send(()).ok();
            held.recv().ok();
            Ok(())
        })
        .await
    });
    started.recv().unwrap();
    let (say, said) = std::sync::mpsc::channel();
    let runtime = server.handle().clone();
    std::thread::spawn(move || {
        let _entered = runtime.enter();
        say.send(super::projects::register(&host, "/work/old")).ok();
    });
    let answered = said.recv_timeout(std::time::Duration::from_secs(5));
    drop(release);
    assert_eq!(answered.expect("answered while the writer is taken"), Some("p".to_string()));
}

/// A child admitted a moment ago is priced before the memory reading sees it.
#[test]
fn the_children_just_born_are_counted() {
    let folder = folder();
    let server = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let _entered = server.enter();
    let host = DispatcherHost { app: app(&folder) };
    assert_eq!(host.recent_subagents(), Some(0));
}

struct HalfDollar;

impl topics_server_providers::registry::ports::Pricing for HalfDollar {
    fn api_call_cost_usd(&self, _: Option<&str>, _: &TurnUsage) -> Option<f64> {
        Some(0.5)
    }
    fn output_rates(&self, _: &str) -> Option<(f64, Option<f64>)> {
        None
    }
}

/// The ceiling of a card stands on this reading: zero before the first round of
/// the engine «topics», which writes no transcript, then what its rounds spent.
#[test]
fn the_spend_of_a_card_on_the_native_engine_is_read() {
    let folder = folder();
    let server = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let _entered = server.enter();
    let host = DispatcherHost { app: app(&folder) };
    let read = || host.get_session_usage("topic:native-spend").map(|usage| usage.unwrap());
    let before = read().expect("an anchor for the first turn");
    assert_eq!((before["billableTokens"].as_f64(), before["costUsd"].as_f64()), (Some(0.0), Some(0.0)));
    let round = TurnUsage { input: 10.0, output: 20.0, cache_read: 1000.0, cache_write: 30.0, cache_write_1h: 5.0 };
    for _ in 0..2 {
        NATIVE_USAGE.record("topic:native-spend", round, Some("claude-opus"), &HalfDollar);
    }
    let after = read().expect("the reading of the engine");
    let expected = json!({ "inputTokens": 20.0, "outputTokens": 40.0, "cacheWriteTokens": 60.0, "cacheWrite1hTokens": 10.0,
        "cacheReadTokens": 2000.0, "billableTokens": 120.0, "costUsd": 1.0 });
    assert_eq!(after, expected);
}

#[test]
fn a_card_running_on_another_computer_stops_neither_the_dispatcher_nor_that_card() {
    let folder = folder();
    // Leaked: `start` keeps the first runtime it sees for the whole process, and
    // the other tests reach the database through it.
    let server: &'static _ = Box::leak(Box::new(tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap()));
    let _entered = server.enter();
    let app = app(&folder);
    sql(
        &app,
        "INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, last_heartbeat_at, last_seen_at, base_url, created_at, updated_at) VALUES ('far', 'far', 'far.invalid', 'arm64', 'darwin', '1', 'x', 'x', 'http://far.invalid', 'x', 'x');
         INSERT INTO tasks (id, project_id, text, status, dispatch_state, machine_id, created_at, updated_at) VALUES
           ('far-card', 'b', 'there', 'in_progress', 'working', 'far', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
           ('here-card', 'b', 'here', 'in_progress', 'working', NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
    );
    crate::wire::dispatcher::start(&app);
    let handle = app.services.find::<topics_server_dispatcher::engine::Handle>().expect("the dispatcher starts");

    let host = DispatcherHost { app: app.clone() };
    {
        use topics_server_dispatcher::api::Dispatch;
        server.block_on(handle.reconcile(true));
    }
    // The orphan of this computer is recovered; the card of the other one is as it was.
    assert_eq!(card(&host, "here-card")["status"], "todo");
    let far = card(&host, "far-card");
    assert_eq!((far["status"].as_str(), far["dispatchState"].as_str(), far["machineId"].as_str()), (Some("in_progress"), Some("working"), Some("far")), "{far}");
    // A turn that ends photographs the delivery through this port.
    assert!(host.capture_delivery("here-card").is_some());
}

mod auto_model;
mod delegated_authority;

/// @covers THREAD-04
/// The open-question slot is a list of openings: it must cross the host to the
/// task service, and empty the old wording too.
/// @covers THREAD-08
#[test]
fn a_slot_of_two_openings_leaves_one_row_through_the_store() {
    let folder = folder();
    let server = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let app = {
        let _entered = server.enter();
        app(&folder)
    };
    sql(
        &app,
        "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES
           ('c1', 'b', 'asking', 'in_progress', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
         INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES
           ('o1', 'c1', 'system', 'old wording: waiting', 'service', '2026-01-01T00:00:00.000Z'),
           ('o2', 'c1', 'system', 'old wording: waiting', 'service', '2026-01-01T00:03:00.000Z')",
    );
    let host = DispatcherHost { app: app.clone() };
    let engine = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    engine.block_on(async {
        for _ in 0..2 {
            let args = json!({ "taskId": "c1", "note": "new wording", "slot": ["new wording", "old wording"] });
            host.claim_interruption(args).unwrap();
            // The claim window of three minutes has passed.
            sql(&app, "UPDATE tasks SET interrupt_claimed_at = '2026-01-01T00:00:00.000Z' WHERE id = 'c1'");
        }
    });
    let db = Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
    let rows: String = db.query_row("SELECT group_concat(content, '|') FROM task_comments WHERE task_id = 'c1'", [], |r| r.get(0)).unwrap();
    assert_eq!(rows, "new wording");
}
