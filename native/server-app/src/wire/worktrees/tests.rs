use std::process::Command;

use topics_server_core::Db;
use topics_server_worktrees::ports::{CleanupPorts, GcWorktree, NoteKind};
use topics_server_worktrees::api::{sweep_worktrees, Mode};

use super::*;

const TOKEN: &str = "0123456789abcdef0123456789abcdef";

/// A folder of its own, removed when dropped.
struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("wt-wire-{name}-{}", std::process::id()));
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

fn database(at: &Scratch) -> Db {
    let path = at.0.join("t.db");
    let c = Connection::open(&path).unwrap();
    c.execute_batch(
        "PRAGMA journal_mode = WAL;
         CREATE TABLE schema_migrations (version INTEGER, name TEXT, applied_at TEXT);
         CREATE TABLE projects (id TEXT PRIMARY KEY, slug TEXT, path TEXT, parent_id TEXT, updated_at TEXT);
         CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT, payload_version INTEGER, server_seq INTEGER, updated_at TEXT);
         INSERT INTO projects (id, slug, path) VALUES ('p', 'demo', '/nowhere');",
    )
    .unwrap();
    c.execute_batch(include_str!("../../../../../server/db/migrations/017-worktrees.sql")).unwrap();
    c.execute_batch("ALTER TABLE worktrees ADD COLUMN source TEXT; ALTER TABLE worktrees ADD COLUMN session_ref TEXT;").unwrap();
    Db::new(Some(path), ["*".to_string()])
}

async fn add_row(db: &Db, id: &str, name: &str, path: &Path, source: Option<&str>) {
    let (id, name, path, source) = (id.to_owned(), name.to_owned(), path.to_string_lossy().into_owned(), source.map(str::to_owned));
    db.write(move |c| {
        c.execute(
            "INSERT INTO worktrees (id, project_id, name, mode, abs_path, status, created_at, updated_at, source)
             VALUES (?, 'p', ?, 'reuse', ?, 'ready', 't', 't', ?)",
            rusqlite::params![id, name, path, source],
        )
    })
    .await
    .unwrap();
}

/// A store on a bare database, with no neighbours.
fn store_on(db: &Db) -> Store {
    store_at(db, "/nowhere/worktrees")
}

fn store_at(db: &Db, root: &str) -> Store {
    Store {
        db: db.clone(),
        env: Arc::new(topics_server_projects::Env {
            home: "/nowhere".into(),
            topics_home: "/nowhere/.topics".into(),
            worktrees_dir: Some(root.into()),
            state_dir: "/nowhere/state".into(),
        }),
        app: std::sync::Weak::new(),
        runtime: tokio::runtime::Handle::current(),
        publish: Arc::new(|_| {}),
    }
}

async fn call(db: &Db, method: &str, path: &str, auth: bool, body: Value) -> (u16, Value, Vec<Value>) {
    let manager = Arc::new(Manager::new(Box::new(store_on(db))));
    call_on(&manager, &store_on(db), method, path, auth, body).await
}

async fn call_on(manager: &Arc<Manager>, store: &Store, method: &str, path: &str, auth: bool, body: Value) -> (u16, Value, Vec<Value>) {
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
        manager: manager.clone(),
        store: Arc::new(store.clone()),
    };
    let (response, frames) = answer(&asked).await;
    let status = response.status().as_u16();
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap(), frames)
}

#[tokio::test(flavor = "multi_thread")]
async fn placement_of_a_project_by_slug() {
    let at = Scratch::new("placement");
    let db = database(&at);
    let (status, body, _) = call(&db, "GET", "/api/worktrees/placement?project=nobody", true, Value::Null).await;
    assert_eq!((status, body), (404, json!({ "error": "no such project" })));
    db.write(|c| {
        c.execute("INSERT INTO projects (id, slug, path) VALUES ('pl', 'pl-slug', '/nowhere/repo')", [])
    })
    .await
    .unwrap();
    let (status, body, _) = call(&db, "GET", "/api/worktrees/placement?project=pl-slug", true, Value::Null).await;
    assert_eq!((status, body), (200, json!({ "root": "/nowhere/worktrees", "slug": "pl-slug", "projectId": "pl", "repo": "/nowhere/repo" })));
}

