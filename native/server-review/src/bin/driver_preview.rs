//! Runs the `preview` group on scripted hosts, one JSON question per line. For
//! `parity/preview.test.ts`, which asks Bun the same and compares every call the
//! code made to its host.

use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_review::api::preview::*;
use topics_server_review::ports::preview::*;

#[derive(Default)]
struct Script {
    answers: HashMap<String, Vec<Value>>,
    asked: HashMap<String, usize>,
    trace: Vec<Value>,
    /// Virtual milliseconds.
    now: i64,
    /// Abort when this method is asked for the n-th time.
    abort_on: Option<(String, usize)>,
}

#[derive(Clone)]
struct Scripted {
    script: Arc<Mutex<Script>>,
    setup: Arc<Value>,
    signal: AbortSignal,
}

impl Scripted {
    fn new(setup: &Value) -> Self {
        let mut script = Script::default();
        for (name, list) in setup["answers"].as_object().into_iter().flatten() {
            script.answers.insert(name.clone(), list.as_array().cloned().unwrap_or_default());
        }
        script.abort_on = setup["abortOn"].as_array().map(|on| (text(&on[0]), on[1].as_u64().unwrap_or(1) as usize));
        Self { script: Arc::new(Mutex::new(script)), setup: Arc::new(setup.clone()), signal: AbortSignal::default() }
    }

    fn state(&self) -> MutexGuard<'_, Script> {
        self.script.lock().unwrap()
    }

    fn record(&self, event: Value) {
        self.state().trace.push(event);
    }

    /// The scripted answers in turn; the last one repeats.
    fn ask(&self, name: &str, args: Value) -> HostResult<Value> {
        let (answer, abort) = {
            let mut state = self.state();
            state.trace.push(json!([name, args]));
            let asked = state.asked.entry(name.to_owned()).or_default();
            *asked += 1;
            let asked = *asked;
            let list = state.answers.get(name).map(Vec::as_slice).unwrap_or_default();
            let answer = list.get(asked - 1).or(list.last()).cloned().unwrap_or(Value::Null);
            (answer, state.abort_on.as_ref().is_some_and(|(on, nth)| on == name && *nth == asked))
        };
        if abort {
            self.signal.abort();
        }
        match answer.get("throw") {
            Some(message) => Err(HostError(text(message))),
            None => Ok(answer),
        }
    }
}

fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

fn some_text(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}

fn worktree(value: Value) -> Option<PreviewWorktree> {
    value.is_object().then(|| PreviewWorktree {
        id: text(&value["id"]),
        abs_path: text(&value["absPath"]),
        branch_name: some_text(&value["branchName"]),
        project_id: text(&value["projectId"]),
        mode: text(&value["mode"]),
    })
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().map(text).collect()
}

fn command(value: Value) -> Option<PreviewCommand> {
    value.is_object().then(|| PreviewCommand {
        cmd: strings(&value["cmd"]),
        prepare: value["prepare"].as_array().into_iter().flatten().map(strings).collect(),
        deep_link_file: some_text(&value["deepLinkFile"]),
        prepare_timeout_ms: value["prepareTimeoutMs"].as_i64(),
        ready_timeout_ms: value["readyTimeoutMs"].as_i64(),
        deep_link_path: text(&value["deepLinkPath"]),
        env: value["env"].as_object().into_iter().flatten().map(|(k, v)| (k.clone(), text(v))).collect(),
    })
}

struct Process {
    host: Scripted,
    number: usize,
    spec: Value,
    killed: Mutex<bool>,
}

impl PreviewProcess for Process {
    fn pid(&self) -> Option<u32> {
        self.spec["pid"].as_u64().map(|pid| pid as u32)
    }
    fn alive(&self) -> bool {
        !*self.killed.lock().unwrap() && self.spec["diesAt"].as_i64().is_none_or(|at| self.host.state().now < at)
    }
    fn kill(&self) -> HostResult<()> {
        self.host.record(json!(["kill", self.number]));
        *self.killed.lock().unwrap() = true;
        match some_text(&self.spec["killThrows"]) {
            Some(message) => Err(HostError(message)),
            None => Ok(()),
        }
    }
    fn tail(&self) -> String {
        text(&self.spec["tail"])
    }
}

