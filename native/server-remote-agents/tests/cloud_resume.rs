//! A cloud run read again after a restart, and the turns that end while the
//! session still works in the background (the cases of `node.test.ts`).
//!
//! @covers KANBAN-CLOUD-WAIT-01

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::{json, Value};
use topics_server_remote_agents::cloud::api::{ApiBase, CloudApi, CloudCredentials, Credentials};
use topics_server_remote_agents::cloud::commands::{SystemCommands, SystemGit};
use topics_server_remote_agents::cloud::http::{Http, HttpRequest, HttpResponse};
use topics_server_remote_agents::cloud::node::{ActionResult, BridgeLaunch, BridgeRequest, BundleResult, CloudBridge, CloudNode, CloudNodeDeps};
use topics_server_remote_agents::cloud::session_prompt::CreateRunBody;

#[derive(Default)]
struct Cloud {
    events: Mutex<Vec<Value>>,
    created: Mutex<u32>,
    said: Mutex<Vec<String>>,
    /// The bodies the sessions were created with.
    launched: Mutex<Vec<String>>,
    /// The sessions archived.
    stopped: Mutex<Vec<String>>,
}

#[async_trait]
impl Http for Cloud {
    async fn send(&self, request: HttpRequest) -> Result<HttpResponse, String> {
        let path = request.url.split_once("/v1/").map(|(_, p)| p.to_owned()).unwrap_or_default();
        let body = match (request.method, path.as_str()) {
            ("GET", "environment_providers") => json!({ "environments": [{ "environment_id": "env", "kind": "anthropic_cloud", "state": "active" }] }),
            ("POST", "sessions") => {
                self.launched.lock().unwrap().extend(request.body.clone());
                let mut created = self.created.lock().unwrap();
                *created += 1;
                json!({ "id": if *created == 1 { "session_n".to_string() } else { format!("session_n{created}") } })
            }
            ("GET", p) if p.starts_with("sessions/session_n/events") => {
                let all = self.events.lock().unwrap();
                let after = p.split_once("after_id=").map(|(_, id)| id);
                let from = after.and_then(|id| all.iter().position(|e| e["uuid"] == id)).map_or(0, |i| i + 1);
                let data: Vec<Value> = all[from..].to_vec();
                let last = data.last().map(|e| e["uuid"].clone());
                json!({ "data": data, "has_more": false, "last_id": last })
            }
            ("POST", p) if p.ends_with("/archive") => {
                self.stopped.lock().unwrap().push(p.to_owned());
                json!({})
            }
            ("POST", _) => {
                if let Some(body) = &request.body {
                    if body.contains("Mac bridge:") {
                        self.said.lock().unwrap().push(body.clone());
                    }
                }
                json!({})
            }
            _ => json!({}),
        };
        Ok(HttpResponse { status: 200, body: body.to_string() })
    }
}

struct NoCreds;

#[async_trait]
impl Credentials for NoCreds {
    async fn credentials(&self, _pin: Option<&str>) -> Result<CloudCredentials, String> {
        Err("not asked for a fake API".into())
    }
}

/// Records the screenshots asked for.
#[derive(Default)]
struct Bridge(Mutex<Vec<String>>);

#[async_trait]
impl CloudBridge for Bridge {
    fn launch(&self, _body: &CreateRunBody) -> BridgeLaunch {
        BridgeLaunch::default()
    }
    async fn act(&self, _task_id: &str, request: &BridgeRequest) -> ActionResult {
        let shown = format!("{request:?}");
        self.0.lock().unwrap().push(shown);
        ActionResult { status: 403, media: None, note: "no".into() }
    }
    fn owns_media(&self, _path: &str) -> bool {
        false
    }
}

