use std::process::Command;

use topics_server_worktrees::ports::{NoteKind, RunnerPorts};

use super::*;

const TOKEN: &str = "0123456789abcdef0123456789abcdef";

/// A folder of its own, removed when dropped.
struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        // Counted: two cases under one name deleted each other's folder, and with it the
        // notes of the cleanup, which then only lists.
        static MADE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = MADE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("wt-wire-{name}-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Self(topics_server_core::paths::real(&dir).unwrap())
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// An app on a database with the real schema.
fn app(at: &Scratch) -> Arc<App> {
    let data = at.0.join("data");
    let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
    drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
    let bun = topics_server_core::Bun::new(1, "test");
    let ctx = Ctx {
        db: Db::new(Some(topics_server_db::database_file_path(&data, false)), [topics_server_core::SOLE_WRITER.to_string()]),
        home: at.0.join("home"),
        data_dir: data,
        caller: topics_server_core::Caller::unknown(),
        events: topics_server_core::Events::new(bun.clone()),
        bun,
    };
    App::build(ctx, at.0.clone(), 1)
}

fn sql(app: &App, statements: &str) {
    let file = topics_server_db::database_file_path(&app.ctx.data_dir, false);
    Connection::open(file).unwrap().execute_batch(statements).unwrap();
}

fn add_project(app: &App, id: &str, path: &Path) {
    sql(app, &format!("INSERT INTO projects (id, slug, name, path, created_at, updated_at) VALUES ('{id}', '{id}', '{id}', '{}', 'x', 'x');", path.display()));
}

fn add_row(app: &App, id: &str, project: &str, name: &str, path: &Path, source: &str) {
    sql(app, &format!(
        "INSERT INTO worktrees (id, project_id, name, mode, abs_path, status, created_at, updated_at, source) \
         VALUES ('{id}', '{project}', '{name}', 'reuse', '{}', 'ready', '2020-01-01T00:00:00.000Z', 't', '{source}');",
        path.display()
    ));
}

async fn call(app: &Arc<App>, method: &str, path: &str, auth: bool, body: Value) -> (u16, Value, Vec<Value>) {
    let method = Method::from_bytes(method.as_bytes()).unwrap();
    let (path, query) = path.split_once('?').unwrap_or((path, ""));
    let bearer = format!("Bearer {TOKEN}");
    let body = serde_json::to_vec(&body).unwrap();
    let asked = Asked {
        method: &method,
        path,
        query,
        host: Some("127.0.0.1:1"),
        authorization: auth.then_some(bearer.as_str()),
        guest: false,
        token: Some(TOKEN),
        body: &body,
        app: app.clone(),
    };
    let (response, frames) = answer(&app.ctx.db, &asked).await;
    let status = response.status().as_u16();
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap(), frames)
}