impl PreviewHost for Scripted {
    async fn worktree_of(&self, task_id: &str) -> HostResult<Option<PreviewWorktree>> {
        self.ask("worktreeOf", json!([task_id])).map(worktree)
    }
    async fn worktree_of_topic(&self, topic_id: &str) -> HostResult<Option<PreviewWorktree>> {
        self.ask("worktreeOfTopic", json!([topic_id])).map(worktree)
    }
    async fn touches_interface(&self, wt: &PreviewWorktree) -> HostResult<bool> {
        self.ask("touchesInterface", json!([wt.abs_path])).map(|v| v == true)
    }
    fn resolve_command(&self, source_id: &str, wt: &PreviewWorktree) -> HostResult<Option<PreviewCommand>> {
        self.ask("resolveCommand", json!([source_id, wt.abs_path])).map(command)
    }
    async fn admit_chat_preview(&self) -> HostResult<Option<String>> {
        self.ask("admitChatPreview", json!([])).map(|v| some_text(&v))
    }
    fn spawn(&self, argv: &[String], cwd: &str, env: &BTreeMap<String, String>) -> HostResult<Arc<dyn PreviewProcess>> {
        let spec = self.ask("spawn", json!([argv, cwd, env]))?;
        let number = self.state().asked["spawn"];
        Ok(Arc::new(Process { host: self.clone(), number, spec, killed: Mutex::default() }))
    }
    async fn run_step(&self, argv: &[String], cwd: &str, env: &BTreeMap<String, String>, timeout_ms: i64, _: Option<&AbortSignal>) -> HostResult<StepOutcome> {
        let answer = self.ask("runStep", json!([argv, cwd, env, timeout_ms]))?;
        Ok(StepOutcome { ok: answer["ok"] == true, tail: text(&answer["tail"]) })
    }
    async fn kill_tree(&self, pid: u32) -> HostResult<()> {
        self.ask("killTree", json!([pid])).map(drop)
    }
    async fn listener_pid(&self, port: u16) -> HostResult<Option<u32>> {
        self.ask("listenerPid", json!([port])).map(|v| v.as_u64().map(|pid| pid as u32))
    }
    async fn process_cwd(&self, pid: u32) -> HostResult<Option<String>> {
        self.ask("processCwd", json!([pid])).map(|v| some_text(&v))
    }
    async fn real_path(&self, path: &str) -> Option<String> {
        self.record(json!(["realPath", [path]]));
        let real = &self.setup["realPaths"][path];
        real.as_str().map(str::to_owned)
    }
    async fn known_worktree_paths(&self) -> HostResult<Vec<String>> {
        self.ask("knownWorktreePaths", json!([])).map(|v| strings(&v))
    }
    async fn protected_pids(&self) -> HostResult<Vec<u32>> {
        self.ask("protectedPids", json!([])).map(|v| v.as_array().into_iter().flatten().filter_map(Value::as_u64).map(|pid| pid as u32).collect())
    }
    async fn register_process(&self, e: &RegisteredPreview) {
        let _ = self.ask("registerProcess", json!([e.source_id, e.port, e.pid, e.command, e.cwd]));
    }
    async fn unregister_process(&self, source_id: &str) {
        let _ = self.ask("unregisterProcess", json!([source_id]));
    }
    async fn probe(&self, url: &str) -> HostResult<bool> {
        self.ask("probe", json!([url])).map(|v| v == true)
    }
    async fn fetch_page(&self, url: &str) -> Option<PreviewPage> {
        let page = self.ask("fetchPage", json!([url])).ok()?;
        page.is_object().then(|| PreviewPage { status: page["status"].as_u64().unwrap_or(0) as u16, body: text(&page["body"]) })
    }
    fn read_deep_link(&self, file: &str) -> HostResult<Option<String>> {
        self.ask("readDeepLink", json!([file])).map(|v| some_text(&v))
    }
    fn ensure_media_dir(&self) -> HostResult<()> {
        self.ask("ensureMediaDir", json!([])).map(drop)
    }
    async fn screenshot(&self, url: &str, out_path: &str, width: u32) -> HostResult<bool> {
        self.ask("screenshot", json!([url, out_path, width])).map(|v| v == true)
    }
    fn screenshot_failure(&self) -> Option<String> {
        self.ask("screenshotFailure", json!([])).ok().and_then(|v| some_text(&v))
    }
    fn blank_shot(&self, path: &str) -> HostResult<bool> {
        self.ask("blankShot", json!([path])).map(|v| v == true)
    }
    async fn empty_app_shell(&self, url: &str) -> bool {
        self.ask("emptyAppShell", json!([url])).is_ok_and(|v| v == true)
    }
    async fn current_output_url(&self, task_id: &str) -> HostResult<Option<String>> {
        self.ask("currentOutputUrl", json!([task_id])).map(|v| some_text(&v))
    }
    async fn set_output_url(&self, task_id: &str, url: Option<&str>) -> HostResult<()> {
        self.ask("setOutputUrl", json!([task_id, url])).map(drop)
    }
    async fn current_preview_image(&self, task_id: &str) -> HostResult<Option<String>> {
        self.ask("currentPreviewImage", json!([task_id])).map(|v| some_text(&v))
    }
    async fn set_preview_image(&self, task_id: &str, path: &str) -> HostResult<()> {
        self.ask("setPreviewImage", json!([task_id, path])).map(drop)
    }
    async fn retire_preview(&self, task_id: &str, reason: &str) -> HostResult<()> {
        self.ask("retirePreview", json!([task_id, reason])).map(drop)
    }
    async fn add_review_note(&self, task_id: &str, note: ReviewNote) -> HostResult<()> {
        let kind = match note.kind {
            NoteKind::ReviewNote => "review-note",
            NoteKind::Service => "service",
        };
        self.ask("addReviewNote", json!([task_id, note.content, note.media, kind, note.replaces])).map(drop)
    }
    async fn post_chat_message(&self, topic_id: &str, content: &str, media: &[String]) -> HostResult<()> {
        self.ask("postChatMessage", json!([topic_id, content, media])).map(drop)
    }
    fn holds_own_evidence(&self, current: Option<&str>, explain: bool) -> bool {
        !explain && strings(&self.setup["ownEvidence"]).iter().any(|own| Some(own.as_str()) == current)
    }
    async fn needs_visual_proof(&self, task_id: &str, wt: &PreviewWorktree) -> HostResult<bool> {
        self.ask("needsVisualProof", json!([task_id, wt.abs_path])).map(|v| v == true)
    }
    async fn write_visual_proof(&self, r: VisualProofRequest<'_>) -> HostResult<Option<String>> {
        self.ask("writeVisualProof", json!([r.task_id, r.wt.abs_path, r.url, r.unavailable_reason])).map(|v| some_text(&v["failure"]))
    }
    fn log(&self, message: &str, error: Option<&str>) {
        self.record(json!(["log", message, error]));
    }
    async fn port_free(&self, port: u16) -> HostResult<bool> {
        // A real probe suspends: another boot can run meanwhile.
        tokio::task::yield_now().await;
        self.ask("portFree", json!([port])).map(|v| v == true)
    }
    fn now_ms(&self) -> i64 {
        self.state().now
    }
    async fn sleep(&self, ms: u64) {
        self.state().now += ms as i64;
        tokio::task::yield_now().await;
    }
    fn load_per_core(&self) -> f64 {
        self.setup["load"].as_f64().unwrap_or(0.0)
    }
}

