use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_tasks_api::{Request, TasksApi};

use super::{call, Env};
use crate::App;

struct Folder(std::path::PathBuf);

impl Folder {
    fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let path = std::env::temp_dir().join(format!("wire-host-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
        std::fs::create_dir_all(&path).expect("temp folder");
        let real = std::fs::canonicalize(path).expect("temp folder");
        // Windows answers with a `\\?\` path, which git does not take.
        Self(real.to_string_lossy().trim_start_matches(r"\\?\").into())
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn app(folder: &Folder) -> Arc<App> {
    let data = folder.0.join("data");
    let options = topics_server_db::OpenOptions {
        data_dir: data.clone(),
        migrations: topics_server_db::MigrationSource::Embedded,
        retired: false,
        fenced: false,
    };
    drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).expect("database"));
    let file = topics_server_db::database_file_path(&data, false);
    let bun = topics_server_core::Bun::new(1, "test");
    let ctx = topics_server_core::Ctx {
        db: topics_server_core::Db::new(Some(file), [topics_server_core::SOLE_WRITER.to_string()]),
        home: folder.0.join("home"),
        data_dir: data,
        caller: topics_server_core::Caller::unknown(),
        events: topics_server_core::Events::new(bun.clone()),
        bun,
    };
    App::build(ctx, folder.0.clone(), 1)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pull_request_wait_is_refused_in_the_words_of_bun() {
    let folder = Folder::new();
    let app = app(&folder);
    // A chat bound to a project folder, so that it has a board.
    let project = folder.0.join("project");
    std::fs::create_dir_all(&project).expect("project folder");
    let at = project.to_string_lossy().into_owned();
    app.ctx
        .db
        .write(move |db| {
            db.execute(
                "INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES ('abcdef12-0000', 'chat', 'chat', 'topic:abcdef12', ?, '2026-01-01', '2026-01-01')",
                [at],
            )
        })
        .await
        .expect("chat row");
    let api = app.services.get::<TasksApi>();
    let reply = tokio::task::spawn_blocking(move || {
        api.handle(&Request {
            method: "POST".into(),
            path: "/api/sessions/topic:abcdef12/pr-waits".into(),
            query: Vec::new(),
            headers: Vec::new(),
            body: json!({ "repo": "nope", "number": 1, "until": "merged" }).to_string().into_bytes(),
            identity: None,
        })
    })
    .await
    .expect("handled")
    .expect("a route")
    .reply;
    let body: Value = serde_json::from_slice(&reply.body).expect("json");
    assert_eq!((reply.status, body["error"].as_str()), (400, Some("'repo' must be owner/name")));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_doors_answer_what_their_neighbours_hold() {
    let folder = Folder::new();
    let env = Env { app: app(&folder) };
    tokio::task::spawn_blocking(move || {
        let ask = |name: &str, args: &[Value]| call(&env, name, args).expect("a port of this group").map_err(|e| e.message);
        for door in ["preparePreview", "taskReleasedDeliverySafe", "taskBranchStatus"] {
            assert_eq!(ask("host_has", &[json!(door)]), Ok(json!(true)), "{door}");
        }
        assert_eq!(ask("task_branch_status", &[json!("none")]), Ok(Value::Null));
        assert_eq!(ask("task_released_delivery_safe", &[json!("none"), json!("none"), Value::Null]), Ok(json!(false)));
        assert_eq!(ask("delete_task_worktree", &[json!("none")]), Ok(json!(false)));
        assert_eq!(ask("landing_status", &[json!("none")]), Ok(Value::Null));
        assert_eq!(ask("landing_pending", &[json!("none")]), Ok(json!(0)));
        assert_eq!(ask("teardown_preview", &[json!("none")]), Ok(Value::Null));
        let delivery = json!({ "hook_event_name": "task-deliver" });
        assert_eq!(ask("hooks_task_deliver", &[delivery, json!(1000)]), Ok(json!({ "ok": true })));
    })
    .await
    .expect("ports");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_empty_branch_on_a_board_without_a_repo_does_not_block_the_delivery() {
    let folder = Folder::new();
    let app = app(&folder);
    app.ctx
        .db
        .write(|db| {
            db.execute_batch(
                "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES
                   ('empty', 'no-repo', 'a', 'in_progress', '2026-01-01', '2026-01-01'),
                   ('worked', 'no-repo', 'b', 'in_progress', '2026-01-01', '2026-01-01'),
                   ('unmeasured', 'no-repo', 'c', 'in_progress', '2026-01-01', '2026-01-01');
                 INSERT INTO task_attempts (id, task_id, idx, worktree_id, state, files_changed, created_at) VALUES
                   ('a1', 'empty', 1, 'gone-1', 'failed', 0, '2026-01-01'),
                   ('a2', 'worked', 1, 'gone-2', 'delivered', 2, '2026-01-01'),
                   ('a3', 'unmeasured', 1, 'gone-3', 'failed', NULL, '2026-01-01');",
            )
        })
        .await
        .expect("cards");
    let env = Env { app };
    tokio::task::spawn_blocking(move || {
        let safe = |task: &str| call(&env, "task_released_delivery_safe", &[json!(task), json!("no-repo"), Value::Null]).expect("a port of this group").map_err(|e| e.message);
        assert_eq!(safe("empty"), Ok(json!(true)));
        assert_eq!(safe("worked"), Ok(json!(false)));
        assert_eq!(safe("unmeasured"), Ok(json!(false)));
    })
    .await
    .expect("ports");
}

/// Stopping a card at work closes its attempt and aborts its turn; a card with
/// nothing live is left alone.
#[tokio::test(flavor = "multi_thread")]
async fn a_live_card_is_cut_and_its_attempt_closed() {
    let folder = Folder::new();
    let env = Env { app: app(&folder) };
    env.app
        .ctx
        .db
        .write(|db| {
            db.execute_batch(
                "INSERT INTO tasks (id, project_id, text, status, dispatch_state, created_at, updated_at) VALUES ('live', 'p', 'work', 'in_progress', 'working', 'x', 'x'), ('idle', 'p', 'rest', 'todo', NULL, 'x', 'x');
                 INSERT INTO task_attempts (id, task_id, idx, state, created_at) VALUES ('a1', 'live', 0, 'running', 'x');",
            )
        })
        .await
        .expect("cards");
    tokio::task::spawn_blocking(move || {
        let cut = |id: &str, state: Value| {
            let task = json!({ "id": id, "dispatchState": state });
            call(&env, "cut_live_turn", &[task, json!("stopped by the person"), json!("user-stop")]).expect("a port of this group").map_err(|e| e.message)
        };
        assert_eq!(cut("idle", Value::Null), Ok(json!(false)));
        assert_eq!(cut("live", json!("working")), Ok(json!(true)));
        let row = env.app.ctx.db.read_blocking(|db| db.query_row("SELECT state, error FROM task_attempts WHERE id = 'a1'", [], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))));
        assert_eq!(row.expect("attempt"), ("failed".to_string(), "stopped by the person".to_string()));
    })
    .await
    .expect("ports");
}

/// Bun: `del` with `toTrash`. A folder the Trash refuses stays, with its row.
#[tokio::test(flavor = "multi_thread")]
async fn the_worktree_of_a_card_goes_to_the_trash_or_stays() {
    let folder = Folder::new();
    let env = Env { app: app(&folder) };
    let (repo, trees, bin) = (folder.0.join("repo"), folder.0.join("trees"), folder.0.join("bin"));
    for dir in [&repo, &trees, &bin] {
        std::fs::create_dir_all(dir).expect("folder");
    }
    let git = |args: &[&str]| {
        let out = std::process::Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"]).args(args).current_dir(&repo).output().expect("git");
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).into_owned()
    };
    git(&["init", "-q", "-b", "main"]);
    git(&["commit", "-q", "--allow-empty", "-m", "one"]);
    // The setting is refused under the temp folder; the variable is not.
    std::env::set_var("TOPICS_WORKTREES_DIR", &trees);
    let tree = trees.join("r/one");
    git(&["worktree", "add", "-q", "-b", "topics/card", &tree.to_string_lossy()]);
    let rows = format!(
        "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p1','r','r','{}','x','x');
         INSERT INTO worktrees (id, project_id, name, branch_name, mode, abs_path, status, created_at, updated_at) VALUES ('w1','p1','one','topics/card','branch','{}','ready','x','x');
         INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('t1','p','a','done','x','x');
         INSERT INTO task_attempts (id, task_id, idx, worktree_id, state, created_at) VALUES ('a1','t1',0,'w1','done','x');",
        repo.display(),
        tree.display()
    );
    env.app.ctx.db.write(move |db| db.execute_batch(&rows)).await.expect("rows");
    let moved = bin.join("one");
    let (at, into) = (tree.clone(), moved.clone());
    tokio::task::spawn_blocking(move || {
        let no: topics_server_worktrees::api::TrashDoor = Arc::new(|_| Err("full".into()));
        let refused = super::card::delete_through(&env, "t1", Some(no)).expect_err("refused");
        assert_eq!((refused.message.as_str(), at.exists()), ("Cestino: full", true));
        let yes: topics_server_worktrees::api::TrashDoor = Arc::new(move |path| std::fs::rename(path, &into).map_err(|e| e.to_string()));
        assert_eq!(super::card::delete_through(&env, "t1", Some(yes)).expect("moved"), json!(true));
        assert!(!at.exists());
    })
    .await
    .expect("done");
    assert!(moved.join(".git").exists());
    assert_eq!(git(&["branch", "--list", "topics/card"]), "");
}