fn git_in(dir: &Path, args: &[&str]) {
    let out = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false"])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

fn repository(at: &Scratch) -> PathBuf {
    let repo = at.0.join("repo");
    std::fs::create_dir(&repo).unwrap();
    git_in(&repo, &["init", "-q", "-b", "main"]);
    git_in(&repo, &["commit", "-q", "--allow-empty", "-m", "first"]);
    repo
}

#[tokio::test(flavor = "multi_thread")]
async fn rename_and_the_refusals() {
    let at = Scratch::new("rename");
    let app = app(&at);
    add_project(&app, "p", &at.0);
    add_row(&app, "a", "p", "first", &at.0.join("a"), "topics");
    add_row(&app, "b", "p", "second", &at.0.join("b"), "topics");
    let (status, body, frames) = call(&app, "PATCH", "/api/worktrees/a", false, json!({ "name": "renamed" })).await;
    assert_eq!((status, body["name"].as_str(), body["source"].as_str()), (200, Some("renamed"), Some("topics")));
    assert_eq!(frames[0]["type"], "worktree:updated");
    assert_eq!(call(&app, "PATCH", "/api/worktrees/a", false, json!({ "name": "Not A Name" })).await.0, 400);
    assert_eq!(call(&app, "PATCH", "/api/worktrees/a", false, json!({})).await.0, 400);
    assert_eq!(call(&app, "PATCH", "/api/worktrees/zz", false, json!({ "name": "x" })).await.0, 404);
    assert_eq!(call(&app, "PATCH", "/api/worktrees/b", false, json!({ "name": "renamed" })).await.0, 500);
    assert_eq!(call(&app, "DELETE", "/api/worktrees/zz", false, Value::Null).await.0, 404);
    let (status, body, _) = call(&app, "POST", "/api/worktrees", false, json!({ "mode": "branch" })).await;
    assert_eq!((status, body["error"].as_str()), (400, Some("project_id required")));
    let good = json!({ "project_id": "p", "mode": "branch", "base_ref": "main" });
    let (status, body, _) = call(&app, "POST", "/api/worktrees", false, good).await;
    let expected = format!("Project path is not a git repository: {}", at.0.display());
    assert_eq!((status, body["error"].as_str()), (400, Some(expected.as_str())));
    let (status, body, _) = call(&app, "POST", "/api/worktrees/relocate", false, json!({ "path": "relative", "action": "adopt" })).await;
    assert_eq!((status, body["error"].as_str()), (400, Some("path must be an absolute path")));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_worktree_is_created_made_ready_and_deleted_with_its_snapshots() {
    let at = Scratch::new("life");
    let app = app(&at);
    let repo = repository(&at);
    add_project(&app, "demo", &repo);
    let input = json!({ "project_id": "demo", "mode": "branch", "base_ref": "main", "name": "made" });
    let (status, body, frames) = call(&app, "POST", "/api/worktrees", false, input.clone()).await;
    assert_eq!((status, body["status"].as_str(), frames[0]["type"].as_str()), (202, Some("pending"), Some("worktree:new")), "{body}");
    let id = body["id"].as_str().unwrap().to_owned();
    let manager = app.services.get::<WorktreeManager>();
    let waited = id.clone();
    let row = tokio::task::spawn_blocking(move || manager.await_materialisation(&waited, std::time::Duration::from_secs(60))).await.unwrap().unwrap();
    assert_eq!(row.status, "ready", "{:?}", row.error_message);
    let folder = PathBuf::from(&row.abs_path);
    assert!(folder.join(".git").is_file());

    sql(&app, &format!("INSERT INTO ui_state (key, value, payload_version, server_seq, updated_at) VALUES ('k', '{{\"openWorktreeIds\":[\"{id}\",\"x\"],\"activeWorktreeId\":\"{id}\"}}', 2, 4, 'x');"));
    let (status, body, frames) = call(&app, "DELETE", &format!("/api/worktrees/{id}"), false, Value::Null).await;
    assert_eq!((status, body), (200, json!({ "ok": true })));
    assert_eq!(frames[0], json!({ "type": "ui-state:updated", "key": "k", "value": { "openWorktreeIds": ["x"] }, "payload_version": 2, "server_seq": 5 }));
    assert_eq!(frames[1]["type"], "worktree:deleted");
    assert!(!folder.exists());
}

/// The preview only: a real pass would act on the worktree root of whoever runs
/// the tests. The contract slice runs one in a home of its own.
#[tokio::test(flavor = "multi_thread")]
async fn a_preview_keeps_the_worktree_of_a_card_and_says_that_turns_cannot_be_told() {
    let at = Scratch::new("pass");
    let app = app(&at);
    let repo = repository(&at);
    add_project(&app, "demo", &repo);
    // A past root of Topics: its sentinel and a row prove it.
    let root = at.0.join("root");
    std::fs::create_dir_all(root.join("demo")).unwrap();
    std::fs::write(root.join(".topics-worktree-root"), "{}").unwrap();
    let tree = root.join("demo/tree");
    git_in(&repo, &["worktree", "add", "-q", "-b", "work", tree.to_str().unwrap()]);
    add_row(&app, "w", "demo", "tree", &tree, "topics");
    sql(&app, "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('t1','p','x','done','x','x');
               INSERT INTO task_attempts (id, task_id, idx, worktree_id, state, created_at) VALUES ('a1','t1',0,'w','done','x');");
    let (status, body, _) = call(&app, "GET", "/api/worktrees/gc/plan", false, Value::Null).await;
    assert_eq!(status, 200, "{body}");
    let entry = body["plan"]["entries"].as_array().unwrap().iter().find(|e| e.to_string().replace(r"\\", "/").contains("demo/tree")).cloned().unwrap_or_default();
    assert!(entry.to_string().contains(NO_DISPATCHER), "{body}");
    assert!(tree.join(".git").is_file());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_worktree_of_another_tool_is_adopted_registered_and_listed_by_branch() {
    let at = Scratch::new("foreign");
    let app = app(&at);
    let repo = repository(&at);
    add_project(&app, "demo", &repo);
    let by_hand = at.0.join("by-hand");
    git_in(&repo, &["worktree", "add", "-q", "-b", "by-hand", by_hand.to_str().unwrap()]);
    git_in(&by_hand, &["commit", "-q", "--allow-empty", "-m", "work"]);

    let ask = json!({ "path": by_hand, "action": "adopt" });
    let (status, body, frames) = call(&app, "POST", "/api/worktrees/relocate", false, ask).await;
    assert_eq!((status, body["ok"].as_bool(), frames[0]["type"].as_str()), (200, Some(true), Some("worktree:new")), "{body}");

    let by_tool = at.0.join("by-tool");
    git_in(&repo, &["worktree", "add", "-q", "-b", "by-tool", by_tool.to_str().unwrap()]);
    let ask = json!({ "path": by_tool, "creator": "claude-code" });
    let (status, body, frames) = call(&app, "POST", "/api/worktrees/register", true, ask.clone()).await;
    assert_eq!((status, body["class"].as_str(), body["created"].as_bool()), (200, Some("foreign"), Some(true)), "{body}");
    assert_eq!(frames[0]["worktree"]["source"], "claude-code");
    let again = call(&app, "POST", "/api/worktrees/register", true, ask).await;
    assert_eq!((again.0, again.1["created"].as_bool(), again.2.len()), (200, Some(false), 0));

    let (status, body, _) = call(&app, "GET", "/api/worktrees/placement?project=demo", true, Value::Null).await;
    assert_eq!((status, body["projectId"].as_str()), (200, Some("demo")));
    assert_eq!(call(&app, "GET", "/api/worktrees/placement?project=nobody", true, Value::Null).await.0, 404);
    let url = format!("/api/worktrees/placement?repo={}/.git", repo.display());
    let (status, body, _) = call(&app, "GET", &url, true, Value::Null).await;
    assert_eq!((status, body["slug"].as_str()), (200, Some("demo")));

    let url = format!("/api/worktrees/branches?project_path={}", repo.display());
    let (status, body, _) = call(&app, "GET", &url, false, Value::Null).await;
    assert_eq!((status, body["entries"][0]["name"].as_str()), (200, Some("by-hand")), "{body}");
}

#[tokio::test(flavor = "multi_thread")]
async fn unregister_forgets_only_a_gone_folder_of_another_tool() {
    let at = Scratch::new("unregister");
    let app = app(&at);
    add_project(&app, "demo", &at.0);
    let root = at.0.join("root");
    let folder = root.join("demo").join("theirs");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::create_dir_all(root.join(".topics-owned/demo")).unwrap();
    std::fs::write(root.join(".topics-worktree-root"), "{}").unwrap();
    let marker = root.join(".topics-owned/demo/theirs");
    std::fs::write(&marker, "{}").unwrap();
    add_row(&app, "t", "demo", "theirs", &folder, "codex");
    add_row(&app, "o", "demo", "ours", &at.0.join("gone-ours"), "topics");
    let ask = json!({ "path": folder });

    let url = "/api/worktrees/unregister";
    assert_eq!(call(&app, "POST", url, false, ask.clone()).await.0, 401);
    assert_eq!(call(&app, "POST", url, true, ask.clone()).await.0, 409);
    assert_eq!(call(&app, "POST", url, true, json!({ "path": at.0.join("gone-ours") })).await.0, 409);
    std::fs::remove_dir(&folder).unwrap();
    let (status, body, frames) = call(&app, "POST", url, true, ask.clone()).await;
    assert_eq!((status, body), (200, json!({ "removed": true, "id": "t" })));
    assert_eq!(frames[0], json!({ "type": "worktree:deleted", "worktree": { "id": "t" }, "payload_version": 1 }));
    assert!(!marker.exists());
    assert_eq!(call(&app, "POST", url, true, ask).await.1, json!({ "removed": false, "id": null }));
}

#[test]
fn the_token_is_kept_and_a_legacy_one_adopted() {
    let at = Scratch::new("token");
    let own = at.0.join("claude-hooks/hook-token");
    let made = hook_token(&own, &[]).unwrap();
    assert_eq!((made.len(), hook_token(&own, &[])), (64, Some(made)));
    let old = at.0.join("old");
    std::fs::write(&old, TOKEN).unwrap();
    assert_eq!(hook_token(&at.0.join("other/hook-token"), &[old]), Some(TOKEN.to_owned()));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_collectors_notes_and_the_branch_stamp_reach_the_card() {
    let at = Scratch::new("notes");
    let app = app(&at);
    sql(&app, "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('t1','p','x','review','x','x');");
    let collector = collector::Collector(host::Neighbours::new(&app));
    tokio::task::spawn_blocking(move || {
        collector.comment("t1", "kept: unsaved work", NoteKind::ServiceOnce).unwrap();
        collector.comment("t1", "kept: unsaved work", NoteKind::ServiceOnce).unwrap();
        collector.set_delivery_branch("t1", "topics/work").unwrap();
        assert!(collector.is_in_flight("t1"));
    })
    .await
    .unwrap();
    let file = topics_server_db::database_file_path(&app.ctx.data_dir, false);
    let db = Connection::open(file).unwrap();
    let notes: (i64, String, String) =
        db.query_row("SELECT COUNT(*), author, kind FROM task_comments WHERE task_id = 't1'", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
    assert_eq!(notes, (1, "system".into(), "service".into()));
    let branch: String = db.query_row("SELECT delivery_branch FROM tasks WHERE id = 't1'", [], |r| r.get(0)).unwrap();
    assert_eq!(branch, "topics/work");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_idle_days_of_a_card_follow_the_newest_trace_of_work() {
    let scratch = Scratch::new("idle");
    let app = app(&scratch);
    sql(
        &app,
        "PRAGMA foreign_keys = OFF;
         INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('c1','a','a','s1','x','x');
         INSERT INTO tasks (id, project_id, text, created_at, updated_at, assigned_topic_id) VALUES ('t1','p','x','x','x','c1'), ('t2','p','x','x','x',NULL);
         INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('m1','t1','user','old','comment','2020-01-01T00:00:00.000Z'), ('m2','t1','system','new','service','2099-01-01T00:00:00.000Z'), ('m3','t2','dispatcher','x','status','2020-01-01T00:00:00.000Z');",
    );
    let collector = collector::Collector(host::Neighbours::new(&app));
    // The bookkeeping of the server is not work.
    assert!(collector.idle_days("t1").unwrap() > 1000.0);
    // No trace at all, or no card: unknown.
    assert_eq!(collector.idle_days("t2"), None);
    assert_eq!(collector.idle_days("gone"), None);
    // A transcript written now is the newest sign of life, wherever it was filed.
    let folder = app.ctx.home.join(".claude/projects/-somewhere");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("abc-1.jsonl"), "{}").unwrap();
    sql(&app, "PRAGMA foreign_keys = OFF; INSERT INTO claude_code_sessions (session_key, claude_session_id, created_at, updated_at) VALUES ('s1','abc-1','x','x');");
    assert!(collector.idle_days("t1").unwrap() < 0.01);
    assert!(collector.previews().is_empty());
}

/// The preview of a closed card's worktree, past the root of Topics.
fn card_in_a_past_root(at: &Scratch, app: &App) {
    let repo = repository(at);
    add_project(app, "demo", &repo);
    let root = at.0.join("root");
    std::fs::create_dir_all(root.join("demo")).unwrap();
    std::fs::write(root.join(".topics-worktree-root"), "{}").unwrap();
    let tree = root.join("demo/tree");
    git_in(&repo, &["worktree", "add", "-q", "-b", "work", tree.to_str().unwrap()]);
    add_row(app, "w", "demo", "tree", &tree, "topics");
    sql(app, "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('t1','p','x','done','x','x');
              INSERT INTO task_attempts (id, task_id, idx, worktree_id, state, created_at) VALUES ('a1','t1',0,'w','done','x');");
}

#[tokio::test(flavor = "multi_thread")]
async fn with_a_dispatcher_the_turns_in_flight_are_asked_to_it() {
    let at = Scratch::new("flight");
    let app = app(&at);
    card_in_a_past_root(&at, &app);
    let collector = collector::Collector(host::Neighbours::new(&app));
    assert!(collector.is_in_flight("t1"), "with no dispatcher nobody can tell");

    crate::wire::dispatcher::start(&app);
    assert!(app.services.find::<Handle>().is_some());
    let asked = Arc::new(collector);
    assert!(!tokio::task::spawn_blocking(move || asked.is_in_flight("t1")).await.unwrap());
    let (status, body, _) = call(&app, "GET", "/api/worktrees/gc/plan", false, Value::Null).await;
    assert_eq!(status, 200, "{body}");
    assert!(!body.to_string().contains(NO_DISPATCHER), "{body}");
}

/// The dispatcher may be waiting for a sub-agent that waits for this very cleanup: a
/// closed card's folder stays when nobody says in time that its agent is still.
///
/// @covers RUSTSRV-10
#[tokio::test(flavor = "multi_thread")]
async fn the_cleanup_of_a_closed_card_does_not_wait_for_a_busy_dispatcher() {
    use std::time::Duration;
    let at = Scratch::new("busy-dispatcher");
    let app = app(&at);
    card_in_a_past_root(&at, &app);
    crate::wire::dispatcher::start(&app);
    let (took, taken) = std::sync::mpsc::channel();
    let (go_on, wait) = std::sync::mpsc::channel::<()>();
    // Gives up by itself: the old wait fails here instead of hanging.
    let busy = app.services.get::<Handle>().run(move |_| async move {
        let _ = took.send(());
        wait.recv_timeout(4 * collector::ANSWER_WITHIN).is_ok()
    });
    tokio::task::spawn_blocking(move || taken.recv_timeout(Duration::from_secs(20))).await.unwrap().expect("the dispatcher took the job");

    let neighbours = host::Neighbours::new(&app);
    let waits = wt::CloseWaits { attempts: vec![Duration::ZERO], max_unanswered_waits: 0, ..wt::CloseWaits::default() };
    let collector = Arc::new(collector::Collector(neighbours.clone()));
    // The removal asks in the queue of its project, where a sub-agent may be behind it.
    let remove = || {
        let collector = collector.clone();
        let held = move |c: &collector::Collector| c.is_in_flight("t1").then(|| "a turn may be running".to_owned());
        tokio::task::spawn_blocking(move || collector.delete_worktree("w", false, false, &|| held(&collector), None))
    };
    let removal = remove();
    wt::CardCloser::new(collector.clone(), Arc::new(host::Checkouts(neighbours)), app.ctx.db.clone(), at.0.join("app-data"), waits).close("t1");
    let said = || {
        let db = Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
        db.query_row("SELECT content FROM task_comments WHERE task_id = 't1'", [], |r| r.get::<_, String>(0)).ok()
    };
    let until = std::time::Instant::now() + 6 * collector::ANSWER_WITHIN;
    while said().is_none() && std::time::Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let removed = removal.await.unwrap();
    let _ = go_on.send(());
    assert_eq!(busy.await, Some(true), "the cleanup waited for the dispatcher; it said {:?}", said());
    assert!(said().is_some_and(|note| note.contains("il dispatcher non ha risposto")), "{:?}", said());
    let tree = at.0.join("root/demo/tree");
    assert_eq!(removed, Ok(false));
    assert!(tree.join(".git").exists(), "the folder went without an answer");
    // The dispatcher answers again: the same removal goes through.
    assert_eq!(remove().await.unwrap(), Ok(true));
    assert!(!tree.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_quiet_copy_arms_no_cleanup_and_any_other_server_does() {
    let at = Scratch::new("arm");
    let app = app(&at);
    let dir = at.0.join("reports");
    timers::arm(&app, true, &dir);
    assert!(app.services.find::<timers::Armed>().is_none() && !dir.exists());
    timers::arm(&app, false, &dir);
    assert!(app.services.find::<timers::Armed>().is_some());
    assert!(dir.join("server-env.json").is_file());
}

/// @covers WORKTREE-09
#[tokio::test(flavor = "multi_thread")]
async fn with_no_trash_of_the_system_a_folder_goes_to_topics_own_and_leaves_it_in_time() {
    let at = Scratch::new("own-trash");
    let app = app(&at);
    let (repo, tree, trash) = (repository(&at), at.0.join("tree"), at.0.join("home/removed-folders"));
    git_in(&repo, &["worktree", "add", "-q", "-b", "topics/own", &tree.to_string_lossy()]);
    add_project(&app, "p", &repo);
    add_row(&app, "w", "p", "tree", &tree, "topics");
    sql(&app, "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('t1', 'p', 'a', 'done', 'x', 'x');
               INSERT INTO task_attempts (id, task_id, idx, worktree_id, state, created_at) VALUES ('a1', 't1', 0, 'w', 'done', 'x');");
    gate::own_trash_door(&app.ctx.db, trash.clone())(&tree).unwrap();
    let (_, entry) = wt::own_trash_entries(&trash).remove(0);
    assert_eq!((entry.task.as_deref(), entry.branch.as_deref(), tree.exists()), (Some("t1"), Some("topics/own"), false));

    let old = at.0.join("old");
    std::fs::create_dir(&old).unwrap();
    wt::move_to_own_trash(&old, &trash, Default::default(), topics_server_core::js::now_ms() - 8 * 24 * 3_600_000).unwrap();
    no_hold(&trash);
    gate::empty_own_trash(&app.ctx.db, &trash, &wt::OwnTrashClock::default(), &at.0.join("reports"));
    let left: Vec<String> = wt::own_trash_entries(&trash).into_iter().map(|(_, entry)| entry.name).collect();
    assert_eq!(left, ["tree"], "eight days are over, a minute is not");
}

const HOUR: i64 = 3_600_000;

/// The note of a round that passed just now with no hold open: the clock stops nothing.
fn no_hold(trash: &Path) {
    let note = json!({ "version": 1, "at": topics_server_core::js::now_ms(), "held": null });
    std::fs::write(trash.join("last-round.json"), note.to_string()).unwrap();
}

/// A folder Topics put in its own Trash `days` ago, as its card says.
fn entry_of(trash: &Path, name: &str, days: i64) -> PathBuf {
    let at = topics_server_core::js::now_ms() - days * 24 * HOUR;
    let entry = trash.join(format!("{at:013}-{name}"));
    std::fs::create_dir_all(entry.join("folder")).unwrap();
    let card = json!({
        "version": 1, "id": entry.file_name().unwrap().to_str(), "from": "/gone", "name": name, "repo": null, "branch": null,
        "head": null, "task": null, "only_here": null, "at": topics_server_core::js::iso_time(at), "bytes": 0,
    });
    std::fs::write(entry.join("entry.json"), card.to_string()).unwrap();
    entry
}

/// The server's own round asks the remotes: an entry over a year old whose commit is only in
/// its repository stays, and goes once it is published.
///
/// @covers WORKTREE-09
#[tokio::test(flavor = "multi_thread")]
async fn the_round_of_the_server_never_takes_work_published_nowhere() {
    let at = Scratch::new("own-trash-unpublished");
    let app = app(&at);
    let repo = at.0.join("work");
    std::fs::create_dir_all(&repo).unwrap();
    git_in(&at.0, &["init", "-q", "--bare", "-b", "main", "origin.git"]);
    git_in(&repo, &["init", "-q", "-b", "main"]);
    git_in(&repo, &["commit", "-q", "--allow-empty", "-m", "only here"]);
    git_in(&repo, &["remote", "add", "origin", at.0.join("origin.git").to_str().unwrap()]);
    let trash = at.0.join("home/removed-folders");
    let (plain, ours) = (entry_of(&trash, "aaaaaa", 8), entry_of(&trash, "bbbbbb", 400));
    let head = Command::new("git").args(["rev-parse", "HEAD"]).current_dir(&repo).output().unwrap().stdout;
    let mut card: Value = serde_json::from_slice(&std::fs::read(ours.join("entry.json")).unwrap()).unwrap();
    (card["repo"], card["head"]) = (json!(repo), json!(String::from_utf8(head).unwrap().trim()));
    std::fs::write(ours.join("entry.json"), card.to_string()).unwrap();
    no_hold(&trash);
    let round = || {
        let (db, trash, reports) = (app.ctx.db.clone(), trash.clone(), at.0.join("reports"));
        tokio::task::spawn_blocking(move || gate::empty_own_trash(&db, &trash, &wt::OwnTrashClock::default(), &reports))
    };

    round().await.unwrap();
    assert!(!plain.exists() && ours.join("folder").exists());
    git_in(&repo, &["push", "-q", "origin", "main"]);
    round().await.unwrap();
    assert!(!ours.exists());
}

/// Makes an entry `days` old, as its card says.
fn backdate(entry: &Path, days: i64) {
    let file = entry.join("entry.json");
    let mut card: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    card["at"] = json!(topics_server_core::js::iso_time(topics_server_core::js::now_ms() - days * 24 * HOUR));
    std::fs::write(file, card.to_string()).unwrap();
}

/// The door of the server names the card of what it takes in, a discarded attempt and an
/// evidence folder included, and its round keeps them while that card is open.
///
/// @covers WORKTREE-09
#[tokio::test(flavor = "multi_thread")]
async fn the_door_names_the_card_of_a_folder_and_an_open_card_holds_it() {
    let at = Scratch::new("own-trash-cards");
    let app = app(&at);
    let (tree, evidence) = (at.0.join("tree"), app.ctx.data_dir.join("media/card-evidence/t2"));
    for folder in [&tree, &evidence] {
        std::fs::create_dir_all(folder).unwrap();
    }
    add_project(&app, "p", &at.0);
    add_row(&app, "w", "p", "tree", &tree, "topics");
    sql(&app, "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('t1', 'p', 'a', 'review', 'x', 'x'), ('t2', 'p', 'b', 'todo', 'x', 'x');
               INSERT INTO task_attempts (id, task_id, idx, worktree_id, state, created_at) VALUES ('a1', 't1', 0, 'w', 'discarded', 'x');");
    let (db, trash) = (app.ctx.db.clone(), at.0.join("home/removed-folders"));
    let round = || {
        let (db, trash, reports) = (db.clone(), trash.clone(), at.0.join("reports"));
        tokio::task::spawn_blocking(move || gate::empty_own_trash(&db, &trash, &wt::OwnTrashClock::default(), &reports))
    };
    let door = gate::own_trash_door(&db, trash.clone());
    door(&tree).unwrap();
    door(&evidence).unwrap();
    let entries = wt::own_trash_entries(&trash);
    let mut cards: Vec<_> = entries.iter().map(|(_, entry)| (entry.name.as_str(), entry.task.as_deref())).collect();
    cards.sort();
    assert_eq!(cards, [("t2", Some("t2")), ("tree", Some("t1"))]);
    let mut said: Vec<_> = entries.iter().map(|(_, entry)| (entry.name.as_str(), entry.title.as_deref(), entry.files)).collect();
    said.sort();
    assert_eq!(said, [("t2", Some("b"), true), ("tree", Some("a"), false)]);
    for (_, entry) in &entries {
        backdate(&trash.join(&entry.id), 30);
    }
    no_hold(&trash);

    round().await.unwrap();
    assert_eq!(wt::own_trash_entries(&trash).len(), 2, "both cards are open");
    sql(&app, "UPDATE tasks SET status = 'done'");
    round().await.unwrap();
    assert!(wt::own_trash_entries(&trash).is_empty());
}

/// A chat with no card names its checkout and its evidence: taken as they go in, and an
/// entry written before it said what it holds still says it by its path.
///
/// @covers WORKTREE-09
#[tokio::test(flavor = "multi_thread")]
async fn a_chats_folders_go_in_under_the_name_of_the_chat() {
    let at = Scratch::new("own-trash-chat");
    let app = app(&at);
    let (tree, trash) = (at.0.join("tree"), at.0.join("home/removed-folders"));
    let evidence = app.ctx.data_dir.join("media/chat-evidence/c1");
    for folder in [&tree, &evidence] {
        std::fs::create_dir_all(folder).unwrap();
    }
    add_project(&app, "p", &at.0);
    add_row(&app, "w", "p", "tree", &tree, "topics");
    sql(&app, "INSERT INTO topics (id, name, slug, session_key, worktree_id, created_at, updated_at) VALUES ('c1','Summer menu','c1','s1','w','x','x');");
    let door = gate::own_trash_door(&app.ctx.db, trash.clone());
    door(&tree).unwrap();
    door(&evidence).unwrap();
    let entries = wt::own_trash_entries(&trash);
    let mut said: Vec<_> = entries.iter().map(|(_, entry)| (entry.name.as_str(), entry.task.as_deref(), entry.title.as_deref(), entry.files)).collect();
    said.sort();
    assert_eq!(said, [("c1", None, Some("Summer menu"), true), ("tree", None, Some("Summer menu"), false)]);

    // As an older build wrote it: neither field.
    let card = trash.join(&entries.iter().find(|(_, entry)| entry.files).unwrap().1.id).join("entry.json");
    let mut old: Value = serde_json::from_slice(&std::fs::read(&card).unwrap()).unwrap();
    let fields = old.as_object_mut().unwrap();
    assert!(fields.remove("title").is_some() && fields.remove("files").is_some());
    std::fs::write(&card, old.to_string()).unwrap();
    let (db, reports) = (app.ctx.db.clone(), at.0.join("reports"));
    let listed = tokio::task::spawn_blocking(move || gate::listed_own_trash(&db, &trash, &wt::OwnTrashClock::default(), &reports)).await.unwrap();
    assert!(listed.iter().any(|folder| folder.name == "c1" && folder.files && folder.title.is_none()), "{listed:?}");
}

/// Runs the named case again in a process whose environment has no Trash: the answer is read
/// there. `Some`: this is that process, with its own `TOPICS_HOME`.
fn without_a_trash(at: &Scratch, case: &str) -> Option<PathBuf> {
    const CHILD: &str = "TOPICS_TEST_WITHOUT_TRASH";
    if std::env::var_os(CHILD).is_some() {
        return std::env::var_os("TOPICS_HOME").map(PathBuf::from);
    }
    let ran = Command::new(std::env::current_exe().unwrap())
        .args([&format!("wire::worktrees::tests::{case}"), "--exact", "--nocapture"])
        .envs([(CHILD, "1"), ("TOPICS_E2E", "1"), ("TOPICS_TEST_BOOT_TIMER_MS", "300")])
        .env("TOPICS_HOME", at.0.join("topics-home"))
        .output()
        .unwrap();
    let said = [ran.stdout, ran.stderr].map(|out| String::from_utf8_lossy(&out).into_owned()).concat();
    assert!(ran.status.success() && said.contains("1 passed"), "{said}");
    None
}

/// The work of `card_in_a_past_root` is on origin: nothing else holds its folder.
fn publish(at: &Scratch) {
    git_in(&at.0, &["init", "-q", "--bare", "-b", "main", "origin.git"]);
    git_in(&at.0.join("repo"), &["remote", "add", "origin", at.0.join("origin.git").to_str().unwrap()]);
    git_in(&at.0.join("repo"), &["push", "-q", "origin", "main"]);
}

/// The close of a card tries at 1, 11 and 46 seconds: a shorter wait would call the last
/// one a fault.
async fn in_time(done: impl Fn() -> bool) -> bool {
    let until = std::time::Instant::now() + std::time::Duration::from_secs(90);
    while !done() && std::time::Instant::now() < until {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    done()
}

/// Windows, or a Linux nobody sits at: the folder of a closed card goes to Topics' own
/// Trash, and the cleanup's round takes it away for good after seven days.
///
/// @covers WORKTREE-09
#[tokio::test(flavor = "multi_thread")]
async fn where_there_is_no_trash_a_closed_cards_folder_goes_to_topics_own_for_seven_days() {
    let at = Scratch::new("own-trash");
    let Some(home) = without_a_trash(&at, "where_there_is_no_trash_a_closed_cards_folder_goes_to_topics_own_for_seven_days") else { return };
    let app = app(&at);
    card_in_a_past_root(&at, &app);
    publish(&at);
    crate::wire::dispatcher::start(&app);
    let (tree, trash, reports) = (at.0.join("root/demo/tree"), home.join("removed-folders"), gate::report_dir());
    // Past the day in which a new installation only tells.
    wt::mark_announced(&reports, 0, 0, topics_server_core::js::now_ms() - 48 * HOUR).unwrap();
    let (old, young) = (entry_of(&trash, "aaaaaa", 8), entry_of(&trash, "bbbbbb", 6));
    // Half an hour short of the end of a hold of the clock: the next round ends it.
    let note = json!({ "version": 1, "at": topics_server_core::js::now_ms() - HOUR / 2, "held": 24 * HOUR - HOUR / 2 });
    std::fs::write(trash.join("last-round.json"), note.to_string()).unwrap();
    timers::arm(&app, false, &reports);

    card_closed(&app, "t1");
    let moved = || std::fs::read_dir(&trash).ok().and_then(|entries| entries.flatten().map(|e| e.path()).find(|e| e.join("folder/.git").exists()));
    in_time(|| moved().is_some()).await;
    let notes = Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false))
        .and_then(|db| db.query_row("SELECT GROUP_CONCAT(content) FROM task_comments WHERE task_id = 't1'", [], |r| r.get::<_, Option<String>>(0)));
    let entry = moved().unwrap_or_else(|| panic!("the folder is not in Topics' own Trash, still in its place: {}, the card says {notes:?}", tree.exists()));
    assert!(!tree.exists());
    let card: Value = serde_json::from_slice(&std::fs::read(entry.join("entry.json")).unwrap()).unwrap();
    assert_eq!((card["task"].as_str(), card["branch"].as_str()), (Some("t1"), Some("work")), "{card}");

    // The round of the same timer: what is there since eight days goes, since six stays.
    assert!(in_time(|| !old.exists()).await, "eight days later it is still there");
    assert!(young.join("folder").exists() && entry.exists());
}

/// @covers WORKTREE-09
#[tokio::test(flavor = "multi_thread")]
async fn the_switch_off_file_holds_topics_own_trash_and_list_does_not() {
    let at = Scratch::new("own-trash-off");
    let Some(home) = without_a_trash(&at, "the_switch_off_file_holds_topics_own_trash_and_list_does_not") else { return };
    let app = app(&at);
    sql(&app, "INSERT INTO app_settings (id, worktree_gc_mode) VALUES (1, 'list') ON CONFLICT(id) DO UPDATE SET worktree_gc_mode = 'list';");
    let (trash, reports) = (home.join("removed-folders"), gate::report_dir());
    let old = entry_of(&trash, "aaaaaa", 8);
    no_hold(&trash);
    let off = reports.join("disabled");
    std::fs::create_dir_all(&reports).unwrap();
    std::fs::write(&off, "").unwrap();
    let db = app.ctx.db.clone();
    tokio::task::spawn_blocking(move || {
        let clock = wt::OwnTrashClock::default();
        gate::empty_own_trash(&db, &trash, &clock, &reports);
        assert!(old.exists(), "switched off");
        std::fs::remove_file(&off).unwrap();
        gate::empty_own_trash(&db, &trash, &clock, &reports);
        assert!(!old.exists(), "`list` does not stop it");
    })
    .await
    .unwrap();
}

/// A card closes while a real process works in its folder: the folder stays, and goes to
/// Topics' own Trash at an attempt after the process is over.
///
/// @covers WORKTREE-09
#[tokio::test(flavor = "multi_thread")]
async fn a_closed_cards_folder_somebody_works_in_stays_until_they_are_done() {
    let at = Scratch::new("own-trash-inside");
    let Some(home) = without_a_trash(&at, "a_closed_cards_folder_somebody_works_in_stays_until_they_are_done") else { return };
    let app = app(&at);
    card_in_a_past_root(&at, &app);
    publish(&at);
    crate::wire::dispatcher::start(&app);
    let (tree, trash) = (at.0.join("root/demo/tree"), home.join("removed-folders"));
    // Past the day in which a new installation only tells: until then a closed card removes nothing.
    wt::mark_announced(&gate::report_dir(), 0, 0, topics_server_core::js::now_ms() - 48 * HOUR).unwrap();
    // Two minutes of nothing, with the folder as its current directory.
    let (program, args): (&str, &[&str]) = if cfg!(windows) { ("ping", &["-n", "120", "127.0.0.1"]) } else { ("sleep", &["120"]) };
    let mut worker = Command::new(program).args(args).current_dir(&tree).stdout(std::process::Stdio::null()).spawn().unwrap();

    let neighbours = host::Neighbours::new(&app);
    let waits = wt::CloseWaits { attempts: vec![std::time::Duration::from_millis(500); 120], ..wt::CloseWaits::default() };
    let (collector, checkouts) = (Arc::new(collector::Collector(neighbours.clone())), Arc::new(host::Checkouts(neighbours)));
    wt::CardCloser::new(collector, checkouts, app.ctx.db.clone(), app.ctx.data_dir.clone(), waits).close("t1");
    let report = gate::report_dir().join("cleanup-last-card-close.json");
    let said = || std::fs::read_to_string(&report).unwrap_or_default();
    // "processo": both the reason of a system that reads the processes and of one that refuses the rename.
    let refused = in_time(|| said().contains("processo")).await;
    let stayed = tree.join(".git").exists() && wt::own_trash_entries(&trash).is_empty();
    // Stopped before any assertion: it must not outlive a case that fails.
    let _ = worker.kill();
    let _ = worker.wait();
    assert!(refused, "no attempt said why the folder stays: {}", said());
    assert!(stayed, "the folder went while somebody was working in it");

    assert!(in_time(|| !tree.exists()).await, "the process is over and the folder is still there: {}", said());
    assert!(in_time(|| !wt::own_trash_entries(&trash).is_empty()).await);
    assert_eq!(wt::own_trash_entries(&trash)[0].1.task.as_deref(), Some("t1"));
}

/// A request through the router of the server, from its owner on this computer.
async fn through_the_router(app: &Arc<App>, method: &str, path: &str) -> (u16, Value) {
    let mut request = axum::http::Request::builder().method(method).uri(path).header("host", "localhost").body(Body::empty()).unwrap();
    let address = std::net::IpAddr::from([127, 0, 0, 1]);
    request.extensions_mut().insert(topics_server_core::Caller { role: Some(Role::Owner), address, via_tunnel: false, ..topics_server_core::Caller::unknown() });
    let response = tower::ServiceExt::oneshot(app.router().with_state(app.ctx.clone()), request).await.unwrap();
    let status = response.status().as_u16();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

/// @covers WORKTREE-09
#[tokio::test(flavor = "multi_thread")]
async fn the_owner_sees_what_topics_own_trash_holds_and_puts_a_folder_back() {
    let at = Scratch::new("own-trash-routes");
    let Some(home) = without_a_trash(&at, "the_owner_sees_what_topics_own_trash_holds_and_puts_a_folder_back") else { return };
    let app = app(&at);
    let (plain, trash) = (at.0.join("was-here"), home.join("removed-folders"));
    std::fs::create_dir_all(&plain).unwrap();
    std::fs::write(plain.join("f.txt"), "mine").unwrap();
    gate::own_trash_door(&app.ctx.db, trash.clone())(&plain).unwrap();
    let id = wt::own_trash_entries(&trash)[0].1.id.clone();

    let (status, body) = through_the_router(&app, "GET", "/api/removed-folders").await;
    let shown = &body["folders"][0];
    assert_eq!((status, shown["id"].as_str(), shown["from"].as_str()), (200, Some(&*id), plain.to_str()), "{body}");
    assert!(shown["at"].is_string() && shown["keptBecause"].is_null(), "{body}");
    // Just put in: the first hold of an installation does not touch its date.
    assert!(shown["deletedAt"].is_string() && shown["keptBy"].is_null() && shown["holdHours"].is_null(), "{body}");
    assert_eq!((body["own"].as_bool(), shown["title"].is_null(), shown["files"].as_bool()), (Some(true), true, Some(false)), "{body}");

    let url = format!("/api/removed-folders/{id}/restore");
    std::fs::create_dir(&plain).unwrap();
    let (status, body) = through_the_router(&app, "POST", &url).await;
    assert_eq!(status, 409, "{body}");
    std::fs::remove_dir(&plain).unwrap();
    let (status, body) = through_the_router(&app, "POST", &url).await;
    assert_eq!((status, body["ok"].as_bool(), body["path"].as_str()), (200, Some(true), plain.to_str()), "{body}");
    assert_eq!(body["outOfGit"], false, "it never was a checkout: {body}");
    // What every gate of the server asks before it stops, runs or renames anything.
    assert!(gate::given_back(&plain).is_some_and(|why| why.contains("l'ha ripresa una persona")));
    assert_eq!(std::fs::read_to_string(plain.join("f.txt")).unwrap(), "mine");
    assert_eq!(through_the_router(&app, "POST", &url).await.0, 404);

    // A checkout whose project is gone comes back all the same, and the answer says what it lost.
    let lost = at.0.join("lost");
    std::fs::create_dir_all(&lost).unwrap();
    std::fs::write(lost.join(".git"), "gitdir: /gone/.git/worktrees/lost\n").unwrap();
    assert_eq!(gate::given_back(&lost), None);
    gate::own_trash_door(&app.ctx.db, trash.clone())(&lost).unwrap();
    let url = format!("/api/removed-folders/{}/restore", wt::own_trash_entries(&trash)[0].1.id);
    let (status, body) = through_the_router(&app, "POST", &url).await;
    assert_eq!((status, body["outOfGit"].as_bool()), (200, Some(true)), "{body}");
}

/// The timer takes up the evidence folder of every closed card again: not one a person
/// has just taken back.
///
/// @covers WORKTREE-09
#[tokio::test(flavor = "multi_thread")]
async fn an_evidence_folder_given_back_is_left_where_it_is_by_the_round() {
    let at = Scratch::new("own-trash-given-back");
    let Some(home) = without_a_trash(&at, "an_evidence_folder_given_back_is_left_where_it_is_by_the_round") else { return };
    let app = app(&at);
    sql(&app, "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('t1','p','x','done','x','x');");
    crate::wire::dispatcher::start(&app);
    let (evidence, trash) = (app.ctx.data_dir.join("media/card-evidence/t1"), home.join("removed-folders"));
    std::fs::create_dir_all(&evidence).unwrap();
    std::fs::write(evidence.join("shot.png"), "mine").unwrap();
    // Past the day in which a new installation only tells.
    wt::mark_announced(&gate::report_dir(), 0, 0, topics_server_core::js::now_ms() - 48 * HOUR).unwrap();
    gate::own_trash_door(&app.ctx.db, trash.clone())(&evidence).unwrap();
    let id = wt::own_trash_entries(&trash)[0].1.id.clone();
    wt::restore_own_trash(&trash, &id, topics_server_core::js::now_ms()).unwrap();

    let neighbours = host::Neighbours::new(&app);
    let waits = wt::CloseWaits { attempts: vec![std::time::Duration::ZERO], ..wt::CloseWaits::default() };
    let (collector, checkouts) = (Arc::new(collector::Collector(neighbours.clone())), Arc::new(host::Checkouts(neighbours)));
    let closer = wt::CardCloser::new(collector, checkouts, app.ctx.db.clone(), app.ctx.data_dir.clone(), waits);
    closer.close_leftovers();
    let said = || {
        let db = Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
        db.query_row("SELECT content FROM task_comments WHERE task_id = 't1'", [], |r| r.get::<_, String>(0)).unwrap_or_default()
    };
    // The card says so: the round did ask, and was refused.
    assert!(in_time(|| said().contains("l'ha ripresa una persona")).await, "{}", said());
    assert_eq!(std::fs::read_to_string(evidence.join("shot.png")).unwrap(), "mine");
    assert!(wt::own_trash_entries(&trash).is_empty());
}