struct NoCommands(Scripted);

impl TopicCommands for NoCommands {
    fn stop_topic_command_processes(&self, topic_id: &str) {
        self.0.record(json!(["stopTopicCommandProcesses", [topic_id]]));
    }
}

async fn manager_step(manager: &PreviewManager<Scripted>, wiring: &ChatPreviewWiring<Scripted, NoCommands>, step: &Value) -> Value {
    let id = text(&step[1]);
    match step[0].as_str().unwrap_or_default() {
        "prepare" => {
            let signal = (step[2]["signal"] == true).then(|| manager.host().signal.clone());
            manager.prepare_for_review(&id, PrepareOptions { explain: step[2]["explain"] == true, signal }).await;
        }
        "both" => {
            tokio::join!(Box::pin(manager_step(manager, wiring, &step[1])), Box::pin(manager_step(manager, wiring, &step[2])));
        }
        "chat" => manager.ensure_for_chat(&id, step[2]["auto"] == true).await,
        "turn" => manager.note_chat_turn(&id),
        "button" => wiring.ensure_chat_preview(&id).await,
        "turnEnd" => wiring.on_chat_turn_end(&id, step[2] == true),
        "stopTopic" => wiring.stop_topic_processes_and_preview(&id),
        "stopPreview" => wiring.stop_topic_preview(&id),
        "teardown" => manager.teardown(&id).await,
        "teardownAll" => manager.teardown_all().await,
        "settled" => manager.abort_settled(&manager.host().signal).await,
        "sweep" => return json!(manager.sweep_orphans().await),
        "advance" => manager.host().state().now += step[1].as_i64().unwrap_or(0),
        "wait" => tokio::time::sleep(Duration::from_millis(step[1].as_u64().unwrap_or(0))).await,
        other => panic!("unknown step {other}"),
    }
    Value::Null
}