#[tokio::test(flavor = "multi_thread")]
async fn rename_and_refusals() {
    let at = Scratch::new("rename");
    let db = database(&at);
    add_row(&db, "a", "first", &at.0.join("a"), None).await;
    add_row(&db, "b", "second", &at.0.join("b"), None).await;
    let (status, body, frames) = call(&db, "PATCH", "/api/worktrees/a", false, json!({ "name": "renamed" })).await;
    assert_eq!((status, body["name"].as_str(), body["source"].as_str()), (200, Some("renamed"), Some("topics")));
    assert_eq!(frames[0]["type"], "worktree:updated");
    assert_eq!(call(&db, "PATCH", "/api/worktrees/a", false, json!({ "name": "Not A Name" })).await.0, 400);
    assert_eq!(call(&db, "PATCH", "/api/worktrees/a", false, json!({})).await.0, 400);
    assert_eq!(call(&db, "PATCH", "/api/worktrees/zz", false, json!({ "name": "x" })).await.0, 404);
    assert_eq!(call(&db, "PATCH", "/api/worktrees/b", false, json!({ "name": "renamed" })).await.0, 500);
    assert_eq!(call(&db, "DELETE", "/api/worktrees/zz", false, Value::Null).await.0, 404);
    // Outside every root of Topics: only the row is forgotten.
    std::fs::create_dir(at.0.join("a")).unwrap();
    let (status, body, frames) = call(&db, "DELETE", "/api/worktrees/a", false, Value::Null).await;
    assert_eq!((status, body), (200, json!({ "ok": true })));
    assert_eq!(frames, [json!({ "type": "worktree:deleted", "worktree": { "id": "a" }, "payload_version": 1 })]);
    assert!(at.0.join("a").exists());
    let (status, body, _) = call(&db, "POST", "/api/worktrees", false, json!({ "mode": "branch" })).await;
    assert_eq!((status, body["error"].as_str()), (400, Some("project_id required")));
    let good = json!({ "project_id": "p", "mode": "branch", "base_ref": "main" });
    let (status, body, _) = call(&db, "POST", "/api/worktrees", false, good).await;
    assert_eq!((status, body["error"].as_str()), (400, Some("Project path is not a git repository: /nowhere")));
    let (status, body, _) = call(&db, "POST", "/api/worktrees/relocate", false, json!({ "path": "relative", "action": "adopt" })).await;
    assert_eq!((status, body["error"].as_str()), (400, Some("path must be an absolute path")));
}

