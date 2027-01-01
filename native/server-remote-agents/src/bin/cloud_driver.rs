//! Drives the `cloud` module from the parity test: one JSON operation per line
//! on stdin, one JSON answer per line on stdout, held by `parity/cloud.ts` to
//! what Bun answered. It reaches only the fake API given in `PARITY_API`,
//! and it listens on nothing.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use topics_server_remote_agents::cloud::account_load::{AccountLoad, LoadedRun};
use topics_server_remote_agents::cloud::accounts::{
    AccountBlock, AccountQuota, AccountRotation, CachedQuotaReader, CloudAccountRotation, RotationDeps, SwitcherAccount, SwitcherAccounts,
};
use topics_server_remote_agents::cloud::api::{ApiBase, CloudApi, CloudCredentials, CloudError, CloudSource, CreateSession, Credentials};
use topics_server_remote_agents::cloud::capacity::{cloud_capacity, cloud_off_reason, CloudAccountPace, CloudCapacityInput, EnvironmentStatus};
use topics_server_remote_agents::cloud::commands::{Git, GitOutput, SystemCommands, SystemGit};
use topics_server_remote_agents::cloud::creds::{dir_keychain_service, AccountCredentials, CloudEnv, Logins, LoginsDeps};
use topics_server_remote_agents::cloud::events::{apply_event, is_permission_ask, PermissionAsk, TurnState};
use topics_server_remote_agents::cloud::gate::{CloudGate, CloudGateDeps};
use topics_server_remote_agents::cloud::http::{Http, HttpRequest, HttpResponse, ReqwestHttp};
use topics_server_remote_agents::cloud::keychain::{cloud_credentials_boot_probe, cloud_credentials_probe, CloudProbe};
use topics_server_remote_agents::cloud::node::{
    is_cloud_base_url, parse_bridge_requests, ActionResult, BridgeLaunch, BridgeRequest, BundleResult, ChooseAccounts, CloudBridge, CloudNode, CloudNodeDeps,
};
use topics_server_remote_agents::cloud::origin::{cloud_model_for, companion_sources, resolve_github_slug, ModelCatalog};
use topics_server_remote_agents::cloud::permission_policy::{decide_cloud_permission, PermissionVerdict};
use topics_server_remote_agents::cloud::provider::{ClaudeCloudDeps, ClaudeCloudProvider};
use topics_server_remote_agents::cloud::push_refusal::{watch_push, PushWatch};
use topics_server_remote_agents::cloud::repo_refusals::RepoRefusals;
use topics_server_remote_agents::cloud::session::{Aborter, CloudSessionRunner, CloudTurnOptions};
use topics_server_remote_agents::cloud::session_prompt::{session_prompt, CreateRunBody};
use topics_server_remote_agents::cloud::slots::{is_quota_text, measure_cloud_slots, CloudSlots, SlotMeasure};
use topics_server_remote_agents::cloud::usage::USAGE_URL;
use topics_server_remote_agents::cloud::{system_clock, Clock, Log};
use topics_server_remote_agents::provider::{Event, EventSink, Provider, SendOptions};

const REAL: &str = "https://api.anthropic.com";

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn s<'a>(a: &'a Value, key: &str) -> &'a str {
    a[key].as_str().unwrap_or_default()
}
fn opt(a: &Value, key: &str) -> Option<String> {
    a[key].as_str().map(str::to_owned)
}
fn list(a: &Value) -> Vec<Value> {
    a.as_array().cloned().unwrap_or_default()
}
fn strings(a: &Value) -> Vec<String> {
    list(a).iter().filter_map(|v| v.as_str().map(str::to_owned)).collect()
}
fn js<T: serde::Serialize>(v: T) -> Value {
    serde_json::to_value(v).unwrap_or_default()
}
fn sorted(set: &HashSet<String>) -> Vec<&String> {
    let mut all: Vec<_> = set.iter().collect();
    all.sort();
    all
}

/// The real client, with the real API's address rewritten to the fake server.
struct FakeNet {
    api: String,
    http: ReqwestHttp,
}

#[async_trait]
impl Http for FakeNet {
    async fn send(&self, mut request: HttpRequest) -> Result<HttpResponse, String> {
        request.url = request.url.replace(REAL, &self.api);
        if !request.url.starts_with(&self.api) {
            return Err(format!("the parity test must not reach {}", request.url));
        }
        self.http.send(request).await
    }
}

#[derive(Default)]
struct Scripted {
    best: Mutex<Option<String>>,
    fail: Mutex<Option<String>>,
}

#[async_trait]
impl Credentials for Scripted {
    async fn credentials(&self, pin: Option<&str>) -> Result<CloudCredentials, String> {
        if let Some(why) = lock(&self.fail).clone() {
            return Err(why);
        }
        let who = pin.map(str::to_owned).or_else(|| lock(&self.best).clone());
        Ok(CloudCredentials { access_token: format!("bearer-{}", who.as_deref().unwrap_or("none")), org_uuid: "org".into(), account_id: who })
    }
}

