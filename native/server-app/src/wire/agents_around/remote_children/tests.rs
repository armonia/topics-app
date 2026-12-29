//! The life of a child on a node, on the server as it is built: real git, real
//! database, and nodes that are small HTTP servers answering the node routes.

use std::path::{Path, PathBuf};

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path as Segments, Query, State as Shared};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use topics_server_core::{Bun, Caller, Ctx, Db, Events, SOLE_WRITER};
use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};
use topics_server_metering::machine::node_token::write_node_token;
use topics_server_shared::server::turn_ceiling::{turn_ceiling_defaults, TurnCeiling, TurnCeilingHost};
use topics_server_shared::server::turn_ceiling_door::TurnDoor;
use topics_server_subagents::{Answer, Call, Verb};

use super::*;

const TOKEN: &str = "tttttttttttttttttttttttttttttttt";
const PARENT: &str = "topic:parent";

/// What a node answers, and what it was asked.
#[derive(Default)]
struct Node {
    refuse: Option<&'static str>,
    status: &'static str,
    dispatch: Option<&'static str>,
    comments: Vec<Value>,
    usage: Value,
    bundle: Option<Vec<u8>>,
    delivery_branch: Option<String>,
    runs: Vec<Value>,
    reads: u32,
    fetches: u32,
    cancelled: Vec<String>,
    /// The node answers and does not know the run.
    forgot: bool,
}

struct Json(Value);

impl IntoResponse for Json {
    fn into_response(self) -> Response {
        ([(header::CONTENT_TYPE, "application/json")], self.0.to_string()).into_response()
    }
}

type Fake = Arc<Mutex<Node>>;

fn paired(headers: &HeaderMap) -> bool {
    headers.get(header::COOKIE).and_then(|c| c.to_str().ok()).is_some_and(|c| c.contains(&format!("topics_device={TOKEN}")))
}

async fn create(Shared(node): Shared<Fake>, headers: HeaderMap, body: Bytes) -> Response {
    let mut node = lock(&node);
    if !paired(&headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if let Some(why) = node.refuse {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": why }))).into_response();
    }
    node.runs.push(serde_json::from_slice(&body).expect("a JSON run"));
    Json(json!({ "runId": format!("run-{}", node.runs.len()) })).into_response()
}

/// The comments at or after `since`, as a paired Topics answers.
async fn report(Shared(node): Shared<Fake>, Query(query): Query<HashMap<String, String>>) -> Response {
    let mut node = lock(&node);
    if node.forgot {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "run not found", "code": "not_found" }))).into_response();
    }
    node.reads += 1;
    let since = query.get("since").map_or("", String::as_str);
    let comments: Vec<&Value> = node.comments.iter().filter(|c| c["createdAt"].as_str().is_some_and(|at| at >= since)).collect();
    Json(json!({
        "status": node.status, "dispatchState": node.dispatch, "dispatchError": null, "comments": comments,
        "deliveryBranch": node.delivery_branch, "usage": node.usage,
    }))
    .into_response()
}