async fn run_manager(setup: &Value) -> Value {
    let host = Scripted::new(setup);
    let config = &setup["config"];
    let range = &config["portRange"];
    let manager = PreviewManager::new(
        host.clone(),
        PreviewConfig {
            media_dir: text(&config["mediaDir"]),
            port_range: Some((range[0].as_u64().unwrap_or(0) as u16, range[1].as_u64().unwrap_or(0) as u16)),
            chat_idle_ms: config["chatIdleMs"].as_u64(),
            max_chat_previews: config["maxChatPreviews"].as_u64().map(|n| n as usize),
            ready_timeout_ms: config["readyTimeoutMs"].as_i64(),
            ready_poll_ms: config["readyPollMs"].as_u64(),
        },
    );
    let wiring = ChatPreviewWiring::new(NoCommands(host.clone()));
    if setup["lateManager"] != true {
        wiring.set_manager(manager.clone());
    }
    for step in setup["steps"].as_array().into_iter().flatten() {
        let result = manager_step(&manager, &wiring, step).await;
        let chats: Vec<Value> = manager.list_chats().iter().map(|c| json!([c.topic_id, c.port, c.url])).collect();
        host.record(json!(["done", step, result, chats]));
    }
    let trace = std::mem::take(&mut host.state().trace);
    json!(trace)
}

struct Engine(Scripted);
struct Browser {
    host: Scripted,
    number: usize,
}
struct Page {
    host: Scripted,
    number: usize,
}

impl CaptureEngine for Engine {
    type Browser = Browser;
    async fn load(&self) -> HostResult<()> {
        self.0.ask("load", json!([])).map(drop)
    }
    async fn launch(&self) -> HostResult<Browser> {
        self.0.ask("launch", json!([]))?;
        let number = self.0.state().asked["launch"];
        Ok(Browser { host: self.0.clone(), number })
    }
    async fn install(&self) -> HostResult<i32> {
        self.0.ask("install", json!([])).map(|v| v.as_i64().unwrap_or(0) as i32)
    }
}

impl CaptureBrowser for Browser {
    type Page = Page;
    fn is_connected(&self) -> bool {
        !self.host.state().asked.contains_key(&format!("gone{}", self.number))
    }
    async fn new_context(&self, width: u32, height: u32) -> HostResult<Page> {
        self.host.ask("newContext", json!([self.number, width, height]))?;
        let number = self.host.state().asked["newContext"];
        Ok(Page { host: self.host.clone(), number })
    }
    async fn close(&self) -> HostResult<()> {
        self.host.state().asked.insert(format!("gone{}", self.number), 1);
        self.host.ask("close", json!([self.number])).map(drop)
    }
}

