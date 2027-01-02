//! The remote lane end to end: the real engine, database and node client against
//! a fake paired node on the loopback, with a real origin repository.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::extract::{Path as Segment, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_core::Ctx;
use topics_server_dispatcher::api::Dispatch;
use topics_server_dispatcher::engine::Handle;
use topics_server_dispatcher::ports::TaskStore;
use topics_server_fleet::machine::store::{MachineStore, Reported};

use super::super::{engine_ports, host_ports, DispatcherHost};
use crate::App;

/// The capability only the fake nodes declare: the card has to leave this machine.
const NODE_TOOL: &str = "fake-sdk";

/// One server runtime for the process: `set_main_runtime` keeps the first one.
pub(super) fn server() -> &'static tokio::runtime::Runtime {
    static SERVER: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    SERVER.get_or_init(|| tokio::runtime::Builder::new_multi_thread().worker_threads(4).enable_all().build().unwrap())
}

pub(super) fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git").arg("-C").arg(dir).args(args).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Mode {
    Works,
    /// Answers every call with 503.
    Down,
    /// Refuses a new run: it has no such model.
    Refuses,
}

#[derive(Default)]
struct NodeLog {
    creates: Vec<Value>,
    reads: u32,
    cancels: u32,
}

struct NodeState {
    mode: Mode,
    /// `None` while the run goes, then what it delivered.
    delivered: Option<Delivery>,
    comments: Vec<Value>,
    /// What the node says its run is doing; `None` as an older node.
    doing: Option<Value>,
    log: NodeLog,
}

#[derive(Clone)]
struct Delivery {
    branch: String,
    commit: String,
    base: String,
    bundle: Vec<u8>,
}

#[derive(Clone)]
pub(super) struct FakeNode {
    state: Arc<Mutex<NodeState>>,
    url: String,
}

fn refuse(status: StatusCode, code: &str) -> Response {
    (status, Json(json!({ "error": code, "code": code }))).into_response()
}

async fn create(State(state): State<Arc<Mutex<NodeState>>>, Json(body): Json<Value>) -> Response {
    let mut node = state.lock().unwrap();
    match node.mode {
        Mode::Down => return refuse(StatusCode::SERVICE_UNAVAILABLE, "down"),
        Mode::Refuses => return refuse(StatusCode::BAD_REQUEST, "invalid_task_model"),
        Mode::Works => {}
    }
    node.log.creates.push(body);
    let id = format!("run-{}", node.log.creates.len());
    Json(json!({ "runId": id })).into_response()
}

async fn read(State(state): State<Arc<Mutex<NodeState>>>, Segment(_id): Segment<String>) -> Response {
    let mut node = state.lock().unwrap();
    if node.mode == Mode::Down {
        return refuse(StatusCode::SERVICE_UNAVAILABLE, "down");
    }
    node.log.reads += 1;
    let done = node.delivered.clone();
    let mut report = json!({
        "status": if done.is_some() { "review" } else { "in_progress" },
        "dispatchState": if done.is_some() { "delivered" } else { "working" },
        "comments": node.comments,
        "deliveryBranch": done.as_ref().map(|d| d.branch.clone()),
        "deliveryCommit": done.as_ref().map(|d| d.commit.clone()),
        "baseSha": done.as_ref().map(|d| d.base.clone()),
    });
    if let Some(doing) = &node.doing {
        report["doing"] = doing.clone();
    }
    Json(report).into_response()
}

async fn bundle(State(state): State<Arc<Mutex<NodeState>>>, Segment(_id): Segment<String>) -> Response {
    let node = state.lock().unwrap();
    match &node.delivered {
        Some(d) => ([(header::CONTENT_TYPE, "application/octet-stream")], d.bundle.clone()).into_response(),
        None => Json(json!({ "empty": true })).into_response(),
    }
}

async fn cancel(State(state): State<Arc<Mutex<NodeState>>>, Segment(_id): Segment<String>) -> Response {
    let mut node = state.lock().unwrap();
    node.log.cancels += 1;
    Json(json!({ "ok": true })).into_response()
}