async fn bundle(Shared(node): Shared<Fake>) -> Response {
    let mut node = lock(&node);
    node.fetches += 1;
    match &node.bundle {
        Some(bytes) => ([(header::CONTENT_TYPE, "application/octet-stream")], bytes.clone()).into_response(),
        None => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn cancel(Shared(node): Shared<Fake>, Segments(id): Segments<String>, headers: HeaderMap) -> Response {
    if !paired(&headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    lock(&node).cancelled.push(id);
    Json(json!({ "ok": true })).into_response()
}

async fn catalog() -> Json {
    let models = ["claude-haiku-4-5", "claude-haiku-5-5", "claude-opus-5"];
    Json(json!({ "providers": [{ "name": "topics", "status": "ready", "models": models }] }))
}

async fn node() -> (Fake, String) {
    let fake: Fake = Arc::new(Mutex::new(Node { status: "in_progress", ..Default::default() }));
    let router = Router::new()
        .route("/api/nodes/runs", post(create))
        .route("/api/nodes/runs/{id}", get(report).delete(cancel))
        .route("/api/nodes/runs/{id}/bundle", get(bundle))
        .route("/api/providers/snapshot", get(catalog))
        .layer(DefaultBodyLimit::disable())
        .with_state(fake.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let url = format!("http://{}", listener.local_addr().expect("address"));
    tokio::spawn(async move { axum::serve(listener, router).await });
    (fake, url)
}

fn git(dir: &Path, args: &[&str]) -> String {
    let who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"];
    let done = std::process::Command::new("git").arg("-C").arg(dir).args(who).args(args).output().expect("git");
    assert!(done.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&done.stderr));
    String::from_utf8_lossy(&done.stdout).trim().to_string()
}

struct World {
    app: Arc<App>,
    base: PathBuf,
    repo: PathBuf,
}

impl Drop for World {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.base);
    }
}

/// The server over the database of `base`, as at a start. No timer runs: the
/// tests look when they want to.
fn boot(base: &Path) -> Arc<App> {
    let data = base.join("data");
    let options = OpenOptions { data_dir: data.clone(), migrations: MigrationSource::default(), retired: false, fenced: false };
    let database = Database::open(&options, &SystemEnv).expect("schema");
    let path = database.opened().path.clone();
    database.close(&SystemEnv).expect("close");
    let bun = Bun::new(1, "test");
    let ctx = Ctx {
        db: Db::new(Some(path), [SOLE_WRITER.to_string()]),
        home: base.to_path_buf(),
        data_dir: data,
        caller: Caller::unknown(),
        events: Events::new(bun.clone()),
        bun,
    };
    let app = App::build(ctx, base.join("root"), 1);
    // The load of the machine that runs the tests decides nothing here.
    app.services.swap(Arc::new(TurnDoor::new(None, base.join("held-turns.json"))));
    crate::wire::native_agent::start(&app);
    app
}

async fn world(name: &str) -> World {
    // Not under the temp folder: a child that works there never leaves this machine.
    let base = std::env::current_exe().expect("exe").parent().expect("folder").join(format!("remote-children-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(base.join("root")).expect("folder");
    let (origin, repo) = (base.join("origin.git"), base.join("repo"));
    std::fs::create_dir_all(&origin).expect("folder");
    git(&origin, &["init", "-q", "--bare", "-b", "main"]);
    std::fs::create_dir_all(&repo).expect("folder");
    git(&repo, &["init", "-q", "-b", "main"]);
    git(&repo, &["remote", "add", "origin", &origin.to_string_lossy()]);
    std::fs::write(repo.join("a.txt"), "base\n").expect("file");
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-q", "-m", "base"]);
    git(&repo, &["push", "-q", "origin", "main"]);
    let app = boot(&base);
    app.ctx
        .db
        .write(|c| c.execute("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('parent','p','p','topic:parent','x','x')", []))
        .await
        .expect("parent chat");
    World { app, base, repo }
}

impl World {
    /// Pairs a node; the first one paired is the first one asked.
    async fn pair(&self, id: &'static str, slots: i64) -> Fake {
        let (fake, url) = node().await;
        self.pair_at(id, slots, url).await;
        fake
    }

    async fn pair_at(&self, id: &'static str, slots: i64, url: String) {
        let road = NodeRoad::of(&self.app).expect("the machines area");
        write_node_token(&road.state_dir().to_string_lossy(), id, TOKEN).expect("token");
        let insert = "INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, status, last_heartbeat_at, last_seen_at, created_at, updated_at, base_url, slots)
            VALUES (?1, ?1, ?1, 'x', 'linux', '1', 'online', 9999999999 - (SELECT COUNT(*) FROM machines), 1, 1, 1, ?2, ?3)";
        self.app.ctx.db.write(move |c| c.execute(insert, topics_server_core::rusqlite::params![id, url, slots])).await.expect("machine");
    }

    async fn ask(&self, verb: Verb, agent: &str, query: &[(&str, String)], body: Value) -> Answer {
        let query = query.iter().map(|(k, v)| (k.to_string(), v.clone())).collect();
        let call = Call { verb, parent_key: PARENT.into(), agent_id: agent.into(), query, body: Some(body), authorized: true, sender: None };
        self.app.services.get::<Subagents>().answer(call).await
    }

    async fn spawn(&self, extra: Value) -> Answer {
        let mut body = json!({ "prompt": "refactor a.txt", "name": "far", "cwd": self.repo.to_string_lossy() });
        body.as_object_mut().expect("object").extend(extra.as_object().expect("object").clone());
        self.ask(Verb::Spawn, "", &[], body).await
    }

    /// A child on a node, by its id.
    async fn child(&self) -> String {
        let answer = self.spawn(json!({ "machine": "node" })).await;
        assert_eq!(answer.status, 200, "{}", answer.body);
        answer.body["agentId"].as_str().expect("id").to_string()
    }

    async fn row(&self, id: &str) -> SubagentRow {
        let id = id.to_string();
        native_row(self.app.ctx.db.read(move |c| Ok(rows::get_subagent(c, &id))).await.expect("read").expect("row"))
    }

    async fn look(&self) {
        look_at(&self.app).await;
    }

    async fn count(&self, sql: &'static str) -> i64 {
        self.app.ctx.db.read(move |c| c.query_row(sql, [], |r| r.get(0))).await.expect("count")
    }

    /// The node's own checkout: a commit on the branch the run was given, delivered under `branch`.
    fn work_on_the_node(&self, fake: &Fake, branch: &str) {
        let node = self.base.join(format!("node-{branch}"));
        git(&self.base, &["clone", "-q", &self.base.join("origin.git").to_string_lossy(), &node.to_string_lossy()]);
        let sent = lock(fake).runs.last().expect("a run").clone();
        let file = node.join("sent.bundle");
        std::fs::write(&file, decoded(&sent)).expect("bundle");
        let base = sent["baseBranch"].as_str().expect("branch");
        git(&node, &["fetch", "-q", &file.to_string_lossy(), &format!("refs/heads/{base}:refs/heads/{branch}")]);
        git(&node, &["checkout", "-q", branch]);
        // A follow-up finds the earlier run's line already there, and adds its own.
        let earlier = std::fs::read_to_string(node.join("b.txt")).unwrap_or_default();
        std::fs::write(node.join("b.txt"), format!("{earlier}from the child\n")).expect("file");
        git(&node, &["add", "b.txt"]);
        git(&node, &["commit", "-q", "-m", "child work"]);
        let out = node.join("out.bundle");
        git(&node, &["bundle", "create", "-q", &out.to_string_lossy(), &format!("refs/heads/{branch}")]);
        let mut fake = lock(fake);
        fake.bundle = Some(std::fs::read(&out).expect("bundle"));
        fake.delivery_branch = Some(branch.to_string());
        fake.status = "review";
        fake.comments = vec![
            json!({ "id": "c-", "author": "agent:x", "kind": "comment", "content": "started", "createdAt": "2026-01-01T00:00:00.000Z" }),
            json!({ "id": "c0", "author": "agent:x", "kind": "comment", "content": "at work", "createdAt": "2026-01-01T00:00:00.500Z" }),
            json!({ "id": "c1", "author": "agent:x", "kind": "comment", "content": "the table", "createdAt": "2026-01-01T00:00:01.000Z" }),
            json!({ "id": "c2", "author": "agent:x", "kind": "delivery", "content": "the summary, shall I go on?", "createdAt": "2026-01-01T00:00:02.000Z" }),
            json!({ "id": "c3", "author": "system", "kind": "service", "content": "no preview", "createdAt": "2026-01-01T00:00:03.000Z" }),
        ];
    }
}

async fn look_at(app: &Arc<App>) {
    for settled in look(&app.services.get::<Children>().0).await {
        settled.await.expect("settle");
    }
}

fn decoded(run: &Value) -> Vec<u8> {
    let text = run["branchBundle"].as_str().expect("bundle");
    let value = |b: u8| "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".bytes().position(|c| c == b);
    let (mut out, mut held, mut bits) = (Vec::new(), 0u32, 0);
    for v in text.bytes().map_while(value) {
        held = (held << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((held >> bits) as u8);
        }
    }
    out
}

fn said(answer: &Answer) -> &str {
    answer.body["error"].as_str().unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_child_starts_on_the_paired_node_with_the_parents_work() {
    let w = world("starts").await;
    let pc = w.pair("pc-starts", 1).await;
    // Uncommitted, and never added: the child starts from it too.
    std::fs::write(w.repo.join("draft.txt"), "draft\n").expect("file");
    let answer = w.spawn(json!({ "model": "haiku", "effort": "low" })).await;
    assert_eq!(answer.status, 200, "{}", answer.body);
    let id = answer.body["agentId"].as_str().expect("id").to_string();
    let branch = format!("topics-child-{id}");
    for (key, value) in [("branch", json!(branch)), ("runtime", json!("topics")), ("name", json!("far")), ("notify", json!("chat")), ("runInBackground", json!(true)), ("cwd", json!(w.repo.to_string_lossy()))] {
        assert_eq!(answer.body[key], value, "{key}");
    }

    let run = lock(&pc).runs[0].clone();
    let text = run["text"].as_str().expect("text");
    assert!(text.contains("refactor a.txt") && text.contains("reads only your card comments"), "{text}");
    // The alias is the newest of the node's own list.
    assert_eq!((run["model"].as_str(), run["effort"].as_str()), (Some("claude-haiku-5-5"), Some("low")));
    assert_eq!((run["baseBranch"].as_str(), run["description"].as_str(), run["originTaskId"].as_str()), (Some(branch.as_str()), Some("far"), Some(id.as_str())));
    assert_eq!(run["originUrl"], w.base.join("origin.git").to_string_lossy().as_ref());
    let file = w.base.join("sent.bundle");
    std::fs::write(&file, decoded(&run)).expect("bundle");
    git(&w.repo, &["fetch", "-q", &file.to_string_lossy(), &format!("refs/heads/{branch}:refs/checked/sent")]);
    assert_eq!(git(&w.repo, &["show", "refs/checked/sent:draft.txt"]), "draft");
    // The parent's checkout is left as it was.
    assert_eq!(git(&w.repo, &["status", "--porcelain"]), "?? draft.txt");
    assert_eq!(git(&w.repo, &["branch", "--format=%(refname:short)"]), "main");

    let row = w.row(&id).await;
    assert_eq!((row.remote_machine_id.as_deref(), row.remote_run_id.as_deref(), row.state.as_str()), (Some("pc-starts"), Some("run-1"), "running"));
    assert_eq!((row.model.as_deref(), row.branch.as_deref(), row.prompt_snippet.as_deref()), (Some("haiku"), Some(branch.as_str()), Some("refactor a.txt")));
    let listed = w.ask(Verb::List, "", &[], Value::Null).await;
    assert_eq!((listed.body["agents"][0]["machine"].as_str(), listed.body["agents"][0]["state"].as_str()), (Some("pc-starts"), Some("running")));

    // Its only seat is taken.
    let full = w.spawn(json!({ "machine": "node" })).await;
    assert_eq!((full.status, said(&full)), (502, "Failed to start sub-agent on a node: machine \"node\" cannot be honoured: no node is online (no paired node with a free seat)"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_second_node_takes_what_the_first_refuses_and_when_all_do_the_reason_is_said() {
    let w = world("refuses").await;
    let (first, second) = (w.pair("pc-one", 2).await, w.pair("pc-two", 2).await);
    lock(&first).refuse = Some("no_such_repo");
    let id = w.child().await;
    assert_eq!(w.row(&id).await.remote_machine_id.as_deref(), Some("pc-two"));
    assert_eq!((lock(&first).runs.len(), lock(&second).runs.len()), (0, 1));

    lock(&second).refuse = Some("disk full");
    let refused = w.spawn(json!({ "machine": "node" })).await;
    assert_eq!(refused.status, 502);
    assert!(said(&refused).contains("machine \"node\" cannot be honoured: pc-one refused the run: ") && said(&refused).contains("no_such_repo"), "{}", refused.body);
    assert!(said(&refused).contains("; pc-two refused the run: ") && said(&refused).contains("disk full"), "{}", refused.body);

    // Nobody asked for a node: the child goes on to start here, where the only
    // answer of this bare server is that its engine is off.
    let here = w.spawn(json!({})).await;
    assert_eq!(here.status, 503, "{}", here.body);
    assert!(said(&here).contains("the Topics engine is not available"), "{}", here.body);
    assert_eq!(w.count("SELECT COUNT(*) FROM subagents").await, 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_belongs_to_this_machine_is_never_asked_of_a_node() {
    let w = world("stays").await;
    let pc = w.pair("pc-stays", 8).await;
    for extra in [
        json!({ "prompt": "open the page in the browser" }),
        json!({ "prompt": "read http://127.0.0.1:3333/api/health" }),
        json!({ "machine": "local" }),
        json!({ "runtime": "foo", "machine": "node" }),
        json!({ "isolation": "worktree" }),
    ] {
        assert_ne!(w.spawn(extra.clone()).await.status, 200, "{extra}");
    }
    let gh = w.spawn(json!({ "machine": "node", "prompt": "tell me on WhatsApp what `gh pr checks` says" })).await;
    assert!(gh.status == 502 && said(&gh).contains("(the prompt says \"gh pr\")"), "{}", gh.body);
    assert!(lock(&pc).runs.is_empty());
    // An explicit node wins over a bare mention.
    assert_eq!(w.spawn(json!({ "machine": "node", "prompt": "document the ~/.claude layout" })).await.status, 200);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_burst_takes_no_more_seats_than_the_node_has() {
    let w = world("burst").await;
    let pc = w.pair("pc-burst", 2).await;
    // Both looked while a seat was free: only one gets the last.
    let children = w.app.services.get::<Children>();
    let launch = || Launch {
        state: children.0.clone(),
        app: w.app.clone(),
        road: NodeRoad::of(&w.app).expect("road"),
        only: None,
        prefer: None,
        parent_session_key: PARENT.into(),
        held: Mutex::default(),
    };
    let (one, two, three) = (launch(), launch(), launch());
    assert!(one.hold_seat("pc-burst"));
    assert!(two.pick_node(&[]).is_some() && three.pick_node(&[]).is_some());
    assert_eq!((two.hold_seat("pc-burst"), three.hold_seat("pc-burst")), (true, false));
    drop((one, two, three));
    let ask = || w.spawn(json!({ "machine": "node" }));
    let (a, b, c, d, e, f) = tokio::join!(ask(), ask(), ask(), ask(), ask(), ask());
    let started = [a, b, c, d, e, f].iter().filter(|a| a.status == 200).count();
    assert_eq!((started, lock(&pc).runs.len()), (2, 2));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_end_on_the_node_brings_the_branch_home_and_reaches_the_parent_once() {
    let w = world("ends").await;
    let pc = w.pair("pc-ends", 2).await;
    let id = w.child().await;
    let early = |id: &str, text: &str, at: &str| json!({ "id": id, "author": "agent:x", "kind": "comment", "content": text, "createdAt": at });
    lock(&pc).comments = vec![early("c-", "started", "2026-01-01T00:00:00.000Z"), early("c0", "at work", "2026-01-01T00:00:00.500Z")];
    let first = w.ask(Verb::Read, &id, &[], Value::Null).await;
    assert_eq!(first.body["events"], json!([{ "type": "assistant", "text": "started" }, { "type": "assistant", "text": "at work" }]));
    w.look().await;
    assert_eq!(w.row(&id).await.state, "running");

    w.work_on_the_node(&pc, "delivered-elsewhere");
    lock(&pc).usage = json!({ "tokens": 100, "cacheReadTokens": 10, "costCents": 7 });
    // A chat nobody may wake gets the result as a row, with no model to call; a
    // question does not wait for a quiet stretch.
    crate::wire::chat_around::start(&w.app);
    w.app.ctx.db.write(|c| c.execute("UPDATE topics SET archived = 1", [])).await.expect("archived");
    // The read asks only what is new: the parent still gets the whole answer.
    let since = [("since", first.body["nextOffset"].to_string())];
    let read = w.ask(Verb::Read, &id, &since, Value::Null).await;
    // The watch and one more read meet on a child that is over.
    assert_eq!(read.body["events"], json!([{ "type": "assistant", "text": "the table" }, { "type": "assistant", "text": "the summary, shall I go on?" }]));
    tokio::join!(w.look(), w.ask(Verb::Read, &id, &since, Value::Null));
    let row = w.row(&id).await;
    assert_eq!((row.state.as_str(), row.turns_reported), ("retired", 1));
    let branch = row.branch.expect("branch");
    assert_eq!(git(&w.repo, &["show", &format!("{branch}:b.txt")]), "from the child");
    assert_eq!(lock(&pc).cancelled, ["run-1"]);
    assert_eq!(w.count("SELECT SUM(cents) FROM subagent_remote_spend").await, 7);

    // One card in the parent's chat, with the whole answer and the branch, and nothing owed.
    let told = |app: &Arc<App>| {
        let sql = "SELECT COUNT(*) FROM messages WHERE session_key = 'topic:parent' AND (content LIKE '%the table%' OR blocks LIKE '%the table%')";
        app.ctx.db.read_blocking(|c| c.query_row(sql, [], |r| r.get::<_, i64>(0))).expect("count")
    };
    for _ in 0..500 {
        if told(&w.app) > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(told(&w.app), 1);
    let blocks: String = w.app.ctx.db.read(|c| c.query_row("SELECT blocks FROM messages WHERE session_key = 'topic:parent'", [], |r| r.get(0))).await.expect("card");
    assert!(blocks.contains("started") && blocks.contains("the table") && blocks.contains("the summary") && !blocks.contains("no preview") && blocks.contains(&branch), "{blocks}");
    const OWED: &str = "SELECT COUNT(*) FROM subagents WHERE pending_results IS NOT NULL";
    for _ in 0..100 {
        if w.count(OWED).await == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(w.count(OWED).await, 0);

    // A new server over the same rows: nothing to settle, no second card.
    let next = boot(&w.base);
    crate::wire::chat_around::start(&next);
    let reads = lock(&pc).reads;
    look_at(&next).await;
    next.services.get::<Subagents>().boot_child_sweep();
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(told(&next), 1);
    let pc = lock(&pc);
    assert_eq!((pc.reads, pc.cancelled.len()), (reads, 1));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stop_cancels_the_run_on_the_node_and_its_end_is_no_news() {
    let w = world("stops").await;
    let pc = w.pair("pc-stops", 2).await;
    let id = w.child().await;
    let branch = w.row(&id).await.branch;
    let sent = w.ask(Verb::Send, &id, &[], json!({ "input": "more" })).await;
    assert_eq!(sent.status, 409);
    let stopped = w.ask(Verb::Stop, &id, &[], json!({})).await;
    assert_eq!((stopped.status, stopped.body), (200, json!({ "ok": true, "branch": branch })));
    assert_eq!(lock(&pc).cancelled, ["run-1"]);
    w.work_on_the_node(&pc, "too-late");
    w.look().await;
    w.ask(Verb::Read, &id, &[], Value::Null).await;
    assert_eq!(w.row(&id).await.state, "stopped");
    assert_eq!(w.count("SELECT COUNT(*) FROM subagents WHERE pending_results IS NOT NULL").await, 0);
    assert_eq!(lock(&pc).fetches, 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_run_that_fails_or_goes_silent_ends_as_lost_with_its_reason() {
    let w = world("lost").await;
    let pc = w.pair("pc-lost", 8).await;
    let reason = |id: &str| {
        let id = id.to_string();
        let owed = w.app.ctx.db.read_blocking(move |c| Ok(rows::get_subagent(c, &id).map(|r| r.state))).expect("read");
        owed.unwrap_or_default()
    };
    // The bundle does not arrive: the work is still on the node, so it is tried again.
    let id = w.child().await;
    lock(&pc).status = "review";
    w.look().await;
    assert_eq!(reason(&id), "running");
    for _ in 1..SETTLE_TRIES {
        assert_eq!(reason(&id), "running");
        w.look().await;
    }
    assert_eq!((reason(&id).as_str(), lock(&pc).fetches), ("lost", SETTLE_TRIES));
    assert!(lock(&pc).cancelled.is_empty());

    // The node parked the run itself.
    {
        let mut pc = lock(&pc);
        (pc.status, pc.dispatch) = ("backlog", Some("blocked"));
    }
    let id = w.child().await;
    w.look().await;
    assert_eq!(reason(&id), "lost");

    // A node that does not answer: a short silence is normal, a long one is not.
    lock(&pc).status = "in_progress";
    let id = w.child().await;
    w.app.ctx.db.write(|c| c.execute("UPDATE machines SET base_url = 'http://127.0.0.1:9' WHERE id = 'pc-lost'", [])).await.expect("moved");
    w.look().await;
    assert_eq!(reason(&id), "running");
    for settled in look(&Children::new(&w.app, 0).0).await {
        settled.await.expect("settle");
    }
    assert_eq!(reason(&id), "lost");
    assert!(unreachable_detail("pc", 7 * 60_000, "boom", "r1").starts_with("the node pc has not answered for 7 min: boom"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chat_past_its_ceiling_starts_nothing_on_a_node_until_it_is_raised() {
    let w = world("ceiling").await;
    let pc = w.pair("pc-ceiling", 8).await;
    let caps = "INSERT INTO app_settings (id, subagent_cap_unit, subagent_parent_cap) VALUES (1, 'currency', 5) ON CONFLICT(id) DO UPDATE SET subagent_cap_unit = 'currency', subagent_parent_cap = 5";
    w.app.ctx.db.write(move |c| c.execute(caps, [])).await.expect("caps");
    let id = w.child().await;
    lock(&pc).usage = json!({ "tokens": 200000, "cacheReadTokens": 1000000, "costCents": 900 });
    w.look().await;
    let over = w.spawn(json!({ "machine": "node" })).await;
    assert_eq!(over.status, 429, "{}", over.body);
    assert!(said(&over).contains("per parent chat in 24 hours"), "{}", over.body);
    assert_eq!(lock(&pc).runs.len(), 1);
    // The refusal points at raise_cap: the id of a child on a node works too.
    let raised = w.ask(Verb::Send, &id, &[], json!({ "input": "go on", "raiseCap": true })).await;
    assert_eq!(raised.body, json!({ "ok": true, "sent": 0, "raised": true }));
    assert_eq!(w.spawn(json!({ "machine": "node" })).await.status, 200);
}

/// A machine whose one place is taken.
struct Taken;

impl TurnCeilingHost for Taken {
    fn now_ms(&self) -> i64 {
        js::now_ms()
    }
    fn active_sessions(&self) -> Vec<String> {
        vec!["someone".into()]
    }
    fn load_per_core(&self) -> Option<f64> {
        None
    }
}

fn full_machine(w: &World) -> Arc<TurnCeiling> {
    let mut config = turn_ceiling_defaults(1, Some("1"));
    config.poll_ms = 3_600_000;
    let ceiling = Arc::new(TurnCeiling::new(Arc::new(Taken), config));
    w.app.services.swap(Arc::new(TurnDoor::new(Some(ceiling.clone()), w.base.join("held-turns.json"))));
    ceiling
}

/// @covers SUBAGENT-42
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_child_this_machine_cannot_start_leaves_for_a_node_unless_its_mandate_ties_it_here() {
    let w = world("blocked").await;
    let pc = w.pair("pc-blocked", 4).await;
    full_machine(&w);
    // A checkout inside the server's own folder, which alone keeps a child here.
    let own = w.base.join("root/repo");
    git(&w.base, &["clone", "-q", &w.base.join("origin.git").to_string_lossy(), &own.to_string_lossy()]);
    let cwd = own.to_string_lossy();
    let answer = w.spawn(json!({ "cwd": cwd, "prompt": "refactor a.txt" })).await;
    assert_eq!(answer.status, 200, "{}", answer.body);
    assert_eq!(answer.body["machine"], "pc-blocked", "{}", answer.body);
    // A service of this machine: it stays, and here the engine is off.
    let tied = w.spawn(json!({ "cwd": cwd, "prompt": "read port 3333" })).await;
    assert_eq!(tied.status, 503, "{}", tied.body);
    // Asked for this machine: never moved.
    assert_eq!(w.spawn(json!({ "cwd": cwd, "machine": "local" })).await.status, 503);
    assert_eq!(lock(&pc).runs.len(), 1);
    // A forbidden browser holds nothing; one the mandate asks for does.
    let ask = |prompt: &'static str| w.spawn(json!({ "cwd": cwd, "prompt": prompt }));
    assert_eq!(ask("refactor a.txt, never open the browser").await.status, 200);
    // Kept here, where a machine short of memory says 429 before the missing engine says 503.
    assert_ne!(ask("look at the page in the browser pane").await.status, 200);
    // Headless work waits for a node that says it has the browsers for it.
    assert_ne!(ask("run a headless browser over a.txt").await.status, 200);
    assert_eq!(lock(&pc).runs.len(), 2);
    let road = NodeRoad::of(&w.app).expect("the machines area");
    let caps = json!({ "os": "linux", "tools": ["git", PLAYWRIGHT_BROWSERS_TOOL], "secrets": [] });
    let said = topics_server_fleet::machine::store::Reported { capabilities: serde_json::from_value(caps).ok(), ..Default::default() };
    road.store().record_reported("pc-blocked", said).await.expect("reported");
    assert_eq!(ask("run a headless browser over a.txt").await.status, 200);
    assert_eq!(lock(&pc).runs.len(), 3);
}

/// @covers SUBAGENT-42
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_child_in_line_moves_to_a_node_and_opens_no_turn_here() {
    let w = world("in-line").await;
    let pc = w.pair("pc-line", 1).await;
    let ceiling = full_machine(&w);
    w.app
        .ctx
        .db
        .write(|c| {
            c.execute_batch(
                "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('kid','k','k','topic:kid','x','x');
                 INSERT INTO subagents (id, parent_session_key, name, cwd, state, turns_reported, created_at, runtime, session_key, queued_prompt)
                 VALUES ('c1','topic:parent','near','/nowhere','running',0,'x','topics','topic:kid','refactor a.txt');",
            )?;
            Ok(())
        })
        .await
        .expect("child");
    let cwd = w.repo.to_string_lossy().into_owned();
    w.app.ctx.db.write(move |c| c.execute("UPDATE subagents SET cwd = ?1 WHERE id = 'c1'", [&cwd])).await.expect("cwd");
    let place = tokio::spawn(ceiling.admit("topic:kid"));
    assert!(ceiling.is_queued("topic:kid"));

    w.look().await;

    place.await.expect("out of the line");
    assert!(!ceiling.is_queued("topic:kid"));
    let row = w.row("c1").await;
    assert_eq!((row.remote_machine_id.as_deref(), row.remote_run_id.as_deref(), row.session_key), (Some("pc-line"), Some("run-1"), None));
    assert_eq!(lock(&pc).runs.len(), 1);
    assert_eq!(w.count("SELECT COUNT(*) FROM subagents WHERE queued_prompt IS NOT NULL").await, 0);
}

/// @covers SUBAGENT-42
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_isolated_child_on_a_node_is_born_from_origin_and_publishes_its_branch() {
    let w = world("isolated").await;
    let pc = w.pair("pc-isolated", 2).await;
    let answer = w.spawn(json!({ "machine": "node", "isolation": "worktree" })).await;
    assert_eq!(answer.status, 200, "{}", answer.body);
    let id = answer.body["agentId"].as_str().expect("id").to_string();
    let branch = format!("topics-child-wt-{id}");
    assert_eq!((answer.body["branch"].as_str(), answer.body["cwd"].is_null()), (Some(branch.as_str()), true), "{}", answer.body);
    let run = lock(&pc).runs[0].clone();
    assert_eq!((run["baseBranch"].as_str(), run.get("branchBundle")), (Some("main"), None));

    let node = w.base.join("node-isolated");
    git(&w.base, &["clone", "-q", &w.base.join("origin.git").to_string_lossy(), &node.to_string_lossy()]);
    git(&node, &["checkout", "-q", "-b", "delivered"]);
    std::fs::write(node.join("b.txt"), "from the child\n").expect("file");
    git(&node, &["add", "b.txt"]);
    git(&node, &["commit", "-q", "-m", "child work"]);
    let out = node.join("out.bundle");
    git(&node, &["bundle", "create", "-q", &out.to_string_lossy(), "refs/heads/delivered"]);
    {
        let mut fake = lock(&pc);
        fake.bundle = Some(std::fs::read(&out).expect("bundle"));
        fake.delivery_branch = Some("delivered".into());
        fake.status = "review";
    }
    w.look().await;

    assert_eq!(w.row(&id).await.state, "retired");
    assert_eq!(git(&w.base.join("origin.git"), &["show", &format!("{branch}:b.txt")]), "from the child");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_node_silent_for_seven_minutes_and_then_back_delivers_the_whole_turn_once() {
    let w = world("silent").await;
    let pc = w.pair("pc-silent", 2).await;
    let id = w.child().await;
    let said = |id: &str, kind: &str, text: &str, at: &str| json!({ "id": id, "author": "agent:x", "kind": kind, "content": text, "createdAt": at });
    lock(&pc).comments = vec![said("a", "comment", "first half", "2026-01-01T00:00:00.000Z")];
    let first = w.ask(Verb::Read, &id, &[], Value::Null).await;
    assert_eq!(first.body["events"], json!([{ "type": "assistant", "text": "first half" }]));

    let url: String = w.app.ctx.db.read(|c| c.query_row("SELECT base_url FROM machines WHERE id = 'pc-silent'", [], |r| r.get(0))).await.expect("url");
    let at = |url: String| w.app.ctx.db.write(move |c| c.execute("UPDATE machines SET base_url = ?1 WHERE id = 'pc-silent'", [url]));
    at("http://127.0.0.1:9".into()).await.expect("gone");
    w.look().await;
    // Seven minutes later, as the row records it.
    w.app.ctx.db.write(|c| c.execute("UPDATE subagents SET remote_silent_since = remote_silent_since - 420000", [])).await.expect("aged");
    w.look().await;
    assert_eq!(w.row(&id).await.state, "running");
    let since = [("since", first.body["nextOffset"].to_string())];
    let waiting = w.ask(Verb::Read, &id, &since, Value::Null).await;
    assert_eq!((waiting.status, waiting.body["events"].clone()), (200, json!([])));
    assert!(waiting.body["waiting"].as_str().is_some_and(|w| w.contains("waiting for the node pc-silent: silent for 7 min")), "{}", waiting.body);
    let listed = w.ask(Verb::List, "", &[], Value::Null).await;
    assert!(listed.body["agents"][0]["waiting"].as_str().is_some_and(|w| w.starts_with("waiting for the node")), "{}", listed.body);

    at(url).await.expect("back");
    {
        let mut pc = lock(&pc);
        pc.status = "review";
        pc.comments.push(said("b", "delivery", "second half", "2026-01-01T00:00:01.000Z"));
        pc.bundle = None;
    }
    // The branch comes back as it was sent.
    let sent = lock(&pc).runs[0].clone();
    lock(&pc).bundle = Some(decoded(&sent));
    lock(&pc).delivery_branch = sent["baseBranch"].as_str().map(str::to_string);
    w.look().await;
    w.look().await;
    w.ask(Verb::Read, &id, &[], Value::Null).await;
    let row = w.row(&id).await;
    assert_eq!((row.state.as_str(), row.turns_reported), ("retired", 1));
    let owed: String = w.app.ctx.db.read(|c| c.query_row("SELECT COALESCE(pending_results, (SELECT blocks FROM messages WHERE session_key = 'topic:parent')) FROM subagents", [], |r| r.get(0))).await.expect("owed");
    assert!(owed.contains("first half") && owed.contains("second half"), "{owed}");
    assert_eq!(lock(&pc).cancelled, ["run-1"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_node_that_does_not_know_the_run_fails_the_child_at_once() {
    let w = world("forgot").await;
    let pc = w.pair("pc-forgot", 2).await;
    let id = w.child().await;
    lock(&pc).forgot = true;
    w.look().await;
    assert_eq!(w.row(&id).await.state, "lost");
    let owed: String = w.app.ctx.db.read(|c| c.query_row("SELECT COALESCE(pending_results, (SELECT blocks FROM messages WHERE session_key = 'topic:parent')) FROM subagents", [], |r| r.get(0))).await.expect("owed");
    assert!(owed.contains("no longer has run run-1"), "{owed}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_message_to_a_node_child_that_is_over_starts_its_next_run() {
    for ending in ["finished", "lost"] {
        let w = world(&format!("follow-{ending}")).await;
        let pc = w.pair("pc-follow", 2).await;
        let id = w.child().await;
        if ending == "finished" {
            w.work_on_the_node(&pc, "delivered-first");
            lock(&pc).usage = json!({ "tokens": 100, "cacheReadTokens": 0, "costCents": 10 });
        } else {
            lock(&pc).forgot = true;
        }
        w.look().await;
        assert_ne!(w.row(&id).await.state, "running", "{ending}");
        {
            let mut pc = lock(&pc);
            (pc.forgot, pc.status, pc.bundle, pc.comments, pc.usage) = (false, "in_progress", None, Vec::new(), Value::Null);
        }

        let sent = w.ask(Verb::Send, &id, &[], json!({ "input": "now add a test" })).await;
        assert_eq!((sent.status, sent.body["resumed"].clone()), (200, json!(true)), "{ending}: {}", sent.body);
        let run = lock(&pc).runs[1].clone();
        let text = run["text"].as_str().expect("text");
        assert!(text.contains("refactor a.txt") && text.contains("now add a test"), "{text}");
        assert_eq!(run["originTaskId"].as_str(), Some(id.as_str()));
        let row = w.row(&id).await;
        assert_eq!((row.state.as_str(), row.remote_run_id.as_deref()), ("running", Some("run-2")));
        // Still at work: no second message into it.
        assert_eq!(w.ask(Verb::Send, &id, &[], json!({ "input": "and another" })).await.status, 409);

        w.work_on_the_node(&pc, "delivered-second");
        {
            let mut pc = lock(&pc);
            pc.usage = json!({ "tokens": 40, "cacheReadTokens": 0, "costCents": 4 });
            pc.comments = vec![json!({ "id": "d2", "author": "agent:x", "kind": "delivery", "content": "done twice", "createdAt": "2026-01-02T00:00:00.000Z" })];
        }
        w.look().await;
        let row = w.row(&id).await;
        assert_eq!((row.state.as_str(), row.turns_reported), ("retired", 2), "{ending}");
        // Usage is per run: the second run is not swallowed by the first one.
        assert_eq!(w.count("SELECT SUM(tokens) FROM subagent_remote_spend").await, if ending == "finished" { 140 } else { 40 });
    }
}