/// Answers by rule, and runs the real git when no rule matches.
struct RuledGit {
    rules: Mutex<Vec<Value>>,
    real: SystemGit,
}

#[async_trait]
impl Git for RuledGit {
    async fn run(&self, args: &[&str], cwd: Option<&Path>, timeout: Duration) -> GitOutput {
        let line = args.join(" ");
        let ruled = lock(&self.rules).iter_mut().find_map(|r| {
            if !line.contains(s(r, "match")) {
                return None;
            }
            if let Some(times) = r["times"].as_i64() {
                if times <= 0 {
                    return None;
                }
                r["times"] = json!(times - 1);
            }
            Some(GitOutput { code: r["code"].as_i64().unwrap_or(0) as i32, stdout: s(r, "stdout").into(), stderr: s(r, "stderr").into() })
        });
        match ruled {
            Some(answer) => answer,
            None => self.real.run(args, cwd, timeout).await,
        }
    }
}

struct FakeBridge {
    shot: PathBuf,
    ended: Mutex<Vec<String>>,
}

#[async_trait]
impl CloudBridge for FakeBridge {
    fn launch(&self, _body: &CreateRunBody) -> BridgeLaunch {
        BridgeLaunch { section: "## Bridge".into(), notes: vec!["read one file".into()] }
    }
    async fn act(&self, _task: &str, req: &BridgeRequest) -> ActionResult {
        if req.token != "good" {
            return ActionResult { status: 401, media: None, note: "wrong token".into() };
        }
        let _ = std::fs::write(&self.shot, "PNGDATA");
        ActionResult { status: 200, media: Some(self.shot.to_string_lossy().into_owned()), note: format!("shot of {}", req.url) }
    }
    fn owns_media(&self, path: &str) -> bool {
        Path::new(path) == self.shot
    }
    fn end(&self, task: &str) {
        lock(&self.ended).push(task.into());
    }
}

struct Models(Value);
impl ModelCatalog for Models {
    fn newest(&self, family: &str) -> String {
        s(&self.0, family).to_owned()
    }
}

#[derive(Clone, Default)]
struct Recorder(Arc<Mutex<Vec<Value>>>);
impl EventSink for Recorder {
    fn emit(&self, event: Event) {
        lock(&self.0).push(js(event));
    }
}
impl Recorder {
    fn log(&self) -> Vec<Value> {
        lock(&self.0).clone()
    }
}

fn ask_json(a: &PermissionAsk) -> Value {
    let mut out = json!({ "requestId": a.request_id, "toolName": a.tool_name });
    if let Some(input) = &a.input {
        out["input"] = input.clone();
    }
    out
}

fn quota(v: &Value) -> Option<AccountQuota> {
    v.is_object().then(|| AccountQuota {
        five_hour: v["fiveHour"].as_f64(),
        seven_day: v["sevenDay"].as_f64(),
        resets_at_ms: v["resetsAtMs"].as_i64(),
        week_resets_at_ms: v["weekResetsAtMs"].as_i64(),
    })
}

fn failure(e: &CloudError) -> Value {
    json!({ "error": { "message": e.message(), "reason": e.reason(), "status": e.status(), "account": e.account() } })
}
fn failed(message: &str) -> Value {
    json!({ "error": { "message": message, "reason": null, "status": null, "account": null } })
}
fn answer<T: serde::Serialize>(r: Result<T, CloudError>) -> Value {
    r.map_or_else(|e| failure(&e), ok)
}
fn ok<T: serde::Serialize>(v: T) -> Value {
    json!({ "ok": v })
}

fn at(v: i64) -> (Arc<AtomicI64>, Clock) {
    let t = Arc::new(AtomicI64::new(v));
    let c = t.clone();
    (t, Arc::new(move || c.load(Ordering::SeqCst)))
}
fn step_time(t: &AtomicI64, step: &Value) {
    if let Some(now) = step["at"].as_i64() {
        t.store(now, Ordering::SeqCst);
    }
}

fn rotation(config: &Arc<Mutex<Value>>, now: Clock, told: Arc<AtomicU32>) -> CloudAccountRotation {
    let accounts: Vec<SwitcherAccount> = list(&lock(config)["accounts"])
        .iter()
        .map(|a| SwitcherAccount { name: s(a, "name").into(), label: opt(a, "label"), tier: opt(a, "tier"), priority: a["priority"].as_f64().unwrap_or(0.0), billing: a["billing"] == true })
        .collect();
    let (of, readings, refreshed) = (config.clone(), config.clone(), config.clone());
    CloudAccountRotation::new(RotationDeps {
        accounts: Arc::new(move || accounts.clone()),
        quota_of: Some(Arc::new(move |a| quota(&lock(&of)["quotas"][a]))),
        reading_of: Some(Arc::new(move |a| quota(&lock(&readings)["readings"][a.name.as_str()]))),
        now,
        refresh_quota: Some(Arc::new(move |a| {
            let config = refreshed.clone();
            Box::pin(async move {
                let mut c = lock(&config);
                let fresh = c["refreshed"][a.as_str()].clone();
                if fresh.is_object() {
                    c["quotas"][a.as_str()] = fresh;
                }
            })
        })),
        on_block: Some(Arc::new(move || {
            told.fetch_add(1, Ordering::SeqCst);
        })),
    })
}