fn git(cwd: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"])
        .args(args)
        .current_dir(cwd)
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

struct Stage {
    root: PathBuf,
    cloud: Arc<Cloud>,
    bridge: Arc<Bridge>,
    clock: Arc<AtomicI64>,
}

impl Drop for Stage {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

impl Stage {
    fn new(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!("topics-cloud-resume-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("origin")).unwrap();
        git(&root.join("origin"), &["init", "-q"]);
        git(&root.join("origin"), &["commit", "-q", "--allow-empty", "-m", "base"]);
        git(&root, &["clone", "-q", "origin", "checkout"]);
        Self { root, cloud: Arc::default(), bridge: Arc::default(), clock: Arc::default() }
    }

    /// A server process: a new one knows only what is on disk.
    fn node(&self) -> CloudNode {
        let base = ApiBase::default();
        base.set(Some("http://fake"));
        let commands = Arc::new(SystemCommands::default());
        let checkout = self.root.join("checkout");
        let clock = self.clock.clone();
        CloudNode::new(CloudNodeDeps {
            api: Arc::new(CloudApi::new(base, Arc::new(NoCreds), self.cloud.clone())),
            repo_path_of_task: Arc::new(move |_| Some(checkout.clone())),
            git: Arc::new(SystemGit { commands: commands.clone(), gate: None }),
            commands,
            models: Arc::new(|family: &str| family.to_owned()),
            companion_repos: Arc::new(String::new),
            temp_dir: self.root.clone(),
            now: Arc::new(move || clock.load(Ordering::SeqCst)),
            stall_ms: None,
            state_path: Some(self.root.join("state").join("runs.json")),
            notify: None,
            repo_refusal_ms: None,
            slots_every_ms: None,
            slots_hold_ms: None,
            bridge: Some(self.bridge.clone()),
            rotation: None,
            choose_accounts: None,
            wait_reason: None,
        })
    }

    async fn start(&self, node: &CloudNode) -> String {
        let body = CreateRunBody {
            origin_task_id: "7a95c0de0000".into(),
            origin_url: self.root.join("origin").to_string_lossy().into_owned(),
            text: "card".into(),
            ..Default::default()
        };
        node.create_run(&body).await.unwrap()
    }

    fn emit(&self, event: Value) {
        self.cloud.events.lock().unwrap().push(event);
    }

    /// The session's commit on the branch it was asked to push.
    fn work(&self) -> (String, String) {
        let runs: Value = serde_json::from_slice(&std::fs::read(self.root.join("state").join("runs.json")).unwrap()).unwrap();
        let branch = runs["session_n"]["branch"].as_str().unwrap().to_owned();
        let origin = self.root.join("origin");
        git(&origin, &["checkout", "-q", "-b", &branch]);
        git(&origin, &["commit", "-q", "--allow-empty", "-m", "cloud work"]);
        let tip = git(&origin, &["rev-parse", "HEAD"]);
        git(&origin, &["checkout", "-q", "main"]);
        (branch, tip)
    }
}

fn result(uuid: &str, text: &str) -> Value {
    json!({ "type": "result", "subtype": "success", "uuid": uuid, "result": text })
}

fn background(uuid: &str, kinds: &[&str]) -> Value {
    let tasks: Vec<Value> = kinds.iter().map(|k| json!({ "task_type": k })).collect();
    json!({ "type": "system", "subtype": "background_tasks_changed", "uuid": uuid, "tasks": tasks })
}

#[tokio::test]
async fn after_a_restart_whoever_only_reads_collects_the_delivery() {
    let stage = Stage::new("read");
    let first = stage.node();
    let sid = stage.start(&first).await;
    git(&stage.root.join("origin"), &["tag", "v1"]);
    let (branch, tip) = stage.work();
    stage.emit(result("r1", "done in the cloud"));

    let second = stage.node();
    assert_eq!(second.live_count(), 0);
    assert_eq!(second.read_run(&sid).await.unwrap().status, "in_progress");
    let report = second.read_run(&sid).await.unwrap();
    assert_eq!((report.status, report.dispatch_state), ("review", "delivered"));
    assert_eq!(report.delivery_branch.as_deref(), Some(branch.as_str()));
    assert_eq!(report.delivery_commit.as_deref(), Some(tip.as_str()));
    assert!(report.comments.iter().any(|c| c.content.contains("done in the cloud")));
    assert!(matches!(second.fetch_bundle(&sid).unwrap(), BundleResult::Bytes(_)));
    assert_eq!(*stage.cloud.created.lock().unwrap(), 1);
}

#[tokio::test]
async fn a_restart_between_the_delivery_report_and_the_bundle_reports_the_same_delivery_again() {
    let stage = Stage::new("delivered");
    let first = stage.node();
    let sid = stage.start(&first).await;
    first.read_run(&sid).await.unwrap();
    let (_, tip) = stage.work();
    stage.emit(result("r1", "done"));
    assert_eq!(first.read_run(&sid).await.unwrap().delivery_commit.as_deref(), Some(tip.as_str()));

    let second = stage.node();
    assert_eq!(second.live_count(), 0, "a delivered session weighs on nobody");
    second.read_run(&sid).await.unwrap();
    let again = second.read_run(&sid).await.unwrap();
    assert_eq!((again.status, again.delivery_commit.as_deref()), ("review", Some(tip.as_str())));
    assert!(matches!(second.fetch_bundle(&sid).unwrap(), BundleResult::Bytes(_)));

    // Cancelled by the board (the card moved on): forgotten.
    stage.node().cancel_run(&sid).await.unwrap();
    let left: Value = serde_json::from_slice(&std::fs::read(stage.root.join("state").join("runs.json")).unwrap()).unwrap();
    assert_eq!(left, json!({}));
}

#[tokio::test]
async fn after_a_restart_a_session_still_at_work_counts_as_live() {
    let stage = Stage::new("live");
    let first = stage.node();
    let sid = stage.start(&first).await;
    let second = stage.node();
    assert_eq!(second.live_count(), 0);
    second.read_run(&sid).await.unwrap();
    assert_eq!(second.live_count(), 1);
}

#[tokio::test]
async fn after_a_restart_an_answered_bridge_request_is_not_run_again() {
    let stage = Stage::new("bridge");
    let first = stage.node();
    let sid = stage.start(&first).await;
    let ask = |uuid: &str, page: &str| {
        let text = format!("[[mac-bridge screenshot token=abc url=https://example.com/{page}]]");
        json!({ "type": "assistant", "uuid": uuid, "message": { "content": [{ "type": "text", "text": text }] } })
    };
    stage.emit(ask("e1", "answered"));
    stage.emit(json!({ "type": "user", "uuid": "e2", "message": { "content": "Mac bridge: the screenshot is attached." } }));
    stage.emit(ask("e3", "pending"));

    let second = stage.node();
    second.read_run(&sid).await.unwrap();
    {
        let shot = stage.bridge.0.lock().unwrap();
        assert_eq!(shot.len(), 1, "{shot:?}");
        assert!(shot[0].contains("example.com/pending"));
    }
    // A finished session is not written to: a message would start it again.
    stage.emit(ask("e4", "late"));
    stage.emit(result("e5", "ok"));
    let sent = stage.cloud.said.lock().unwrap().len();
    second.read_run(&sid).await.unwrap();
    assert_eq!(stage.cloud.said.lock().unwrap().len(), sent);
    assert_eq!(stage.bridge.0.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_turn_that_ends_while_background_agents_work_is_not_the_delivery() {
    let stage = Stage::new("agents");
    let node = stage.node();
    let sid = stage.start(&node).await;
    node.read_run(&sid).await.unwrap();
    stage.emit(background("b1", &["local_agent", "local_agent"]));
    stage.emit(result("half", "waiting for the agents"));
    assert_eq!(node.read_run(&sid).await.unwrap().dispatch_state, "working");
    stage.emit(background("b2", &[]));
    assert_eq!(node.read_run(&sid).await.unwrap().dispatch_state, "working");
    stage.emit(result("whole", "all of it"));
    let report = node.read_run(&sid).await.unwrap();
    assert_eq!(report.status, "review");
    assert!(report.comments.iter().any(|c| c.content.contains("all of it")));
}

#[tokio::test]
async fn an_open_background_command_is_waited_for_up_to_45_silent_minutes() {
    let stage = Stage::new("command");
    let node = stage.node();
    let sid = stage.start(&node).await;
    node.read_run(&sid).await.unwrap();
    stage.emit(background("b1", &["local_bash"]));
    stage.emit(result("half", "the build is running"));
    assert_eq!(node.read_run(&sid).await.unwrap().dispatch_state, "working");
    stage.clock.store(44 * 60_000, Ordering::SeqCst);
    assert_eq!(node.read_run(&sid).await.unwrap().dispatch_state, "working");
    stage.clock.store(46 * 60_000, Ordering::SeqCst);
    let report = node.read_run(&sid).await.unwrap();
    assert_eq!(report.status, "review");
    assert_ne!(report.dispatch_error, Some("cloud_session_stalled"));
    assert!(report.comments.iter().any(|c| c.content.contains("the build is running")));
}

/// @covers KANBAN-CLOUD-ROUND-01
/// 27/12, card 5d46ee3e: delivered by another node and sent back, the card came back to
/// the cloud and got the session started before all that, with the old text
/// (KANBAN-CLOUD-ROUND-01). A restart inside the round resumes the same one.
#[tokio::test]
async fn a_session_is_resumed_only_inside_the_round_it_started_in() {
    let stage = Stage::new("round");
    // 2026-12-26T22:04:00Z.
    stage.clock.store(1_798_322_640_000, Ordering::SeqCst);
    let ask = |round: Option<&str>| CreateRunBody {
        origin_task_id: "7a95c0de0000".into(),
        origin_url: stage.root.join("origin").to_string_lossy().into_owned(),
        text: "card".into(),
        round_at: round.map(str::to_string),
        ..Default::default()
    };
    let first = stage.node().create_run(&ask(None)).await.unwrap();
    let before = Some("2026-12-26T21:00:00.000Z");
    assert_eq!(stage.node().create_run(&ask(before)).await.unwrap(), first, "the same round");
    assert_eq!((*stage.cloud.created.lock().unwrap(), stage.cloud.stopped.lock().unwrap().len()), (1, 0));

    let second = stage.node().create_run(&ask(Some("2026-12-27T02:50:00.000Z"))).await.unwrap();
    assert_ne!(second, first);
    assert_eq!(*stage.cloud.stopped.lock().unwrap(), [format!("sessions/{first}/archive")]);
    let left: Value = serde_json::from_slice(&std::fs::read(stage.root.join("state").join("runs.json")).unwrap()).unwrap();
    assert_eq!(left.as_object().unwrap().keys().collect::<Vec<_>>(), [&second]);
}

/// Card 8676a06f: a session that had to wait was moved to review (KANBAN-CLOUD-WAIT-01).
#[tokio::test]
async fn a_declared_wait_goes_back_to_waiting_with_the_branch_kept() {
    let stage = Stage::new("wait");
    let node = stage.node();
    let sid = stage.start(&node).await;
    node.read_run(&sid).await.unwrap();
    let (branch, _) = stage.work();
    stage.emit(result("w1", "My part is ready.\n\n`TOPICS-WAIT 40: the other delivery is not on main yet`\n"));
    let report = serde_json::to_value(node.read_run(&sid).await.unwrap()).unwrap();
    assert_eq!(
        (&report["status"], &report["dispatchState"], &report["waitMinutes"], &report["reason"], &report["deliveryBranch"]),
        (&json!("todo"), &json!("waiting"), &json!(40), &json!("the other delivery is not on main yet"), &json!(branch))
    );
    let said = report["comments"][0]["content"].as_str().unwrap();
    assert!(said.contains("My part is ready.") && !said.contains("TOPICS-WAIT"), "{said}");
    assert_ne!(report["comments"][0]["kind"], json!("delivery"));
}

#[tokio::test]
async fn the_wait_form_quoted_before_the_summary_is_a_delivery() {
    let stage = Stage::new("quoted");
    let node = stage.node();
    let sid = stage.start(&node).await;
    node.read_run(&sid).await.unwrap();
    stage.work();
    stage.emit(result("w2", "The form is:\nTOPICS-WAIT 40: reason\nDone and verified."));
    let report = node.read_run(&sid).await.unwrap();
    assert_eq!((report.status, report.dispatch_state), ("review", "delivered"));
}

/// @covers LAND-23
#[tokio::test]
async fn a_session_starts_from_the_branch_the_repository_works_on() {
    let stage = Stage::new("work-branch");
    let node = stage.node();
    let body = CreateRunBody {
        origin_task_id: "7a95c0de0000".into(),
        origin_url: stage.root.join("origin").to_string_lossy().into_owned(),
        text: "card".into(),
        work_branch: Some("trunk".into()),
        ..Default::default()
    };
    node.create_run(&body).await.unwrap();
    let launched = stage.cloud.launched.lock().unwrap().join("\n");
    assert!(launched.contains("creato da `trunk`"), "{launched}");
}
