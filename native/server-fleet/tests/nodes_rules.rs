//! The cases of Bun's tests for the stateful parts of `nodes`, with fake ports.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};
use topics_server_fleet::api::nodes::*;
use topics_server_fleet::ports::nodes::*;

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("fleet-nodes-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

// --- mem-signal.test.ts: the window across samples and restarts

fn reading(avail: f64) -> MemSample {
    MemSample { avail_gb: Some(avail), load1: Some(1.0), ..Default::default() }
}

fn clock(at: Arc<AtomicI64>) -> Option<Arc<dyn Fn() -> f64 + Send + Sync>> {
    Some(Arc::new(move || at.load(Ordering::SeqCst) as f64))
}

#[tokio::test]
async fn the_window_outlives_the_process_and_drops_what_it_should() {
    let dir = temp("mem");
    let store = Arc::new(FileMemSampleStore(dir.join("mem.json")));
    let at = Arc::new(AtomicI64::new(1_000_000));
    let signal = MemSignal::new(true, Some(store.clone()), clock(at.clone()));
    for i in 0..13 {
        at.store(1_000_000 + i * 10_000, Ordering::SeqCst);
        signal.sample(|| async move { Some(reading(11.0 + i as f64)) }).await;
    }
    signal.sample(|| async { None }).await;
    assert_eq!(signal.held().held_gb, Some(11.0));
    // A three-second restart inherits the window.
    at.fetch_add(3_000, Ordering::SeqCst);
    let again = MemSignal::new(true, Some(store.clone()), clock(at.clone()));
    assert_eq!(again.held().held_gb, Some(11.0));
    // 31 s later it is no window any more.
    at.fetch_add(28_001, Ordering::SeqCst);
    assert_eq!(MemSignal::new(true, Some(store.clone()), clock(at.clone())).held().latest_gb, None);
    // Ancient, future and corrupt entries are not trusted.
    std::fs::write(&store.0, json!({ "v": 1, "samples": [{ "at": 1 }, { "at": 9e15 }, null, "x"] }).to_string()).unwrap();
    assert!(MemSignal::new(true, Some(store.clone()), clock(at.clone())).samples().is_empty());
    std::fs::write(&store.0, "{").unwrap();
    assert!(MemSignal::new(true, Some(store), clock(at)).samples().is_empty());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn a_hanging_probe_is_not_called_again() {
    let signal = Arc::new(MemSignal::new(true, None, None));
    let calls = Arc::new(AtomicUsize::new(0));
    let beat = |signal: Arc<MemSignal>, calls: Arc<AtomicUsize>| async move {
        signal
            .sample(|| async move {
                calls.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                Some(reading(1.0))
            })
            .await
    };
    tokio::join!(beat(signal.clone(), calls.clone()), beat(signal.clone(), calls.clone()));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(signal.samples().len(), 1);
}

// --- node-bundle-ladder.test.ts

fn refusal(message: &str) -> NodeCallError {
    NodeCallError::Node(NodeError { reason: NodeFailureReason::Rejected, message: message.into(), status: Some(400) })
}

async fn ladder(bundles: &[Option<&str>], answers: Vec<Result<u32, NodeCallError>>) -> (Result<Option<u32>, NodeCallError>, usize) {
    let answers = Mutex::new(answers.into_iter());
    let made = AtomicUsize::new(0);
    let out = create_run_with_bundle(
        |_| {
            let i = made.fetch_add(1, Ordering::SeqCst);
            let bytes = bundles.get(i).copied().flatten().map(|b| b.as_bytes().to_vec());
            async move { Ok(bytes) }
        },
        |_| {
            let next = answers.lock().unwrap().next().unwrap();
            async move { next }
        },
        &CARD_BUNDLE_LADDER,
    )
    .await;
    (out, made.load(Ordering::SeqCst))
}

#[tokio::test]
async fn the_bundle_widens_only_on_a_prerequisite_refusal() {
    let lacking = refusal("invalid bundle abc");
    assert_eq!(ladder(&[Some("a"), Some("b")], vec![Err(lacking.clone()), Ok(7)]).await, (Ok(Some(7)), 2));
    let other = refusal("bad model");
    assert_eq!(ladder(&[Some("a"), Some("b")], vec![Err(other.clone())]).await, (Err(other), 1));
    let all = vec![Err(lacking.clone()), Err(lacking.clone()), Err(refusal("prerequisite last"))];
    assert_eq!(ladder(&[Some("a"), Some("b"), Some("c")], all).await, (Err(refusal("prerequisite last")), 3));
    assert_eq!(ladder(&[None], vec![]).await, (Ok(None), 1));
    assert_eq!(ladder(&[Some("a"), Some("a"), Some("b")], vec![Err(lacking), Ok(1)]).await, (Ok(Some(1)), 3));
}

#[test]
fn blocks_expire_and_children_are_told_apart() {
    let mut blocks = PublishBlocks::default();
    blocks.block("m", "p", 0, PUBLISH_BLOCK_MS);
    assert!(blocks.is_blocked("m", "p", PUBLISH_BLOCK_MS - 1));
    assert!(!blocks.is_blocked("m", "other", 1));
    assert!(!blocks.is_blocked("m", "p", PUBLISH_BLOCK_MS));
    assert!(is_node_mirror(Some("node-run:1")) && !is_node_mirror(None));
    assert!(is_node_child_run(Some("node-run:1"), Some("topics-child-1"), None));
    assert!(!is_node_child_run(Some("node-run:1"), Some("topics-child-1"), Some("heavy")));
    assert!(!is_node_child_run(Some("node-run:"), Some("topics-child-"), None));
    // A follow-up's snapshot, and not another child whose id only starts the same.
    assert!(is_node_child_run(Some("node-run:1"), Some("topics-child-1-next-1700000000000"), None));
    assert!(!is_node_child_run(Some("node-run:1"), Some("topics-child-12"), None));
    assert!(!is_node_child_run(Some("node-run:1"), Some("task/1"), None));
}

// --- node-late-comment.test.ts

struct Words;

impl ThreadWords for Words {
    fn is_person_speech(&self, c: &ThreadComment) -> bool {
        c.author == "user"
    }
    fn is_machine_note(&self, _: &str) -> bool {
        false
    }
    fn is_parked(&self, t: &TaskState) -> bool {
        t.status == "backlog"
    }
    fn acceptance_bar_block(&self, bar: &str) -> String {
        format!("BAR {bar}")
    }
    fn is_system_send_back(&self, content: &str) -> bool {
        content.starts_with("SENT BACK")
    }
    fn is_agent_author(&self, _: &str) -> bool {
        false
    }
    fn crosses_review(&self, content: &str) -> bool {
        content.contains("review")
    }
    fn language_directive(&self, lang: &str) -> String {
        lang.into()
    }
}

/// `after`: what the slot reads once the cancel has been awaited.
struct Host {
    words: Words,
    after: Option<&'static str>,
    cancelled: AtomicUsize,
    requeued: AtomicUsize,
    notes: AtomicUsize,
}

impl LateCommentHost for Host {
    type Words = Words;
    fn words(&self) -> &Words {
        &self.words
    }
    fn slot(&self, _: &str) -> Option<NodeSlot> {
        let run = if self.cancelled.load(Ordering::SeqCst) == 0 { Some("r1") } else { self.after };
        run.map(|r| NodeSlot { run_id: r.into(), briefed_at: Some("2026-01-01T00:00:00.000Z".into()), ..Default::default() })
    }
    fn task(&self, _: &str) -> Option<TaskState> {
        Some(TaskState { status: "in_progress".into(), dispatch_state: None })
    }
    fn comments(&self, _: &str) -> Vec<ThreadComment> {
        vec![ThreadComment { author: "user".into(), content: "wait".into(), created_at: "2026-01-02T00:00:00.000Z".into(), ..Default::default() }]
    }
    async fn cancel_run(&self, _: &NodeSlot) -> Result<(), String> {
        self.cancelled.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    fn forget_run(&self, _: &str) {}
    fn release_and_requeue(&self, _: &str) -> Result<(), String> {
        self.requeued.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    fn add_replacing_note(&self, _: &str, _: &str, _: &str) {
        self.notes.fetch_add(1, Ordering::SeqCst);
    }
    fn log(&self, _: &str) {}
}

#[tokio::test]
async fn a_late_comment_requeues_only_the_run_it_cancelled() {
    for (after, freed) in [(Some("r1"), true), (Some("r2"), false), (None, false)] {
        let host = Host { words: Words, after, cancelled: 0.into(), requeued: 0.into(), notes: 0.into() };
        let mut gate = LateCommentGate::default();
        assert_eq!(gate.requeue(&host, "t").await, freed);
        assert_eq!(host.requeued.load(Ordering::SeqCst), usize::from(freed));
        gate.write_note(&host, "t");
        gate.write_note(&host, "t");
        assert_eq!(host.notes.load(Ordering::SeqCst), usize::from(freed));
    }
}

#[test]
fn the_bar_travels_with_the_description() {
    assert_eq!(node_run_description(&Words, Some(" do "), &[], Some("green")), "do\n\nBAR green");
    assert_eq!(node_run_description(&Words, None, &[], Some("green")), "BAR green");
}

// --- node-heartbeat.test.ts

#[derive(Default)]
struct Probe {
    calls: AtomicUsize,
    slow: bool,
}

impl ProbeClient for Probe {
    async fn probe(&self, base_url: &str, _: &str) -> Result<(), NodeCallError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        if self.slow {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        let reason = match base_url {
            "http://down" => NodeFailureReason::Unreachable,
            "http://revoked" => NodeFailureReason::Unauthorized,
            _ => NodeFailureReason::NotFound,
        };
        Err(NodeCallError::Node(NodeError { reason, message: String::new(), status: None }))
    }
    async fn version(&self, base_url: &str, _: &str) -> Option<NodeVersion> {
        (base_url == "http://new:1").then(|| NodeVersion {
            version: Some("2".into()),
            worktree_standard: true,
            hostname: Some("pc".into()),
            free_memory_mb: Some(10.0),
            free_disk_gb: None,
            resource_report: true,
            cpu_busy_percent: None,
        })
    }
    async fn models(&self, _: &str, _: &str) -> Option<Vec<String>> {
        None
    }
    async fn runtimes(&self, _: &str, _: &str) -> Option<Vec<String>> {
        None
    }
    async fn node_capabilities(&self, _: &str, _: &str) -> Value {
        Value::Null
    }
    async fn summary(&self, _: &str, _: &str) -> Option<Value> {
        Some(json!({ "n": 1 }))
    }
}

#[derive(Default)]
struct Registry {
    rows: Vec<MachineRow>,
    log: Mutex<Vec<(String, Value)>>,
}

impl Registry {
    fn note(&self, what: &str, id: &str, value: Value) -> Option<MachineRow> {
        self.log.lock().unwrap().push((format!("{what}:{id}"), value));
        self.rows.iter().find(|r| r.id == id).cloned()
    }
}

impl NodeRegistry for Registry {
    fn list(&self) -> Result<Vec<MachineRow>, String> {
        Ok(self.rows.clone())
    }
    fn token_of(&self, id: &str) -> Option<String> {
        (id != "untokened").then(|| "t".into())
    }
    fn is_cloud(&self, base_url: &str) -> bool {
        base_url.starts_with("cloud:")
    }
    fn touch(&self, id: &str) -> Result<Option<MachineRow>, String> {
        Ok(self.note("touch", id, Value::Null))
    }
    fn record_reported(&self, id: &str, input: Value) -> Result<Option<MachineRow>, String> {
        Ok(self.note("reported", id, input))
    }
    fn rename_host(&self, id: &str, hostname: &str) -> Result<Option<MachineRow>, String> {
        Ok(self.note("rename", id, json!(hostname)))
    }
    fn record_worktree_report(&self, id: &str, report: Value) -> Result<(), String> {
        self.note("worktrees", id, report);
        Ok(())
    }
    fn refreshed(&self, machine: &MachineRow) -> Result<(), String> {
        self.note("refreshed", &machine.id, Value::Null);
        Ok(())
    }
    fn log(&self, _: &str) {}
}

fn row(id: &str, url: Option<&str>) -> MachineRow {
    MachineRow { id: id.into(), name: id.into(), base_url: url.map(String::from), hostname: Some("new:1".into()) }
}

#[tokio::test]
async fn the_probe_writes_the_beat_of_whoever_answers() {
    let registry = Arc::new(Registry {
        rows: vec![
            row("down", Some("http://down")),
            row("revoked", Some("http://revoked")),
            row("new", Some("http://new:1")),
            row("old", Some("http://old")),
            row("untokened", Some("http://x")),
            row("cloud", Some("cloud:x")),
            row("local", None),
        ],
        ..Default::default()
    });
    let client = Arc::new(Probe::default());
    let probe = NodeProbe::new(client.clone(), registry.clone());
    assert_eq!(probe.tick().await, 2);
    assert_eq!(client.calls.load(Ordering::SeqCst), 4);
    let log: HashMap<String, Value> = registry.log.lock().unwrap().iter().cloned().collect();
    assert_eq!(log["reported:new"]["resourceReport"], true);
    assert_eq!(log["rename:new"], "pc");
    assert_eq!(log["worktrees:new"], json!({ "supported": true, "summary": { "n": 1 } }));
    assert_eq!(log["reported:old"]["freeMemoryMb"], Value::Null);
    assert!(log["reported:old"].get("resourceReport").is_none());
    assert!(log.contains_key("refreshed:old") && !log.contains_key("touch:down"));
}

#[tokio::test]
async fn rounds_never_pile_up() {
    let registry = Arc::new(Registry { rows: vec![row("old", Some("http://old"))], ..Default::default() });
    let client = Arc::new(Probe { slow: true, ..Default::default() });
    let probe = NodeProbe::new(client.clone(), registry);
    assert_eq!(tokio::join!(probe.tick(), probe.tick()), (1, 1));
    assert_eq!(client.calls.load(Ordering::SeqCst), 1);
    probe.tick().await;
    assert_eq!(client.calls.load(Ordering::SeqCst), 2);
}

// --- offload-orphans.test.ts

struct Offload {
    lines: Result<Vec<String>, String>,
}

impl OffloadDeps for Offload {
    async fn list_rounds(&self, _: &str) -> Vec<OffloadRound> {
        ["a_abcdef", "b_abcdef"].map(|n| OffloadRound { name: n.into(), path: format!("/o/{n}"), mtime_ms: 0.0 }).into()
    }
    async fn command_lines(&self) -> Result<Vec<String>, String> {
        self.lines.clone()
    }
    async fn remove(&self, path: &str) -> Result<(), String> {
        if path.ends_with("b_abcdef") { Err("busy".into()) } else { Ok(()) }
    }
    fn now_ms(&self) -> f64 {
        1e9
    }
}

/// @covers MACHINE-32
#[tokio::test]
async fn offload_rounds_go_only_with_a_trustworthy_process_list() {
    let fine = Offload { lines: Ok(vec!["sh".into()]) };
    let swept = sweep_offload_orphans(Some("/o"), Some(1.0), &fine).await;
    assert_eq!((swept.removed, swept.failed), (vec!["a_abcdef".to_string()], vec!["b_abcdef".to_string()]));
    assert_eq!(sweep_offload_orphans(None, Some(1.0), &fine).await, OffloadSweep::default());
    assert_eq!(sweep_offload_orphans(Some("/o"), None, &fine).await, OffloadSweep::default());
    for lines in [Ok(Vec::new()), Err("ps timed out".to_string())] {
        assert_eq!(sweep_offload_orphans(Some("/o"), Some(1.0), &Offload { lines }).await, OffloadSweep::default());
    }
}

// --- subagent-remote-spawn.test.ts

#[derive(Default)]
struct Spawn {
    local: bool,
    no_seat: bool,
    second: bool,
    capped: bool,
    raced: bool,
    held: Mutex<Vec<String>>,
    bundle: usize,
    outcome: Option<Result<Result<String, String>, String>>,
    models: Option<Vec<String>>,
    sent: Mutex<Option<Map<String, Value>>>,
}

impl ChildSpawnPorts for Spawn {
    fn decide_remote(&self, _: &ChildSpawnInput) -> Result<(), String> {
        if self.local { Err("pinned".into()) } else { Ok(()) }
    }
    fn pick_node(&self, asked: &[String]) -> Option<ChildNode> {
        let nodes: &[&str] = if self.second { &["m", "n"] } else { &["m"] };
        let free = nodes.iter().find(|id| !asked.iter().any(|a| a == *id))?;
        (!self.no_seat).then(|| ChildNode { machine_id: free.to_string(), name: "pc".into() })
    }
    fn hold_seat(&self, id: &str) -> bool {
        // The first look is stale: another spawn took the seat, and gave it back.
        self.held.lock().unwrap().push(id.into());
        !self.raced || self.held.lock().unwrap().len() > 1
    }
    fn refusal(&self) -> Result<Option<String>, String> {
        Ok(self.capped.then(|| "over the ceiling".into()))
    }
    fn is_plain_branch_name(&self, _: &str) -> bool {
        true
    }
    fn newest_of_family(&self, family: &str, available: &[String]) -> Option<String> {
        available.iter().find(|m| m.contains(family)).cloned()
    }
    fn long_variant_of(&self, id: &str, _: &[String]) -> String {
        format!("{id}[1m]")
    }
    fn base_url_of(&self, _: &str) -> Option<String> {
        Some("http://pc".into())
    }
    fn token_of(&self, _: &str) -> Option<String> {
        Some("t".into())
    }
    async fn node_models(&self, _: &str, _: &str) -> Option<Vec<String>> {
        self.models.clone()
    }
    async fn snapshot_bundle(&self, _: &str, _: &str, margin: u32, _: Option<&str>) -> Option<Vec<u8>> {
        assert_eq!(margin, CHILD_BUNDLE_MARGIN_COMMITS);
        Some(vec![1; self.bundle])
    }
    async fn start_run(&self, node: &ChildNode, body: Map<String, Value>) -> Result<Result<String, String>, String> {
        *self.sent.lock().unwrap() = Some(body);
        if self.second && node.machine_id == "m" {
            return Err("fetch from bundle failed".into());
        }
        self.outcome.clone().unwrap_or(Ok(Ok("run".into())))
    }
    fn warn(&self, _: &str) {}
}

#[tokio::test]
async fn a_child_goes_to_a_node_or_stays_here() {
    let input = ChildSpawnInput { id: "c1".into(), prompt: "go".into(), origin_url: Some("git@h:r".into()), model: Some("opus[1m]".into()), ..Default::default() };
    let ports = || Spawn { bundle: 3, models: Some(vec!["x-opus-9".into()]), ..Default::default() };
    let fine = ports();
    let started = ChildSpawn::Started { machine_id: "m".into(), run_id: "run".into(), branch: "topics-child-c1".into() };
    assert_eq!(spawn_remote_child(&fine, &input).await, started);
    let body = fine.sent.lock().unwrap().clone().unwrap();
    assert_eq!(body["model"], "x-opus-9[1m]");
    assert_eq!(body["branchBundle"], "AQEB");
    for (stays, why) in [
        (Spawn { local: true, ..ports() }, "pinned"),
        (Spawn { no_seat: true, ..ports() }, "no node is online (no paired node with a free seat)"),
        (Spawn { models: None, ..ports() }, "pc does not list a model for \"opus[1m]\" (or its catalog cannot be read)"),
        (Spawn { models: Some(vec!["x-haiku".into()]), ..ports() }, "pc does not list a model for \"opus[1m]\" (or its catalog cannot be read)"),
        (Spawn { outcome: Some(Err("no_such_repo".into())), ..ports() }, "pc refused the run: no_such_repo"),
    ] {
        assert_eq!(spawn_remote_child(&stays, &input).await, ChildSpawn::Stayed { reason: why.into() });
    }
    let stayed = |spawn| matches!(spawn, ChildSpawn::Stayed { .. });
    assert!(stayed(spawn_remote_child(&ports(), &ChildSpawnInput { origin_url: None, ..input.clone() }).await));
    assert!(stayed(spawn_remote_child(&ports(), &ChildSpawnInput { max_bundle_bytes: Some(2), ..input.clone() }).await));
    let refused = Spawn { outcome: Some(Ok(Err("busy".into()))), ..ports() };
    assert_eq!(spawn_remote_child(&refused, &input).await, ChildSpawn::Refused { reason: "busy".into() });
    // The ceiling is asked only once a node would take the child.
    let capped = Spawn { capped: true, ..ports() };
    assert_eq!(spawn_remote_child(&capped, &input).await, ChildSpawn::OverCap { reason: "over the ceiling".into() });
    assert!(capped.sent.lock().unwrap().is_none());
    assert!(stayed(spawn_remote_child(&Spawn { capped: true, no_seat: true, ..ports() }, &input).await));
    assert_eq!(node_model_of(&ports(), Some("full-id"), &[]), Some(Some("full-id".into())));
}

/// @covers SUBAGENT-27
#[tokio::test]
async fn the_next_node_takes_the_child_the_first_one_refused() {
    let input = ChildSpawnInput { id: "c2".into(), origin_url: Some("git@h:r".into()), ..Default::default() };
    let ports = Spawn { bundle: 3, second: true, ..Default::default() };
    let started = ChildSpawn::Started { machine_id: "n".into(), run_id: "run".into(), branch: "topics-child-c2".into() };
    assert_eq!(spawn_remote_child(&ports, &input).await, started);
    // A seat lost between the look and the hold is not a refusal of that node.
    let raced = Spawn { bundle: 3, raced: true, ..Default::default() };
    assert!(matches!(spawn_remote_child(&raced, &input).await, ChildSpawn::Started { machine_id, .. } if machine_id == "m"));
    assert_eq!(*raced.held.lock().unwrap(), ["m", "m"]);
}

// --- subagent-stale-sweep.test.ts

#[derive(Default)]
struct Owed(AtomicUsize);

impl PendingResults for Owed {
    fn all_pending(&self) -> Vec<PendingResult> {
        vec![PendingResult { key: "k".into(), parent_session_key: "p".into(), result: Value::Null }]
    }
    fn deliver(&self, _: &PendingResult) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}

#[test]
fn a_result_is_asked_again_only_after_fifteen_minutes() {
    let (owed, mut sweep) = (Owed::default(), StaleSweep::default());
    let start = 1_000_000;
    for (minutes, asked) in [(0, 0), (14, 0), (16, 1), (17, 0), (32, 1)] {
        assert_eq!(sweep.sweep(&owed, start + minutes * 60_000), asked, "minute {minutes}");
    }
    assert_eq!(owed.0.load(Ordering::SeqCst), 2);
}

// --- boot-sweeps.ts

#[derive(Default)]
struct NoRows;

impl OrphanStore for NoRows {
    fn candidates(&self, _: Option<&ScanWindow>, _: &mut dyn FnMut(OrphanRow)) -> Result<(), String> {
        Ok(())
    }
    fn content_of(&self, _: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
    fn rewrite(&self, _: &str, _: Option<&str>, _: Option<&str>, _: Option<&str>, _: &[OwedMark]) -> Result<(), String> {
        Ok(())
    }
    fn mark_owed(&self, _: &OwedMark) -> Result<(), String> {
        Ok(())
    }
    fn owed_answer_of(&self, _: &Value, _: Option<&str>, _: &str) -> Option<OwedAnswer> {
        None
    }
    fn silent_rows(&self, _: Option<&ScanWindow>, _: &mut dyn FnMut(OrphanRow)) -> Result<(), String> {
        Ok(())
    }
    fn set_content(&self, _: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn explain_mute_turns(&self, _: &str, _: Option<&ScanWindow>) -> Result<(), String> {
        Ok(())
    }
}

struct Boot {
    broker_up: bool,
    store: NoRows,
    attempts: AtomicUsize,
    held: Mutex<Vec<(String, bool)>>,
    swept: Mutex<Option<(bool, usize)>>,
}

impl BootPorts for Boot {
    type Store = NoRows;
    fn orphan_store(&self) -> &NoRows {
        &self.store
    }
    fn backfill_project_parents(&self) {}
    fn turns_detach(&self) -> bool {
        true
    }
    async fn broker_sessions(&self) -> Result<Vec<BrokerSession>, String> {
        self.attempts.fetch_add(1, Ordering::SeqCst);
        if !self.broker_up {
            return Err("not yet".into());
        }
        Ok(vec![BrokerSession { id: "topic:live".into(), alive: true }])
    }
    fn classify_native(&self, _: &[BrokerSession]) -> NativeClassification {
        NativeClassification { ended_while_down: vec!["ended".into(), "gone".into()], ..Default::default() }
    }
    fn forget_native(&self, _: &str) {}
    fn mid_turn_sessions(&self) -> Vec<String> {
        vec!["ended".into(), "cut".into()]
    }
    fn partial_sweep(&self, confirmed: bool, live: &std::collections::HashSet<String>) -> Result<(usize, usize), String> {
        *self.swept.lock().unwrap() = Some((confirmed, live.len()));
        Ok((0, 0))
    }
    fn set_boot_hold(&self, key: &str, held: bool) {
        self.held.lock().unwrap().push((key.into(), held));
    }
    fn hold_answer_relay(&self) {}
    fn previous_start_ms(&self) -> Option<i64> {
        Some(0)
    }
    fn load_owed_answers(&self) -> Vec<OwedAnswer> {
        Vec::new()
    }
    fn enqueue_owed_answer(&self, _: OwedAnswer) {}
}

fn boot(broker_up: bool) -> Boot {
    Boot { broker_up, store: NoRows, attempts: 0.into(), held: Mutex::default(), swept: Mutex::default() }
}

#[tokio::test]
async fn the_boot_holds_what_may_still_be_mid_turn() {
    let up = boot(true);
    let mut holds = boot_sweeps(&up).await;
    assert_eq!(holds.broker.iter().collect::<Vec<_>>(), ["ended", "topic:live"]);
    assert_eq!(holds.resume.iter().collect::<Vec<_>>(), ["cut"]);
    assert_eq!(*up.swept.lock().unwrap(), Some((true, 2)));
    holds.release(&up, "cut");
    holds.release(&up, "cut");
    assert_eq!(up.held.lock().unwrap().iter().filter(|(k, held)| k == "cut" && !held).count(), 1);
    // A broker that never answers: four attempts, and nothing is declared dead.
    let down = boot(false);
    boot_sweeps(&down).await;
    assert_eq!(down.attempts.load(Ordering::SeqCst), 4);
    assert_eq!(*down.swept.lock().unwrap(), Some((false, 0)));
}

/// When the round of a card opened (KANBAN-CLOUD-ROUND-01): its last move into or out
/// of review, or the system's last send-back. A restart, plain talk and a node's
/// delivery, stamped by its own clock, open none.
#[test]
fn a_round_opens_with_a_move_across_review_or_a_send_back() {
    use topics_server_fleet::nodes::run_brief::last_round_at;
    let at = |n: u32, kind: &str, author: &str, content: &str| ThreadComment {
        kind: Some(kind.into()), author: author.into(), content: content.into(), created_at: format!("2026-12-27T02:0{n}:00.000Z"), ..Default::default()
    };
    let delivered = at(1, "status", "system", "in_progress→review");
    let back = at(2, "status", "system", "review→todo · add the test");
    let red = at(4, "comment", "system", "SENT BACK: red");
    assert_eq!(last_round_at(&Words, &[back.clone(), delivered, at(3, "status", "system", "todo→in_progress")]).as_deref(), Some("2026-12-27T02:02:00.000Z"));
    assert_eq!(last_round_at(&Words, &[back, red]).as_deref(), Some("2026-12-27T02:04:00.000Z"));
    let none = [
        at(5, "status", "system", "in_progress→todo"),
        at(6, "comment", "user", "SENT BACK by hand"),
        at(7, "delivery", "agent", "done"),
        at(8, "service", "system", "queued"),
    ];
    assert_eq!(last_round_at(&Words, &none), None);
}

/// @covers OUTBOUND-06
#[test]
fn a_dead_child_expires_the_google_confirmation_and_leaves_the_mail() {
    let mut google = json!({ "name": "mcp__topics__google_call", "status": "waiting_for_input" });
    assert!(finalize_orphan_tool(&mut google, false, 100));
    assert_eq!((google["status"].as_str(), google["endedAt"].as_i64()), (Some("error"), Some(100)));
    assert_eq!(google["error"], "Scaduta, non è partito niente"); // allow-italian: the stored value
    let mut mail = json!({ "name": "mcp__topics__send_mail", "status": "waiting_for_input" });
    finalize_orphan_tool(&mut mail, false, 100);
    assert_eq!((mail["status"].as_str(), mail["askerGone"].as_bool()), (Some("waiting_for_input"), Some(true)));
    let mut alive = json!({ "name": "google_call", "status": "waiting_for_input" });
    assert!(!finalize_orphan_tool(&mut alive, true, 100));
}
