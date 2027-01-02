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

/// A channel chat lives archived, out of the sidebar, while people write in it.
#[tokio::test(flavor = "multi_thread")]
async fn a_pull_request_wait_outlives_the_archive_of_a_chat_still_written_in() {
    use topics_server_review::ports::ci::{Chats, Wake};
    let folder = Folder::new();
    let app = app(&folder);
    let rows = "INSERT INTO topics (id, name, slug, session_key, archived, created_at, updated_at)
            VALUES ('d', 'd', 'd', 'topic:channel', 1, 'x', 'x'), ('o', 'o', 'o', 'topic:over', 1, 'x', 'x');
        INSERT INTO retirements (kind, ref_id, retired_at, reason)
            VALUES ('topic', 'd', '2026-11-03T00:00:00.000Z', 'archive'), ('topic', 'o', '2026-11-03T00:00:00.000Z', 'archive');
        INSERT INTO messages (id, session_key, role, content, timestamp)
            VALUES ('m', 'topic:channel', 'user', 'x', '2027-01-01T00:00:00.000Z'), ('n', 'topic:over', 'user', 'x', '2026-11-01T00:00:00.000Z');";
    app.ctx.db.write(move |db| db.execute_batch(rows)).await.expect("rows");
    let review = app.services.get::<crate::wire::review::ReviewHost>();
    for (chat, open) in [("topic:channel", true), ("topic:over", false), ("topic:nobody", false)] {
        assert_eq!(super::pr_waits::open_in(&app.ctx.db, chat), open, "{chat}");
        assert_eq!(Chats::is_open(&*review, chat).await, open, "{chat}");
        let woken = Chats::wake(&*review, "w", chat, Some("x")).await;
        assert_eq!(woken != Ok(Wake::Gone), open, "{chat}: {woken:?}");
    }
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

/// The agent's delivery through its own route, on a real repo and worktree.
///
/// @covers KANBAN-165
#[tokio::test(flavor = "multi_thread")]
async fn a_delivery_of_no_work_goes_back_to_the_queue_and_then_stops() {
    let folder = Folder::new();
    let app = app(&folder);
    let (repo, origin, tree) = (folder.0.join("repo"), folder.0.join("origin.git"), folder.0.join("tree"));
    std::fs::create_dir_all(&repo).expect("repo");
    let git = |at: &std::path::Path, args: &[&str]| {
        let out = std::process::Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"]).args(args).current_dir(at).output().expect("git");
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    };
    git(&repo, &["init", "-q", "-b", "main"]);
    git(&repo, &["commit", "-q", "--allow-empty", "-m", "one"]);
    git(&repo, &["init", "-q", "--bare", "-b", "main", &origin.to_string_lossy()]);
    git(&repo, &["remote", "add", "origin", &origin.to_string_lossy()]);
    git(&repo, &["push", "-q", "-u", "origin", "main"]);
    git(&repo, &["worktree", "add", "-q", "-b", "topics/card", &tree.to_string_lossy()]);
    let rows = format!(
        "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p1','r','r','{repo}','x','x');
         INSERT INTO worktrees (id, project_id, name, branch_name, mode, abs_path, status, created_at, updated_at) VALUES ('w1','p1','one','topics/card','branch','{tree}','ready','x','x');
         INSERT INTO topics (id, name, slug, session_key, project_path, worktree_id, created_at, updated_at) VALUES ('abcdef12-0000','chat','chat','topic:abcdef12','{repo}','w1','x','x');
         INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES ('t1','{board}','a','in_progress','abcdef12-0000','x','x');",
        repo = repo.display(),
        tree = tree.display(),
        board = topics_server_tasks::pure::board_base::project_id_for_path(&repo.to_string_lossy())
    );
    app.ctx.db.write(move |db| db.execute_batch(&rows)).await.expect("rows");
    let api = app.services.get::<TasksApi>();
    let db = app.ctx.db.clone();
    tokio::task::spawn_blocking(move || {
        let deliver = |summary: &str| {
            let reply = api
                .handle(&Request {
                    method: "PATCH".into(),
                    path: "/api/sessions/topic:abcdef12/tasks/t1".into(),
                    query: Vec::new(),
                    headers: Vec::new(),
                    body: json!({ "status": "review", "summary": summary }).to_string().into_bytes(),
                    identity: None,
                })
                .expect("a route")
                .reply;
            let body: Value = serde_json::from_slice(&reply.body).unwrap_or(Value::Null);
            (reply.status, body["code"].as_str().unwrap_or("").to_string(), body.to_string())
        };
        let card = || {
            db.read_blocking(|db| db.query_row("SELECT status, dispatch_state, assigned_topic_id FROM tasks WHERE id = 't1'", [], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?))))
                .expect("card")
        };
        // The next claim of the queue, as far as this gate reads it.
        let claim = || {
            db.write_blocking(|db| db.execute_batch("UPDATE tasks SET status = 'in_progress', dispatch_state = 'working', assigned_topic_id = 'abcdef12-0000' WHERE id = 't1'"))
                .expect("claim");
        };
        // A real delivery, as the card quotes it.
        let not_done = "**Cosa e perché** Il lavoro per far consumare meno lo strumento di lettura non è stato fatto: non è cambiato niente, e la card va rimessa in coda."; // allow-italian: a real delivery

        for round in 1..=2 {
            let (status, code, body) = deliver(not_done);
            assert_eq!((status, code.as_str()), (409, "review_work_not_done"), "round {round}: {body}");
            assert_eq!(card(), ("todo".to_string(), Some("queued".to_string()), None), "round {round}");
            // The same turn insisting changes nothing.
            assert_eq!(deliver(not_done).1, "review_work_not_done");
            assert_eq!(card().0, "todo");
            claim();
        }
        let (status, _, body) = deliver(not_done);
        assert_eq!(status, 409, "{body}");
        assert_eq!(card(), ("backlog".to_string(), Some("failed".to_string()), None));
        let said: String = db
            .read_blocking(|db| db.query_row("SELECT content FROM task_comments WHERE task_id = 't1' AND content LIKE 'Consegne senza lavoro finite%'", [], |r| r.get(0)))
            .expect("the stop is said on the card");
        assert!(said.contains("non riparte da sola"), "{said}");

        // An analysis with no commit is a delivery like any other.
        claim();
        let (status, _, body) = deliver("**Cosa e perché** Analisi: nessun codice, il rapporto è nel thread.\n**Rischio e come si annulla** nessuno.\n**Decisione** nessuna.");
        assert_eq!((status, card().0.as_str()), (200, "review"), "{body}");

        // A branch that holds a commit has something to read, whatever it says.
        claim();
        git(&tree, &["commit", "-q", "--allow-empty", "-m", "two"]);
        assert_eq!(deliver(not_done).1, "");
        assert_eq!(card().0, "review");
    })
    .await
    .expect("done");
}