impl CapturePage for Page {
    async fn open_page(&self) -> HostResult<()> {
        self.host.ask("newPage", json!([self.number])).map(drop)
    }
    async fn goto(&self, url: &str, timeout_ms: u64) -> HostResult<()> {
        self.host.ask("goto", json!([self.number, url, timeout_ms])).map(drop)
    }
    async fn screenshot(&self, path: &str, jpeg_quality: Option<u8>) -> HostResult<()> {
        let kind = if jpeg_quality.is_some() { "jpeg" } else { "png" };
        self.host.ask("screenshot", json!([self.number, path, kind, jpeg_quality])).map(drop)
    }
    async fn inner_text(&self) -> HostResult<String> {
        self.host.ask("innerText", json!([self.number])).map(|v| text(&v))
    }
    async fn close(&self) -> HostResult<()> {
        self.host.ask("closeContext", json!([self.number])).map(drop)
    }
}

async fn browser_step(browser: &PreviewBrowser<Engine>, host: &Scripted, step: &Value) -> Value {
    match step[0].as_str().unwrap_or_default() {
        "shot" => {
            let format = match step[4].as_u64() {
                Some(quality) => ShotFormat::Jpeg(quality as u8),
                None => ShotFormat::Png,
            };
            json!(browser.screenshot(&text(&step[1]), &text(&step[2]), step[3].as_u64().unwrap_or(0) as u32, format).await)
        }
        "shell" => json!(browser.empty_app_shell(&text(&step[1])).await),
        "close" => {
            browser.close().await;
            Value::Null
        }
        "both" => {
            let (a, b) = tokio::join!(Box::pin(browser_step(browser, host, &step[1])), Box::pin(browser_step(browser, host, &step[2])));
            json!([a, b])
        }
        "crash" => {
            host.state().asked.insert(format!("gone{}", step[1]), 1);
            Value::Null
        }
        "wait" => {
            tokio::time::sleep(Duration::from_millis(step[1].as_u64().unwrap_or(0))).await;
            Value::Null
        }
        other => panic!("unknown step {other}"),
    }
}

async fn run_browser(setup: &Value) -> Value {
    let host = Scripted::new(setup);
    let logged = host.clone();
    let options = PreviewBrowserOptions {
        idle: Duration::from_millis(setup["idleMs"].as_u64().unwrap_or(60_000)),
        settle: Duration::ZERO,
        log: Box::new(move |message, error| logged.record(json!(["log", message, error]))),
    };
    let browser = PreviewBrowser::new(Engine(host.clone()), options);
    for step in setup["steps"].as_array().into_iter().flatten() {
        let result = browser_step(&browser, &host, step).await;
        host.record(json!(["done", step, result, browser.last_failure()]));
    }
    let trace = std::mem::take(&mut host.state().trace);
    json!(trace)
}

struct Runner(Scripted);

impl CommandRunner for Runner {
    async fn run(&self, argv: &[String], timeout: Duration) -> RunResult {
        let answer = self.0.ask("run", json!([argv, timeout.as_millis() as u64])).unwrap_or_default();
        RunResult { code: answer["code"].as_i64().unwrap_or(0) as i32, out: text(&answer["out"]), timed_out: answer["timedOut"] == true }
    }
}

async fn run_install(setup: &Value) -> Value {
    let host = Scripted::new(setup);
    let logged = host.clone();
    let deadlines = InstallDeadlines { stock: Duration::from_millis(1), step: Duration::from_millis(2) };
    let log = move |message: &str| logged.record(json!(["log", message]));
    let code = install_webkit(&strings(&setup["playwright"]), &Runner(host.clone()), deadlines, &log).await;
    host.record(json!(["done", code.ok()]));
    let trace = std::mem::take(&mut host.state().trace);
    json!(trace)
}