impl FakeNode {
    fn start(mode: Mode) -> Self {
        let state = Arc::new(Mutex::new(NodeState { mode, delivered: None, comments: Vec::new(), doing: None, log: NodeLog::default() }));
        let router = Router::new()
            .route("/api/nodes/runs", post(create))
            .route("/api/nodes/runs/{id}", get(read).delete(cancel))
            .route("/api/nodes/runs/{id}/bundle", get(bundle))
            .with_state(state.clone());
        let listener = server().block_on(tokio::net::TcpListener::bind("127.0.0.1:0")).unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        server().spawn(async move { axum::serve(listener, router).await.unwrap() });
        FakeNode { state, url }
    }

    fn set(&self, mode: Mode) {
        self.state.lock().unwrap().mode = mode;
    }

    fn says(&self, id: &str, text: &str) {
        let row = json!({ "id": id, "author": "agent", "kind": "comment", "content": text, "createdAt": "2026-01-01T00:00:01.000Z" });
        self.state.lock().unwrap().comments.push(row);
    }

    fn creates(&self) -> Vec<Value> {
        self.state.lock().unwrap().log.creates.clone()
    }

    fn reads(&self) -> u32 {
        self.state.lock().unwrap().log.reads
    }

    /// Commits on a branch over origin's main and keeps it as the run's delivery.
    fn deliver(&self, folder: &Path) -> (String, String) {
        self.deliver_of(folder, "done.txt", "done on the node\n", "work of the node\n\nChange: internal")
    }

    fn deliver_of(&self, folder: &Path, file: &str, text: &str, message: &str) -> (String, String) {
        let clone = folder.join("node-checkout");
        git(folder, &["clone", "-q", "origin.git", "node-checkout"]);
        git(&clone, &["config", "user.name", "Sam Rossi"]);
        git(&clone, &["config", "user.email", "sam@example.invalid"]);
        let base = git(&clone, &["rev-parse", "HEAD"]);
        let branch = "topics/from-node".to_string();
        git(&clone, &["checkout", "-qb", &branch]);
        std::fs::write(clone.join(file), text).unwrap();
        git(&clone, &["add", file]);
        git(&clone, &["commit", "-qm", message]);
        let commit = git(&clone, &["rev-parse", "HEAD"]);
        git(&clone, &["bundle", "create", "-q", "../run.bundle", &format!("{base}..{branch}")]);
        let bundle = std::fs::read(folder.join("run.bundle")).unwrap();
        let done = Delivery { branch: branch.clone(), commit: commit.clone(), base, bundle };
        self.state.lock().unwrap().delivered = Some(done);
        (branch, commit)
    }
}

pub(super) struct Folder(pub(super) PathBuf);

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A database, a project with its origin, and a card asking for Linux and the
/// tool only the nodes have.
pub(super) struct World {
    pub(super) folder: Folder,
    pub(super) app: Arc<App>,
    engine: Option<Arc<Handle>>,
}

fn open(folder: &Path) -> Arc<App> {
    let data = folder.join("data");
    let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
    drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
    let file = topics_server_db::database_file_path(&data, false);
    let _entered = server().enter();
    let bun = topics_server_core::Bun::new(1, "test");
    let ctx = Ctx {
        db: topics_server_core::Db::new(Some(file), [topics_server_core::SOLE_WRITER.to_string()]),
        home: folder.join("home"),
        data_dir: data,
        caller: topics_server_core::Caller::unknown(),
        events: topics_server_core::Events::new(bun.clone()),
        bun,
    };
    let app = App::build(ctx, folder.to_path_buf(), 1);
    crate::wire::review::stage_room(&app);
    app
}

/// What `dispatcher::start` does, without its beat: the test drives the rounds.
fn boot(app: &Arc<App>) -> Arc<Handle> {
    let _entered = server().enter();
    let _ = app.services.get::<engine_ports::EngineState>().runtime.set(server().handle().clone());
    host_ports::set_main_runtime(server().handle().clone());
    let handle = Arc::new(Handle::spawn(Arc::new(DispatcherHost { app: app.clone() })).unwrap());
    app.services.put(handle.clone());
    handle
}