fn kind(name: &str) -> AccountBlock {
    match name {
        "github" => AccountBlock::Github,
        "refused" => AccountBlock::Refused,
        _ => AccountBlock::Quota,
    }
}

fn session_input(v: &Value) -> CreateSession {
    let source = |v: &Value| CloudSource { repo: s(v, "repo").into(), revision: s(v, "revision").into() };
    CreateSession {
        title: s(v, "title").into(),
        prompt: s(v, "prompt").into(),
        source: source(&v["source"]),
        extra_sources: list(&v["extraSources"]).iter().map(source).collect(),
        delivery_branch: s(v, "deliveryBranch").into(),
        model: s(v, "model").into(),
        effort: opt(v, "effort"),
        environment_id: s(v, "environmentId").into(),
    }
}

struct Driver {
    env: Arc<Mutex<HashMap<String, String>>>,
    lines: Arc<Mutex<Vec<String>>>,
    base: ApiBase,
    fake: String,
    http: Arc<dyn Http>,
    logins: Arc<Logins>,
    accounts: HashMap<PathBuf, SwitcherAccounts>,
    creds: Arc<Scripted>,
    clock: Arc<AtomicI64>,
    now: Clock,
    models: Arc<Models>,
    runner: Option<CloudSessionRunner>,
    provider: Option<ClaudeCloudProvider>,
    workspaces: Arc<Mutex<HashMap<String, PathBuf>>>,
    chats: HashMap<i64, Recorder>,
    node: Option<CloudNode>,
    rotation: Option<Arc<CloudAccountRotation>>,
    notices: Arc<Mutex<Vec<Value>>>,
    bridge: Option<Arc<FakeBridge>>,
    root: PathBuf,
}

fn commands() -> Arc<SystemCommands> {
    Arc::new(SystemCommands::default())
}
fn git() -> SystemGit {
    SystemGit { commands: commands(), gate: None }
}

impl Driver {
    fn use_base(&self, a: &Value) {
        self.base.set(if a["real"] == true { None } else { Some(&self.fake) });
    }

    fn api(&self) -> Arc<CloudApi> {
        Arc::new(CloudApi::new(self.base.clone(), self.creds.clone(), self.http.clone()))
    }