#[tokio::test(flavor = "multi_thread")]
async fn unregister_forgets_only_a_gone_folder_of_another_tool() {
    let at = Scratch::new("unregister");
    let db = database(&at);
    let root = at.0.join("root");
    let folder = root.join("demo/theirs");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::create_dir_all(root.join(".topics-owned/demo")).unwrap();
    std::fs::write(root.join(".topics-worktree-root"), "{}").unwrap();
    let marker = root.join(".topics-owned/demo/theirs");
    std::fs::write(&marker, "{}").unwrap();
    add_row(&db, "t", "theirs", &folder, Some("codex")).await;
    add_row(&db, "o", "ours", &at.0.join("gone-ours"), None).await;
    let ask = json!({ "path": folder });
    let store = store_at(&db, &root.to_string_lossy());
    let manager = Arc::new(Manager::new(Box::new(store.clone())));

    let url = "/api/worktrees/unregister";
    assert_eq!(call_on(&manager, &store, "POST", url, false, ask.clone()).await.0, 401);
    assert_eq!(call_on(&manager, &store, "POST", url, true, ask.clone()).await.0, 409);
    assert_eq!(call_on(&manager, &store, "POST", url, true, json!({ "path": at.0.join("gone-ours") })).await.0, 409);
    std::fs::remove_dir(&folder).unwrap();
    let (status, body, frames) = call_on(&manager, &store, "POST", url, true, ask.clone()).await;
    assert_eq!((status, body), (200, json!({ "removed": true, "id": "t" })));
    assert_eq!(frames[0], json!({ "type": "worktree:deleted", "worktree": { "id": "t" }, "payload_version": 1 }));
    assert!(!marker.exists());
    assert_eq!(call_on(&manager, &store, "POST", url, true, ask).await.1, json!({ "removed": false, "id": null }));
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

fn git_in(dir: &Path, args: &[&str]) {
    let out = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false"])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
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

#[tokio::test(flavor = "multi_thread")]
async fn the_collectors_notes_and_the_branch_stamp_reach_the_card() {
    let at = Scratch::new("notes");
    let app = app(&at);
    let file = topics_server_db::database_file_path(&app.ctx.data_dir, false);
    let db = Connection::open(&file).unwrap();
    db.execute_batch("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('t1','p','x','review','x','x');").unwrap();
    let host = Host::new(&app.services.get::<Store>(), &app.services.get::<Manager>());
    host.note_on_task("t1", "kept: unsaved work", NoteKind::ServiceOnce);
    host.note_on_task("t1", "kept: unsaved work", NoteKind::ServiceOnce);
    host.stamp_delivery_branch("t1", "topics/work").unwrap();
    let notes: (i64, String, String) =
        db.query_row("SELECT COUNT(*), author, kind FROM task_comments WHERE task_id = 't1'", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
    assert_eq!(notes, (1, "system".into(), "service".into()));
    let branch: String = db.query_row("SELECT delivery_branch FROM tasks WHERE id = 't1'", [], |r| r.get(0)).unwrap();
    assert_eq!(branch, "topics/work");
    // The card is not parked while its folder cannot be removed.
    let wt = GcWorktree { id: "w".into(), project_id: "p".into(), abs_path: "/nowhere".into(), branch_name: None, mode: Mode::Branch, source: None, created_at_ms: None };
    assert_eq!(host.abandon("t1", &wt, "idle"), Err("not wired: server-worktrees::archive_branch_ref".into()));
    assert!(!host.can_abandon() && !host.can_unbind());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pass_over_these_ports_removes_nothing_and_the_facts_are_real() {
    let at = Scratch::new("sweep");
    let repo = at.0.join("repo");
    std::fs::create_dir(&repo).unwrap();
    git_in(&repo, &["init", "-q", "-b", "main"]);
    git_in(&repo, &["commit", "-q", "--allow-empty", "-m", "first"]);
    let tree = at.0.join("tree");
    git_in(&repo, &["worktree", "add", "-q", "-b", "work", tree.to_str().unwrap()]);
    std::fs::write(tree.join("unsaved.txt"), "work").unwrap();
    let store = Arc::new(store_on(&database(&at)));
    let host = Host::new(&store, &Arc::new(Manager::new(Box::new(Store::clone(&store)))));
    let wt = GcWorktree {
        id: "w".into(),
        project_id: "p".into(),
        abs_path: tree.to_string_lossy().into_owned(),
        branch_name: Some("work".into()),
        mode: Mode::Branch,
        source: None,
        created_at_ms: None,
    };
    let summary = sweep_worktrees(&host, std::slice::from_ref(&wt), js::now_ms());
    assert_eq!((summary.kept, summary.reaped, summary.freed), (1, 0, 0));
    assert_eq!(std::fs::read_to_string(tree.join("unsaved.txt")).unwrap(), "work");

    assert_eq!(host.real_dirt(&wt.abs_path).unwrap().paths, ["unsaved.txt"]);
    assert!(!host.locked_by_others(&wt));
    git_in(&repo, &["worktree", "lock", "--reason", "topics:work", tree.to_str().unwrap()]);
    assert!(!host.locked_by_others(&wt));
    git_in(&repo, &["worktree", "unlock", tree.to_str().unwrap()]);
    git_in(&repo, &["worktree", "lock", "--reason", "someone", tree.to_str().unwrap()]);
    assert!(host.locked_by_others(&wt));
    // No tables to read the card from: an error, which keeps the worktree.
    assert!(host.resolve_task("w").is_err());
}

/// Waits for the row to leave `pending`.
async fn settled(store: &Store, id: &str) -> Worktree {
    for _ in 0..600 {
        let row = store.worktree(id).unwrap().unwrap();
        if row.status != "pending" {
            return row;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("the worktree stayed pending");
}

fn has_branch(repo: &Path, name: &str) -> bool {
    Command::new("git").args(["rev-parse", "-q", "--verify", &format!("refs/heads/{name}")]).current_dir(repo).output().unwrap().status.success()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_worktree_is_made_protected_and_removed_through_the_routes() {
    let at = Scratch::new("life");
    let (repo, root) = (at.0.join("repo"), at.0.join("root"));
    std::fs::create_dir(&repo).unwrap();
    git_in(&repo, &["init", "-q", "-b", "main"]);
    git_in(&repo, &["commit", "-q", "--allow-empty", "-m", "first"]);
    let db = database(&at);
    let path = repo.to_string_lossy().into_owned();
    db.write(move |c| c.execute("UPDATE projects SET path = ? WHERE id = 'p'", [path])).await.unwrap();
    db.write(|c| c.execute("INSERT INTO ui_state (key, value, server_seq) VALUES ('w', '{\"keep\":1,\"openWorktreeIds\":[\"x\"]}', 7)", [])).await.unwrap();
    let store = store_at(&db, &root.to_string_lossy());
    let manager = Arc::new(Manager::new(Box::new(store.clone())));

    let ask = |name: &str| json!({ "project_id": "p", "mode": "branch", "base_ref": "main", "name": name });
    let (status, body, _) = call_on(&manager, &store, "POST", "/api/worktrees", false, ask("held")).await;
    assert_eq!((status, body["status"].as_str(), body["branchName"].as_str()), (202, Some("pending"), Some("topics/held")));
    assert_eq!(body["sessionRef"], Value::Null);
    let id = body["id"].as_str().unwrap().to_owned();
    let row = settled(&store, &id).await;
    assert_eq!(row.status, "ready", "{:?}", row.error_message);
    let tree = root.join("demo/held");
    assert!(tree.join(".git").is_file() && root.join(".topics-owned/demo/held").is_file());

    let lock = repo.join(".git/worktrees/held/locked");
    assert!(std::fs::read_to_string(&lock).unwrap().starts_with("topics:"));

    // Automatic: uncommitted work holds the folder, the branch and the row.
    std::fs::write(tree.join("unsaved.txt"), "work").unwrap();
    let kept = tokio::task::block_in_place(|| manager.delete(&id, DeleteOptions::default()));
    assert!(matches!(kept, Err(LifecycleError::Failed { ref message, .. }) if message.contains("uncommitted")), "{kept:?}");
    assert!(tree.join("unsaved.txt").exists() && has_branch(&repo, "topics/held"));

    // A lock of somebody else holds it even against a person's delete. As in Bun, the refused
    // delete above has already lifted the one of Topics.
    assert!(!lock.exists());
    git_in(&repo, &["worktree", "lock", "--reason", "someone", tree.to_str().unwrap()]);
    let url = format!("/api/worktrees/{id}");
    let (status, body, frames) = call_on(&manager, &store, "DELETE", &url, false, Value::Null).await;
    assert_eq!(status, 409, "{body}");
    assert!(frames.is_empty() && tree.join("unsaved.txt").exists() && store.worktree(&id).unwrap().is_some());
    git_in(&repo, &["worktree", "unlock", tree.to_str().unwrap()]);

    let uses = id.clone();
    db.write(move |c| c.execute("UPDATE ui_state SET value = ?", [json!({ "openWorktreeIds": [uses, "x"], "activeWorktreeId": uses }).to_string()])).await.unwrap();
    let (status, body, frames) = call_on(&manager, &store, "DELETE", &url, false, Value::Null).await;
    assert_eq!((status, body), (200, json!({ "ok": true })));
    assert_eq!((&frames[0]["value"], &frames[0]["server_seq"]), (&json!({ "openWorktreeIds": ["x"] }), &json!(8)));
    assert_eq!(frames[1]["type"], "worktree:deleted");
    assert!(!tree.exists() && !has_branch(&repo, "topics/held") && !root.join(".topics-owned/demo/held").exists());

    // Automatic, clean, with a commit nowhere else: the branch goes, its tip is kept.
    let (_, body, _) = call_on(&manager, &store, "POST", "/api/worktrees", false, ask("done")).await;
    let id = body["id"].as_str().unwrap().to_owned();
    assert_eq!(settled(&store, &id).await.status, "ready");
    git_in(&root.join("demo/done"), &["commit", "-q", "--allow-empty", "-m", "only here"]);
    assert_eq!(tokio::task::block_in_place(|| manager.delete(&id, DeleteOptions::default())), Ok(true));
    let refs = Command::new("git").args(["for-each-ref", "--format=%(subject)", "refs/topics/archive/custody"]).current_dir(&repo).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&refs.stdout).trim(), "only here");
    assert!(!has_branch(&repo, "topics/done"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_row_above_other_worktrees_is_never_removed() {
    let at = Scratch::new("above");
    let root = at.0.join("root");
    let theirs = root.join("demo/theirs");
    std::fs::create_dir_all(&theirs).unwrap();
    std::fs::write(theirs.join("work.txt"), "work").unwrap();
    let db = database(&at);
    add_row(&db, "slug", "slug", &root.join("demo"), None).await;
    add_row(&db, "root", "root", &root, None).await;
    add_row(&db, "t", "theirs", &theirs, None).await;
    let store = store_at(&db, &root.to_string_lossy());
    let manager = Arc::new(Manager::new(Box::new(store.clone())));
    for id in ["slug", "root"] {
        assert_eq!(call_on(&manager, &store, "DELETE", &format!("/api/worktrees/{id}"), false, Value::Null).await.0, 409);
    }
    assert!(theirs.join("work.txt").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pass_by_hand_keeps_what_nobody_can_judge_and_says_why() {
    let at = Scratch::new("pass");
    let app = app(&at);
    let db = Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
    db.execute_batch(
        "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p','p','p','/nowhere','x','x');
         INSERT INTO worktrees (id, project_id, name, mode, abs_path, status, created_at, updated_at) VALUES ('w','p','w','detached','/nowhere/w','ready','x','x');",
    )
    .unwrap();
    let (manager, store) = (app.services.get::<Manager>(), app.services.get::<Store>());
    let (status, body, _) = call_on(&manager, &store, "POST", "/api/worktrees/gc", false, Value::Null).await;
    assert_eq!((status, &body["ok"], &body["summary"]["kept"], &body["summary"]["reaped"]), (200, &json!(true), &json!(1), &json!(0)));
    assert!(body["summary"]["keptReasons"].to_string().contains("not wired: server-chat::ExternalSessionsService"), "{body}");
}