impl World {
    pub(super) fn new(nodes: &[(&str, &FakeNode)]) -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let path = std::env::temp_dir().join(format!("remote-lane-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).unwrap();
        let real = std::fs::canonicalize(path).unwrap();
        // Windows answers with a `\\?\` path, which takes no forward slash: the server's own folders never are.
        let folder = Folder(PathBuf::from(real.to_string_lossy().trim_start_matches(r"\\?\")));
        let root = folder.0.clone();
        git(&root, &["init", "-q", "--bare", "-b", "main", "origin.git"]);
        git(&root, &["clone", "-q", "origin.git", "project"]);
        let project = root.join("project");
        git(&project, &["config", "user.name", "Sam Rossi"]);
        git(&project, &["config", "user.email", "sam@example.invalid"]);
        std::fs::write(project.join("README.md"), "project\n").unwrap();
        git(&project, &["add", "README.md"]);
        git(&project, &["commit", "-qm", "first"]);
        git(&project, &["push", "-q", "origin", "HEAD:main"]);

        let app = open(&root);
        // The server's own store: the readings of a node live in its memory.
        let store = app.services.find::<MachineStore>().expect("the machine store");
        for (name, node) in nodes {
            let machine = server().block_on(store.upsert_node(&format!("{name}.invalid"), name, &node.url, None)).unwrap();
            let id = machine.id.as_str().unwrap().to_string();
            let capabilities = serde_json::from_value(json!({ "os": "linux", "tools": [NODE_TOOL, "git"], "secrets": [] })).unwrap();
            let reported = Reported {
                capabilities: Some(capabilities),
                free_memory_mb: Some(Some(64_000.0)),
                free_disk_gb: Some(Some(500.0)),
                cpu_busy_percent: Some(Some(1.0)),
                resource_report: Some(true),
                ..Default::default()
            };
            server().block_on(store.record_reported(&id, reported)).unwrap();
            topics_server_metering::machine::node_token::write_node_token(&root.to_string_lossy(), &id, "0123456789abcdef0123").unwrap();
        }
        let path = project.to_string_lossy().into_owned();
        let board = topics_server_tasks::pure::board_base::project_id_for_path(&path);
        let db = Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
        db.execute("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p', 'project', 'project', ?1, 'x', 'x')", [&path]).unwrap();
        // The global switch of auto-dispatch, and the lowest disk floor: how full
        // the disk of the test runner is must not decide the test.
        db.execute_batch("INSERT OR IGNORE INTO app_settings (id) VALUES (1); UPDATE app_settings SET auto_dispatch = 1, worktree_disk_floor_gb = 1").unwrap();
        db.execute(
            "INSERT INTO tasks (id, project_id, text, status, requires, created_at, updated_at) VALUES ('card', ?1, 'build it on linux', 'todo', ?2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            [board.as_str(), &json!(["os:linux", format!("tool:{NODE_TOOL}")]).to_string()],
        )
        .unwrap();
        let engine = boot(&app);
        World { folder, app, engine: Some(engine) }
    }

    pub(super) fn card(&self) -> Value {
        DispatcherHost { app: self.app.clone() }.get("card", None).unwrap().expect("the card")["task"].clone()
    }

    pub(super) fn thread(&self) -> Vec<String> {
        let found = DispatcherHost { app: self.app.clone() }.get("card", None).unwrap().expect("the card");
        found["comments"].as_array().unwrap().iter().map(|c| c["content"].as_str().unwrap_or("").to_string()).collect()
    }

    fn round(&self) {
        server().block_on(self.engine.as_ref().unwrap().reconcile(false));
    }

    /// Rounds until `done`, or a panic that shows the card.
    pub(super) fn until(&self, what: &str, done: impl Fn(&World) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(90);
        while !done(self) {
            assert!(Instant::now() < deadline, "{what}: never happened\ncard: {}\nthread: {:#?}", self.card(), self.thread());
            self.round();
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// The board's one review check.
    fn declare_check(&self, cmd: &str) {
        let board = self.card()["projectId"].as_str().unwrap().to_string();
        let db = Connection::open(topics_server_db::database_file_path(&self.app.ctx.data_dir, false)).unwrap();
        let checks = json!([{ "name": "bar", "cmd": cmd }]).to_string();
        db.execute("INSERT INTO board_settings (project_id, review_checks) VALUES (?1, ?2)", [&board, &checks]).unwrap();
    }

    /// The server goes away mid run and a new one opens the same database.
    fn restart(&mut self) {
        self.engine = None;
        self.app = open(&self.folder.0);
        self.engine = Some(boot(&self.app));
    }
}

fn said(world: &World, text: &str) -> usize {
    world.thread().iter().filter(|c| c.contains(text)).count()
}

#[test]
fn a_card_asking_for_linux_runs_on_the_node_and_comes_back_with_branch_and_commit() {
    let node = FakeNode::start(Mode::Works);
    let world = World::new(&[("pc", &node)]);
    world.until("launch on the node", |w| !node.creates().is_empty() && w.card()["status"] == "in_progress");
    assert!(world.card()["machineId"].is_string(), "{}", world.card());

    // The first report is the node's own preamble; what follows is mirrored once.
    world.until("first poll", |_| node.reads() >= 1);
    node.says("n1", "halfway there on the node");
    world.until("comment mirrored", |w| said(w, "halfway there on the node") > 0);
    let after = node.reads();
    world.until("more polls", |_| node.reads() >= after + 3);
    assert_eq!(said(&world, "halfway there on the node"), 1, "{:#?}", world.thread());

    let (branch, commit) = node.deliver(&world.folder.0);
    world.until("delivery", |w| w.card()["status"] == "review");
    let card = world.card();
    assert_eq!(card["deliveryBranch"], branch.as_str(), "{card}");
    assert_eq!(card["deliveryCommit"], commit.as_str(), "{card}");
    assert_eq!(git(&world.folder.0.join("project"), &["rev-parse", &branch]), commit);
    assert_eq!(node.creates().len(), 1);
}

/// @covers LAND-23
#[test]
fn a_run_on_a_node_says_the_branch_the_repository_works_on() {
    let node = FakeNode::start(Mode::Works);
    let world = World::new(&[("pc", &node)]);
    git(&world.folder.0.join("project"), &["config", "topics.mainBranch", "trunk"]);
    world.until("launch on the node", |_| !node.creates().is_empty());
    assert_eq!(node.creates()[0]["workBranch"], "trunk", "{}", node.creates()[0]);
}

#[test]
fn a_node_that_falls_puts_the_card_back_in_the_queue_and_says_why() {
    let node = FakeNode::start(Mode::Works);
    let world = World::new(&[("pc", &node)]);
    world.until("launch on the node", |w| !node.creates().is_empty() && w.card()["status"] == "in_progress");
    node.set(Mode::Down);
    world.until("back in the queue", |w| w.card()["status"] == "todo");
    assert!(world.thread().iter().any(|c| c.contains("non risponde")), "{:#?}", world.thread());
}

#[test]
fn a_node_that_refuses_is_left_for_the_next_one() {
    let refusing = FakeNode::start(Mode::Refuses);
    let working = FakeNode::start(Mode::Refuses);
    // Both refuse until the card has been turned away once: whichever was
    // chosen first, the other one then takes it.
    let world = World::new(&[("pc-a", &refusing), ("pc-b", &working)]);
    working.set(Mode::Works);
    world.until("launch on the second node", |w| !working.creates().is_empty() && w.card()["status"] == "in_progress");
    assert!(refusing.creates().is_empty());
}

/// @covers KANBAN-137
#[test]
fn a_restart_mid_run_takes_the_run_back_without_a_second_launch() {
    let node = FakeNode::start(Mode::Works);
    let mut world = World::new(&[("pc", &node)]);
    world.until("launch on the node", |w| !node.creates().is_empty() && w.card()["status"] == "in_progress");
    world.until("first poll", |_| node.reads() >= 1);
    node.says("n1", "said before the restart");
    world.until("comment mirrored", |w| said(w, "said before the restart") > 0);

    world.restart();
    node.says("n2", "said after the restart");
    world.until("comment after the restart", |w| said(w, "said after the restart") > 0);
    assert_eq!(said(&world, "said before the restart"), 1, "{:#?}", world.thread());
    assert_eq!(said(&world, "said after the restart"), 1, "{:#?}", world.thread());
    assert_eq!(node.creates().len(), 1);
    assert_eq!(world.card()["status"], "in_progress");
}

#[test]
#[cfg_attr(windows, ignore = "review checks run through /bin/sh: on Windows they are not measured, as in Bun")]
fn a_green_delivery_enters_review_with_its_checks_measured_on_the_delivered_commit() {
    let node = FakeNode::start(Mode::Works);
    let world = World::new(&[("pc", &node)]);
    // Green only on a checkout that holds what the node delivered.
    world.declare_check("test -f done.txt");
    world.until("launch on the node", |w| !node.creates().is_empty() && w.card()["status"] == "in_progress");
    let (_, commit) = node.deliver(&world.folder.0);
    world.until("delivery", |w| w.card()["status"] == "review" && w.card()["checksState"] == "pass");
    let card = world.card();
    assert_eq!(card["checksCommit"], commit.as_str(), "{card}");
    assert_eq!(card["deliveryCommit"], commit.as_str(), "{card}");
}

#[test]
#[cfg_attr(windows, ignore = "review checks run through /bin/sh: on Windows they are not measured, as in Bun")]
fn a_red_delivery_goes_back_to_its_agent_before_review() {
    let node = FakeNode::start(Mode::Works);
    let world = World::new(&[("pc", &node)]);
    world.declare_check("echo the-bar-is-red && test -f nowhere.txt");
    world.until("launch on the node", |w| !node.creates().is_empty() && w.card()["status"] == "in_progress");
    node.deliver(&world.folder.0);
    let note = "Consegna dal nodo non entrata in review: i check sono rossi";
    world.until("sent back", |w| {
        assert_ne!(w.card()["status"], "review", "a red delivery entered review: {:#?}", w.thread());
        said(w, note) > 0
    });
    assert!(said(&world, "the-bar-is-red") > 0, "the agent reads the red: {:#?}", world.thread());
}

#[test]
fn dispatch_capacity_lists_the_nodes() {
    // Three addresses: the machine store keeps one row per address.
    let [a, b, c] = [(); 3].map(|()| FakeNode::start(Mode::Works));
    let world = World::new(&[("pc-a", &a), ("pc-b", &b), ("pc-c", &c)]);
    let nodes = world.engine.as_ref().unwrap().node_status();
    let names: Vec<&str> = nodes.iter().filter_map(|n| n["name"].as_str()).filter(|n| n.starts_with("pc-")).collect();
    assert_eq!(names.len(), 3, "{nodes:?}");
}

/// A project whose CI asks every branch for its requirement, and a stand-in of the
/// check installed with the server: a trailer on the branch is all it wants.
fn asks_for_the_requirement(world: &World) {
    let (root, project) = (&world.folder.0, world.folder.0.join("project"));
    let cli = root.join("node_modules/@armonia-io/spec-flow");
    for dir in [&cli, &project.join(".github/workflows"), &project.join("openspec/specs")] {
        std::fs::create_dir_all(dir).unwrap();
    }
    std::fs::write(cli.join("package.json"), r#"{ "bin": "check.js" }"#).unwrap();
    let check = r#"const base = process.argv[process.argv.indexOf("--base") + 1];
const said = require("node:child_process").execFileSync("git", ["log", "--format=%B", `${base}..HEAD`]).toString();
if (!/^(Req|Change): \S+$/m.test(said)) { console.error("no commit says its requirement"); process.exit(1); }
"#;
    std::fs::write(cli.join("check.js"), check).unwrap();
    std::fs::write(project.join(".github/workflows/ci.yml"), "run: spec-flow check-work-ref\n").unwrap();
    std::fs::write(project.join("openspec/specs/demo.md"), demo_spec("It SHALL be.")).unwrap();
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-qm", "the spec"]);
    git(&project, &["push", "-q", "origin", "HEAD:main"]);
}

fn demo_spec(one: &str) -> String {
    format!("### Requirement: DEMO-01 - A thing\n\n{one}\n\n### Requirement: DEMO-02 - Another\n\nIt SHALL be too.\n")
}

/// The branch changes one requirement and no commit says which: the board says it, and
/// the agent is not sent back for a line.
///
/// @covers KANBAN-WORK-REF-01
#[test]
fn a_delivery_that_speaks_for_one_requirement_enters_review_with_the_boards_own_trailer() {
    if Command::new("bun").arg("--version").output().is_err() {
        assert_ne!(std::env::var("TOPICS_PARITY_REQUIRED").as_deref(), Ok("1"), "bun is required here");
        return eprintln!("skipped: no bun");
    }
    let node = FakeNode::start(Mode::Works);
    let world = World::new(&[("pc", &node)]);
    asks_for_the_requirement(&world);
    world.until("launch on the node", |w| !node.creates().is_empty() && w.card()["status"] == "in_progress");
    let (branch, commit) = node.deliver_of(&world.folder.0, "openspec/specs/demo.md", &demo_spec("It SHALL be twice."), "work of the node");
    world.until("delivery", |w| {
        assert_eq!(said(w, "Consegna dal nodo non entrata in review"), 0, "sent back to its agent: {:#?}", w.thread());
        w.card()["status"] == "review"
    });
    let project = world.folder.0.join("project");
    let tip = git(&project, &["rev-parse", &branch]);
    assert_eq!(git(&project, &["rev-parse", &format!("{branch}~1")]), commit, "one commit more than the node's");
    assert!(git(&project, &["log", "-1", "--format=%B", &branch]).ends_with("Req: DEMO-01"));
    assert_eq!(git(&project, &["diff", "--name-only", &commit, &branch]), "", "the board changes no file");
    assert_eq!(world.card()["deliveryCommit"], tip.as_str(), "{}", world.card());
    assert_eq!(git(&world.folder.0.join("origin.git"), &["rev-parse", &branch]), tip, "what is reviewed is on origin");
    assert_eq!(node.creates().len(), 1, "no second run");
}

/// MACHINE-87: the primary repeats what the node last said, and forgets it with the run.
#[test]
fn a_card_on_a_node_says_what_it_is_doing_until_it_leaves() {
    let node = FakeNode::start(Mode::Works);
    let mut world = World::new(&[("pc", &node)]);
    let doing = json!({ "tool": "Bash", "lines": ["Running the tests."], "since": "2026-10-15T09:00:00.000Z" });
    let heard = |w: &World| w.engine.as_ref().unwrap().node_run_doing("card");
    node.state.lock().unwrap().doing = Some(doing.clone());
    world.until("what the run is doing", |w| heard(w).is_some());
    assert_eq!(heard(&world), Some(doing.clone()));

    // A restart keeps nothing of it: the next poll brings it back.
    world.restart();
    assert_eq!(heard(&world), None);
    world.until("said again after the restart", |w| heard(w) == Some(doing.clone()));

    // A report without it (an older node) leaves nothing behind.
    node.state.lock().unwrap().doing = None;
    world.until("nothing to say", |w| heard(w).is_none());

    node.state.lock().unwrap().doing = Some(doing.clone());
    world.until("said again", |w| heard(w).is_some());
    let db = Connection::open(topics_server_db::database_file_path(&world.app.ctx.data_dir, false)).unwrap();
    db.execute("UPDATE tasks SET machine_id = NULL WHERE id = 'card'", []).unwrap();
    assert_eq!(heard(&world), None, "{}", world.card());
}