    async fn turn(&mut self, a: &Value) -> Value {
        self.use_base(a);
        if a["fresh"] == true || self.runner.is_none() {
            self.runner = Some(CloudSessionRunner::new(self.api(), system_clock()));
        }
        let Some(runner) = &self.runner else { return failed("no runner") };
        let (o, sink, abort) = (&a["options"], Recorder::default(), Aborter::default());
        if let Some(ms) = a["abortAfterMs"].as_u64() {
            let abort = abort.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(ms)).await;
                abort.abort();
            });
        }
        let asked = Arc::new(Mutex::new(Vec::new()));
        let seen = asked.clone();
        let verdict = a["verdict"].is_object().then(|| PermissionVerdict { allow: a["verdict"]["allow"] == true, message: opt(&a["verdict"], "message"), needs_person: false });
        let options = CloudTurnOptions {
            source: CloudSource { repo: s(&o["source"], "repo").into(), revision: s(&o["source"], "revision").into() },
            delivery_branch: s(o, "deliveryBranch").into(),
            model: s(o, "model").into(),
            effort: opt(o, "effort"),
            title: opt(o, "title"),
            on_permission: verdict.map(|v| -> topics_server_remote_agents::cloud::session::DecidePermission {
                Arc::new(move |ask| {
                    lock(&seen).push(ask_json(&ask));
                    let v = v.clone();
                    Box::pin(async move { v })
                })
            }),
            poll: o["pollMs"].as_u64().map(Duration::from_millis),
            stall_ms: o["stallMs"].as_i64(),
            abort,
        };
        let result = match runner.send_turn(s(a, "key"), s(a, "message"), &sink, &options).await {
            Ok(r) => js(r),
            Err(e) => failure(&e),
        };
        let asked = lock(&asked).clone();
        ok(json!({ "result": result, "log": sink.log(), "asked": asked }))
    }

    fn open_node(&mut self, c: &Value) {
        self.use_base(c);
        lock(&self.notices).clear();
        self.rotation = c["rotation"].is_object().then(|| Arc::new(rotation(&Arc::new(Mutex::new(c["rotation"].clone())), self.now.clone(), Arc::default())));
        self.bridge = (c["bridge"] == true).then(|| Arc::new(FakeBridge { shot: self.root.join("shot.png"), ended: Mutex::default() }));
        let (checkout, env, notices) = (c["checkout"].as_str().map(PathBuf::from), self.env.clone(), self.notices.clone());
        let choose = c["choose"].as_u64().map(|most| -> ChooseAccounts {
            Arc::new(move |_, accounts, load_of| accounts.iter().filter(|a| u64::from(load_of(a).live) < most).cloned().collect())
        });
        let why = opt(c, "waitReason");
        self.node = Some(CloudNode::new(CloudNodeDeps {
            api: self.api(),
            repo_path_of_task: Arc::new(move |_| checkout.clone()),
            git: Arc::new(RuledGit { rules: Mutex::new(list(&c["git"])), real: git() }),
            commands: commands(),
            models: self.models.clone(),
            companion_repos: Arc::new(move || lock(&env).get("TOPICS_CLOUD_COMPANION_REPOS").cloned().unwrap_or_default()),
            temp_dir: std::env::temp_dir(),
            now: self.now.clone(),
            stall_ms: c["stallMs"].as_i64(),
            state_path: c["statePath"].as_str().map(PathBuf::from),
            notify: Some(Arc::new(move |n| lock(&notices).push(js(n)))),
            repo_refusal_ms: c["repoRefusalMs"].as_i64(),
            slots_every_ms: c["slotsEveryMs"].as_i64(),
            slots_hold_ms: c["slotsHoldMs"].as_i64(),
            bridge: self.bridge.clone().map(|b| b as Arc<dyn CloudBridge>),
            rotation: self.rotation.clone().map(|r| r as Arc<dyn AccountRotation>),
            choose_accounts: choose,
            wait_reason: why.map(|why| -> Arc<dyn Fn(Option<&str>) -> Option<String> + Send + Sync> {
                Arc::new(move |slug| Some(format!("{why} {}", slug.unwrap_or("null"))))
            }),
        }));
    }

    async fn node_op(&mut self, op: &str, a: &Value) -> Value {
        let Some(node) = &self.node else { return failed("no node") };
        let run_id = s(a, "runId");
        match op {
            "createRun" => match serde_json::from_value::<CreateRunBody>(a["body"].clone()) {
                Ok(body) => answer(node.create_run(&body).await),
                Err(e) => failed(&e.to_string()),
            },
            "readRun" => answer(node.read_run(run_id).await),
            "cancelRun" => answer(node.cancel_run(run_id).await),
            "fetchBundle" => answer(node.fetch_bundle(run_id).map(|b| match b {
                BundleResult::Empty => json!({ "empty": true }),
                BundleResult::Bytes(bytes) => json!({ "empty": false, "bytes": base64(&bytes) }),
            })),
            "fetchMedia" => ok(node.fetch_media(s(a, "path")).await.map(|b| String::from_utf8_lossy(&b).into_owned())),
            "probe" => {
                node.probe_environment(a["everyMs"].as_i64()).await;
                ok(Value::Null)
            }
            "noteRepo" => {
                node.note_repo(s(a, "slug"));
                ok(Value::Null)
            }
            "measure" => {
                node.slots().measure_if_due().await;
                ok(Value::Null)
            }
            "blockWeek" => ok(node.block_account_for_week(s(a, "account"), s(a, "why"), a["until"].as_i64().unwrap_or(0))),
            _ => {
                let slug = s(a, "slug");
                let accounts: Vec<Value> =
                    strings(&a["accounts"]).iter().map(|x| json!([x, node.live_count_of(x), node.load_of(x), node.repo_refused_until(x, slug)])).collect();
                ok(json!({
                    "environment": node.environment_ready(), "live": node.live_count(), "slots": node.slots().snapshot(),
                    "refusal": node.repo_refusal(slug), "notices": *lock(&self.notices),
                    "ended": self.bridge.as_ref().map(|b| lock(&b.ended).clone()).unwrap_or_default(),
                    "order": self.rotation.as_ref().map(|r| r.order()), "accounts": accounts,
                }))
            }
        }
    }

    async fn provider_op(&mut self, op: &str, a: &Value) -> Value {
        if op == "open" {
            self.use_base(a);
            let creds = Arc::new(AccountCredentials { logins: self.logins.clone(), account: opt(a, "account") });
            let workspaces = self.workspaces.clone();
            self.provider = Some(ClaudeCloudProvider::new(ClaudeCloudDeps {
                api: Arc::new(CloudApi::new(self.base.clone(), creds.clone(), self.http.clone())),
                creds,
                git: Arc::new(git()),
                commands: commands(),
                models: self.models.clone(),
                workspace_of: Arc::new(move |key| lock(&workspaces).get(key).cloned()),
                model: opt(a, "model"),
                now: system_clock(),
            }));
            return ok(Value::Null);
        }
        let Some(provider) = &self.provider else { return failed("no provider") };
        let chat = a["chat"].as_i64().unwrap_or(0);
        match op {
            "workspace" => {
                lock(&self.workspaces).insert(s(a, "key").into(), s(a, "path").into());
            }
            "info" => return ok(json!({ "name": provider.name(), "capabilities": provider.capabilities(), "connected": provider.connected() })),
            "start" => provider.start(),
            "stop" => provider.stop().await,
            "send" => {
                let sink = Recorder::default();
                self.chats.insert(chat, sink.clone());
                let r = provider.send_chat(s(a, "key"), s(a, "message"), Arc::new(sink), SendOptions { model: opt(a, "model") }).await;
                return match r {
                    Ok(r) => ok(json!({ "sent": r.run_id.is_some() })),
                    Err(e) => failed(&e),
                };
            }
            "wait" => {
                let sink = self.chats.entry(chat).or_default().clone();
                let ends = a["ends"].as_u64().unwrap_or(1) as usize;
                let over = || sink.log().iter().filter(|e| matches!(s(e, "type"), "done" | "error" | "aborted")).count() >= ends;
                for _ in 0..2_000 {
                    if over() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                return ok(sink.log());
            }
            "abort" => provider.abort(s(a, "key"), "user").await,
            "diagnose" => return ok(provider.diagnose().await),
            _ => return provider.complete().await.map_or_else(|e| failed(&e), ok),
        }
        ok(Value::Null)
    }

    async fn api_op(&self, a: &Value) -> Value {
        self.use_base(a);
        let api = self.api();
        let args = list(&a["args"]);
        let arg = |i: usize| args.get(i).and_then(Value::as_str);
        let sid = arg(0).unwrap_or_default();
        match s(a, "method") {
            "accountKey" => ok(api.account_key().await),
            "defaultEnvironmentId" => answer(api.default_environment_id(arg(0)).await.map(|e| json!({ "id": e.id, "account": e.account }))),
            "createSession" => answer(api.create_session(&session_input(args.first().unwrap_or(&Value::Null)), arg(1)).await),
            "setPermissionMode" => {
                api.set_permission_mode(sid, arg(1).unwrap_or_default(), arg(2)).await;
                ok(Value::Null)
            }
            "getSession" => answer(api.get_session(sid, arg(1)).await),
            "events" => answer(api.events(sid, arg(1), arg(2)).await.map(|p| {
                let mut out = json!({ "data": p.data, "has_more": p.has_more });
                if let Some(last) = p.last_id {
                    out["last_id"] = last.into();
                }
                out
            })),
            "sendMessage" => answer(api.send_message(sid, arg(1).unwrap_or_default(), arg(2)).await),
            "stopSession" => answer(api.stop_session(sid, arg(1)).await),
            _ => answer(api.respond_permission(sid, arg(1).unwrap_or_default(), args.get(2) == Some(&Value::Bool(true)), arg(3), arg(4)).await),
        }
    }

    async fn gate(&self, a: &Value) -> Value {
        let (t, now) = at(0);
        let queue = |v: &Value| Arc::new(Mutex::new(VecDeque::from(list(v))));
        let probe = |v: &Value| CloudProbe { present: v["present"] == true, locked: v["locked"] == true, skipped: v["skipped"].is_string() || v["skipped"] == true };
        let (reads, later) = (queue(&a["reads"]), queue(&a["later"]));
        let (lines, told) = (Arc::new(Mutex::new(Vec::<String>::new())), Arc::new(AtomicU32::new(0)));
        let (sink, bell) = (lines.clone(), told.clone());
        // A read answers only at `settled`: otherwise a worker thread could end it
        // between two `recheck` steps, which Bun's single thread never did.
        let release = Arc::new(tokio::sync::watch::channel(()).0);
        let held = release.clone();
        let gate = CloudGate::new(CloudGateDeps {
            read: Arc::new(move || probe(&lock(&reads).pop_front().unwrap_or_default())),
            read_async: a["later"].is_array().then(|| -> Arc<dyn Fn() -> topics_server_remote_agents::cloud::BoxFuture<Result<CloudProbe, String>> + Send + Sync> {
                Arc::new(move || {
                    let next = lock(&later).pop_front().unwrap_or_default();
                    let mut answer = held.subscribe();
                    Box::pin(async move {
                        let _ = answer.changed().await;
                        opt(&next, "error").map_or_else(|| Ok(probe(&next)), Err)
                    })
                })
            }),
            log: Arc::new(move |m| lock(&sink).push(m.into())),
            quiet: a["quiet"] == true,
            now,
        });
        gate.on_enabled(move || {
            bell.fetch_add(1, Ordering::SeqCst);
        });
        let mut out = Vec::new();
        for step in list(&a["steps"]) {
            step_time(&t, &step);
            match s(&step, "do") {
                "recheck" => out.push(json!(gate.recheck())),
                "settled" => {
                    release.send_replace(());
                    gate.settled().await;
                }
                _ => {}
            }
            out.push(json!([gate.enabled(), told.load(Ordering::SeqCst)]));
        }
        let lines = lock(&lines).clone();
        ok(json!({ "out": out, "lines": lines }))
    }

    async fn slots(&self, a: &Value) -> Value {
        let (t, now) = at(1_000);
        let measures = Arc::new(Mutex::new(VecDeque::from(list(&a["measures"]))));
        let queue = measures.clone();
        // A measurement ends only once every caller of its step has asked, as in one turn of the JavaScript loop.
        let asked = Arc::new(tokio::sync::Semaphore::new(0));
        let door = asked.clone();
        let slots = CloudSlots::new(
            now,
            Arc::new(move || {
                let (next, door) = (lock(&queue).pop_front().unwrap_or_default(), door.clone());
                Box::pin(async move {
                    let _open = door.acquire().await;
                    if let Some(why) = opt(&next, "fail") {
                        return Err(CloudError::Other(why));
                    }
                    let refusal = next["refusal"].is_object().then(|| {
                        let message = s(&next["refusal"], "message").to_owned();
                        match next["refusal"]["status"].as_u64() {
                            Some(status) => CloudError::Api { status: status as u16, message },
                            None => CloudError::Other(message),
                        }
                    });
                    Ok(next.is_object().then(|| SlotMeasure { accepted: next["accepted"].as_u64().unwrap_or(0) as usize, refusal }))
                })
            }),
            a["everyMs"].as_i64(),
            a["holdMs"].as_i64(),
        );
        let mut out = Vec::new();
        for step in list(&a["steps"]) {
            step_time(&t, &step);
            match step["measure"].as_u64() {
                None => {}
                Some(1) => tokio::join!(slots.measure_if_due(), async { asked.add_permits(1) }).0,
                Some(_) => tokio::join!(slots.measure_if_due(), slots.measure_if_due(), slots.measure_if_due(), async { asked.add_permits(1) }).0,
            }
            asked.forget_permits(1);
            if let Some(why) = step["refuse"].as_str() {
                slots.quota_refused(why);
            }
            let mut seen = js(slots.snapshot());
            seen["now"] = json!(slots.slots());
            seen["left"] = json!(lock(&measures).len());
            out.push(seen);
        }
        ok(out)
    }

    async fn rotation(&self, a: &Value) -> Value {
        let (t, now) = at(1_000);
        let (config, told) = (Arc::new(Mutex::new(a["config"].clone())), Arc::new(AtomicU32::new(0)));
        let r = rotation(&config, now, told.clone());
        let mut out = Vec::new();
        for step in list(&a["steps"]) {
            step_time(&t, &step);
            if step["quotas"].is_object() {
                lock(&config)["quotas"] = step["quotas"].clone();
            }
            if step["refresh"] == true {
                r.refresh().await;
            }
            if let Some(account) = step["block"].as_str() {
                r.block(account, kind(s(&step, "kind")), s(&step, "why"), step["until"].as_i64());
            }
            out.push(json!({ "order": r.order(), "rows": r.rows(&|x| x.len() as u32), "told": told.load(Ordering::SeqCst) }));
        }
        ok(out)
    }

    async fn cached_quota(&self, a: &Value) -> Value {
        let (t, now) = at(0);
        let reads = Arc::new(Mutex::new(VecDeque::from(list(&a["reads"]))));
        let queue = reads.clone();
        let read = CachedQuotaReader::new(
            Arc::new(move |_| {
                let next = lock(&queue).pop_front().unwrap_or_default();
                Box::pin(async move { if next == "fail" { Err("no".into()) } else { Ok(quota(&next)) } })
            }),
            a["ttlMs"].as_i64(),
            now,
        );
        let mut out = Vec::new();
        for step in list(&a["steps"]) {
            step_time(&t, &step);
            if let Some(name) = step["refresh"].as_str() {
                read.refresh(name).await;
            }
            out.push(quota_json(read.get(s(&step, "get"))));
            read.refresh(s(&step, "get")).await;
        }
        let left = lock(&reads).len();
        ok(json!({ "out": out, "left": left }))
    }

    fn load(&self, a: &Value) -> Value {
        let runs = |v: &Value| -> Vec<LoadedRun> {
            let each = |(sid, r): (&String, &Value)| LoadedRun {
                sid: sid.clone(),
                account: opt(r, "account"),
                started_at: r["startedAt"].as_i64(),
                over: r["done"] == true || r["finished"] == true || r["refused"].is_string(),
            };
            v.as_object().into_iter().flatten().map(each).collect()
        };
        let (persisted, live) = (runs(&a["persisted"]), runs(&a["runs"]));
        let load = AccountLoad::new(at(a["now"].as_i64().unwrap_or(0)).1, Arc::new(move || persisted.clone()), Arc::new(move || live.clone()));
        let mut held = VecDeque::new();
        let mut out = Vec::new();
        for step in list(&a["steps"]) {
            if let Some(account) = step["reserve"].as_str() {
                held.push_back(load.reserve(account));
            }
            if step["release"] == true {
                held.pop_front();
            }
            out.push(js(load.of(s(&step, "of"))));
        }
        ok(out)
    }

    fn refusals(&self, a: &Value) -> Value {
        let (t, now) = at(0);
        let r = RepoRefusals::new(now, a["holdMs"].as_i64());
        let step = |step: Value| {
            step_time(&t, &step);
            let account = step["account"].as_str();
            if let Some(slug) = step["refuse"].as_str() {
                r.refuse(account, slug);
                return Value::Null;
            }
            if let Some(slug) = step["live"].as_str() {
                return js(r.live(account, slug));
            }
            let accounts: Vec<Option<String>> = list(&step["accounts"]).iter().map(|v| v.as_str().map(str::to_owned)).collect();
            js(r.of_all(&accounts, s(&step, "all")))
        };
        ok(list(&a["steps"]).into_iter().map(step).collect::<Vec<_>>())
    }

    fn capacity(&self, a: &Value) -> Value {
        let i = &a["input"];
        let paces = list(&i["pace"]);
        let pace = paces.iter().map(|p| CloudAccountPace {
            account: s(p, "account").into(),
            used_pct: p["usedPct"].as_f64().unwrap_or(0.0),
            rate_per_hour: p["ratePerHour"].as_f64().unwrap_or(0.0),
            allowed_per_hour: p["allowedPerHour"].as_f64().unwrap_or(0.0),
            resets_at_ms: p["resetsAtMs"].as_i64(),
            over: p["over"] == true,
        });
        let input = CloudCapacityInput {
            live_sessions: i["liveSessions"].as_i64().unwrap_or(0),
            quota_left: i["quotaLeft"].as_f64(),
            off_reason: opt(i, "offReason"),
            measured_slots: i["measuredSlots"].as_i64(),
            slots_reason: opt(i, "slotsReason"),
            accounts: None,
            pace: pace.collect(),
        };
        ok(cloud_capacity(input, i["slots"].as_i64()))
    }

    async fn run(&mut self, op: &str, a: &Value) -> Value {
        if let Some(op) = op.strip_prefix("node.") {
            if op == "open" {
                self.open_node(a);
                return ok(Value::Null);
            }
            return self.node_op(op, a).await;
        }
        if let Some(op) = op.strip_prefix("provider.") {
            return self.provider_op(op, a).await;
        }
        let events = list(&a["events"]);
        let dirs = strings(&a["dirs"]);
        let unlocked = a["unlocked"].as_bool();
        match op {
            "logs" => ok(std::mem::take(&mut *lock(&self.lines))),
            "env" => {
                for (k, v) in a["set"].as_object().into_iter().flatten() {
                    match v.as_str() {
                        Some(v) => lock(&self.env).insert(k.clone(), v.into()),
                        None => lock(&self.env).remove(k),
                    };
                }
                ok(Value::Null)
            }
            "clock" => {
                step_time(&self.clock, a);
                ok(Value::Null)
            }
            "creds" => {
                *lock(&self.creds.best) = opt(a, "best");
                *lock(&self.creds.fail) = opt(a, "fail");
                ok(Value::Null)
            }
            "applyEvents" => {
                let (sink, mut st) = (Recorder::default(), TurnState::default());
                let asks: Vec<Value> = events.iter().filter_map(|ev| apply_event(ev, &mut st, &sink)).map(|a| ask_json(&a)).collect();
                let mut state = json!({ "text": st.text, "tools": sorted(&st.tools), "asked": sorted(&st.asked), "done": st.done });
                for (key, value) in [("deliveredBranch", st.delivered_branch), ("deliveredUrl", st.delivered_url)] {
                    if let Some(value) = value {
                        state[key] = value.into();
                    }
                }
                ok(json!({ "log": sink.log(), "asks": asks, "state": state }))
            }
            "isPermissionAsk" => ok(is_permission_ask(&a["event"])),
            "decidePermission" => ok(decide_cloud_permission(s(a, "tool"))),
            "watchPush" => {
                let mut run = PushWatch::default();
                events.iter().for_each(|ev| watch_push(&mut run, ev));
                ok(json!({ "calls": sorted(&run.push_calls), "denied": run.push_denied }))
            }
            "sessionPrompt" => match serde_json::from_value::<CreateRunBody>(a["body"].clone()) {
                Ok(body) => ok(session_prompt(&body, s(a, "branch"), s(a, "revision"), s(a, "bridge"))),
                Err(e) => failed(&e.to_string()),
            },
            "modelFor" => ok(cloud_model_for(a["selection"].as_str(), self.models.as_ref())),
            "companions" => ok(companion_sources(s(a, "text"), a["own"].as_str(), s(a, "configured"))
                .iter()
                .map(|c| json!({ "repo": c.repo, "revision": c.revision }))
                .collect::<Vec<_>>()),
            "slug" => ok(resolve_github_slug(s(a, "origin"), commands().as_ref()).await),
            "bridgeRequests" => ok(parse_bridge_requests(s(a, "text"))),
            "isCloudBaseUrl" => ok(is_cloud_base_url(a["url"].as_str())),
            "configDirs" => ok(self.logins.env().cloud_config_dirs()),
            "keychainService" => ok(dir_keychain_service(s(a, "dir"))),
            "capacity" => self.capacity(a),
            "offReason" => {
                let env = a["env"].is_object().then(|| EnvironmentStatus { ok: a["env"]["ok"] == true, reason: s(&a["env"], "reason").into() });
                let n = |key: &str| a[key].as_u64().unwrap_or(0) as usize;
                ok(cloud_off_reason(a["enabled"] == true, a["switchedOff"] == true, n("configDirs"), env.as_ref(), n("switcherAccounts")))
            }
            "quotaText" => ok(is_quota_text(s(a, "text"))),
            "blockMs" => {
                let ms = |k: AccountBlock| k.default_ms();
                ok(json!({ "quota": ms(AccountBlock::Quota), "github": ms(AccountBlock::Github), "refused": ms(AccountBlock::Refused) }))
            }
            "listAccounts" => {
                let lines = self.lines.clone();
                let dir = PathBuf::from(s(a, "dir"));
                let fresh = || SwitcherAccounts::new(dir.clone(), Arc::new(move |m| lock(&lines).push(m.into())));
                ok(self.accounts.entry(dir.clone()).or_insert_with(fresh).list())
            }
            "resolveAccount" => ok(self.logins.resolve_cloud_account(a["wanted"].as_str())),
            "readDirLogin" => ok(self.logins.read_dir_login(s(a, "dir")).await),
            "pickDirLogin" => ok(self.logins.pick_dir_login(&dirs).await),
            "renewedDirLogin" => ok(self.logins.renewed_dir_login(s(a, "dir")).await),
            "chooseDirLogin" => {
                let choice = self.logins.choose_dir_login(&dirs).await;
                ok(json!({ "choice": choice, "quotaLeft": self.logins.cloud_quota_left() }))
            }
            "credentials" => {
                self.use_base(a);
                match self.logins.credentials_for(a["account"].as_str(), a["pin"].as_str()).await {
                    Ok(c) => ok(json!({ "accessToken": c.access_token, "orgUuid": c.org_uuid, "accountId": c.account_id })),
                    Err(e) => failed(&e),
                }
            }
            "accountQuota" => match self.logins.switcher_account_quota(s(a, "account")).await {
                Ok(q) => ok(quota_json(q)),
                Err(e) => failed(&e),
            },
            "probe" => {
                let timeout = Duration::from_millis(a["timeoutMs"].as_u64().unwrap_or(5_000));
                ok(cloud_credentials_probe(&self.logins, &move || unlocked, timeout).await)
            }
            "bootProbe" => ok(cloud_credentials_boot_probe(&self.logins, &move || unlocked).await),
            "refusals" => self.refusals(a),
            "gate" => self.gate(a).await,
            "slots" => self.slots(a).await,
            "rotation" => self.rotation(a).await,
            "load" => self.load(a),
            "cachedQuota" => self.cached_quota(a).await,
            "api" => self.api_op(a).await,
            "measureSlots" => {
                self.use_base(a);
                let max = a["max"].as_u64().unwrap_or(32) as usize;
                let r = measure_cloud_slots(self.api(), s(a, "repo"), max, &system_clock()).await;
                answer(r.map(|r| json!({ "accepted": r.accepted, "refusal": r.refusal.as_ref().map(CloudError::message) })))
            }
            "turn" => self.turn(a).await,
            other => failed(&format!("unknown operation {other}")),
        }
    }
}