struct Tools<'a>(&'a Value);

impl ProjectTools for Tools<'_> {
    fn install_argv(&self, dir: &str) -> Vec<String> {
        assert_eq!(dir, self.0["worktree"]);
        strings(&self.0["install"])
    }
    fn run_script_argv(&self, dir: &str, script: &str) -> Vec<String> {
        assert_eq!(dir, self.0["worktree"]);
        strings(&self.0["run"]).into_iter().chain([script.to_owned()]).collect()
    }
    fn package_manager_missing(&self, _: &str) -> bool {
        self.0["missing"] == true
    }
    fn which(&self, bin: &str) -> Option<String> {
        some_text(&self.0["which"][bin])
    }
}

fn run_command(setup: &Value) -> Value {
    let env = |name: &str| some_text(&setup["env"][name]);
    match resolve_preview_command(&text(&setup["worktree"]), &env, &Tools(setup)) {
        Some(c) => json!({
            "cmd": c.cmd, "prepare": c.prepare, "deepLinkFile": c.deep_link_file, "readyTimeoutMs": c.ready_timeout_ms,
            "deepLinkPath": c.deep_link_path,
        }),
        None => Value::Null,
    }
}

struct Git;

impl GitOut for Git {
    async fn git_out(&self, cwd: &str, args: &[&str]) -> String {
        let out = tokio::process::Command::new("git").args(args).current_dir(cwd).output().await;
        out.map(|out| String::from_utf8_lossy(&out.stdout).into_owned()).unwrap_or_default()
    }
}

async fn answer(question: &Value) -> Value {
    let input = &question["input"];
    match question["ask"].as_str().unwrap_or_default() {
        "manager" => run_manager(input).await,
        "browser" => run_browser(input).await,
        "install" => run_install(input).await,
        "command" => run_command(input),
        "view" => json!(pick_preview_view(&strings(input)).map(PreviewView::as_str)),
        "kind" => json!(preview_type_of(&text(input)).map(|t| json!({ "kind": t.kind.as_str(), "mime": t.mime }))),
        "interface" => json!(is_interface_file(&text(input))),
        "url" => json!([is_local_url(&text(input)), names_no_page(&text(input))]),
        "page" => {
            let page = PreviewPage { status: input["status"].as_u64().unwrap_or(0) as u16, body: text(&input["body"]) };
            json!([is_evidence_page(&page), is_placeholder_page(&page.body)])
        }
        "range" => json!(preview_port_range(input.as_str())),
        "dryRun" => json!(parse_dry_run(&text(input)).map(|plan| json!({ "dir": plan.dir, "urls": plan.urls }))),
        "changed" => {
            let (cwd, main_ref) = (text(&input["cwd"]), text(&input["mainRef"]));
            json!([changed_files_of_worktree(&Git, &cwd, &main_ref).await, worktree_touches_interface(&Git, &cwd, &main_ref).await])
        }
        "bounded" => {
            let ran = run_bounded(&strings(&input["argv"]), Duration::from_millis(input["timeoutMs"].as_u64().unwrap_or(0))).await;
            json!({ "code": ran.code, "out": ran.out, "timedOut": ran.timed_out })
        }
        "constants" => json!({
            "slot": PREVIEW_NOTE_SLOT, "proofSlot": VISUAL_PROOF_NOTE_SLOT, "none": NO_RELEVANT_PAGE, "marker": DEEP_LINK_MARKER,
            "scripts": PREVIEW_SCRIPT_CANDIDATES, "contract": PREVIEW_CONTRACT_READY_MS, "node": PREVIEW_ON_NODE_READY_MS,
            "chat": chat_source_id("x"),
        }),
        other => panic!("unknown question {other}"),
    }
}

fn main() -> std::io::Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    for line in std::io::stdin().lock().lines() {
        let question: Value = serde_json::from_str(&line?)?;
        let reply = runtime.block_on(answer(&question));
        let mut out = std::io::stdout().lock();
        writeln!(out, "{reply}")?;
        out.flush()?;
    }
    Ok(())
}