fn quota_json(q: Option<AccountQuota>) -> Value {
    js(q)
}

fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().fold(0u32, |n, b| n << 8 | u32::from(*b)) << (8 * (3 - chunk.len()));
        for i in 0..4 {
            let digit = ALPHABET[(n >> (18 - 6 * i) & 63) as usize];
            out.push(if i > chunk.len() { '=' } else { char::from(digit) });
        }
    }
    out
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let fake = std::env::var("PARITY_API")?;
    let root = std::env::current_dir()?;
    let home = PathBuf::from(std::env::var(if cfg!(windows) { "USERPROFILE" } else { "HOME" })?);
    let env: Arc<Mutex<HashMap<String, String>>> = Arc::new(Mutex::new(std::env::vars().collect()));
    let lines = Arc::new(Mutex::new(Vec::new()));
    let (vars, sink) = (env.clone(), lines.clone());
    let log: Log = Arc::new(move |m| lock(&sink).push(m.into()));
    let http: Arc<dyn Http> = Arc::new(FakeNet { api: fake.clone(), http: ReqwestHttp::new()? });
    let base = ApiBase::default();
    let logins = Arc::new(Logins::new(LoginsDeps {
        // The Keychain code runs on every POSIX system, against the fake `security` of the test.
        env: CloudEnv { vars: Arc::new(move |k| lock(&vars).get(k).cloned()), home, macos: !cfg!(windows) },
        base: base.clone(),
        commands: commands(),
        http: http.clone(),
        usage_url: USAGE_URL.into(),
        now: system_clock(),
        log,
    }));
    let (clock, now) = at(0);
    let mut driver = Driver {
        env,
        lines,
        base,
        fake,
        http,
        logins,
        accounts: HashMap::new(),
        creds: Arc::default(),
        clock,
        now,
        models: Arc::new(Models(serde_json::from_str(&std::env::var("PARITY_MODELS")?)?)),
        runner: None,
        provider: None,
        workspaces: Arc::default(),
        chats: HashMap::new(),
        node: None,
        rotation: None,
        notices: Arc::default(),
        bridge: None,
        root,
    };
    println!("ready");
    let mut input = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = input.next_line().await? {
        let message: Value = serde_json::from_str(&line)?;
        println!("{}", driver.run(s(&message, "op"), &message["args"]).await);
    }
    Ok(())
}
