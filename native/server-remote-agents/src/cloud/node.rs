//! Claude's cloud as a NODE of the remote lane: a card with the «Cloud Claude»
//! machine runs in a cloud session, and only the polling stays on this side. The
//! lane mirrors state and comments, plants the delivered branch and requeues;
//! this file translates its calls into those of the sessions API.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use super::account_load::{AccountLoad, Load, LoadedRun};
use super::accounts::{AccountBlock, AccountRotation};
use super::api::{CloudApi, CloudError, CloudSource, CreateSession, Environment};
use super::capacity::EnvironmentStatus;
use super::commands::{Commands, Git};
use super::events::{blocks, is_permission_ask, text};
use super::flight::Flight;
use super::origin::{cloud_model_for, companion_sources, resolve_github_slug, ModelCatalog};
use super::permission_policy::decide_cloud_permission;
use super::push_refusal::{watch_push, PushWatch};
use super::repo_refusals::{RepoRefusal, RepoRefusals};
use super::declared_wait::declared_wait;
use super::doing::DoingWatch;
use topics_server_tasks::pure::task_session_peek::TaskSessionDoing;
use super::session_prompt::{session_prompt, CreateRunBody};
use super::slots::{is_quota_refusal, measure_cloud_slots, CloudSlots, Measure, SlotProbe, CLOUD_SLOTS_CEILING};
use super::{js, lock, Clock};

/// The base_url of the cloud's `machines` row: not an address, a placeholder.
pub const CLOUD_NODE_BASE_URL: &str = "claude-cloud://";
pub const CLOUD_NODE_HOST: &str = "claude-cloud";
pub const CLOUD_NODE_NAME: &str = "Cloud Claude";
/// The lane refuses a node without a token: here authentication is the Claude Code login.
pub const CLOUD_NODE_TOKEN: &str = "claude-cloud";

pub fn is_cloud_base_url(base_url: Option<&str>) -> bool {
    base_url.is_some_and(|u| u.starts_with(CLOUD_NODE_BASE_URL))
}

/// A closed action the session asked the Mac bridge for (`services/mac-bridge.ts`).
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct BridgeRequest {
    pub action: String,
    pub token: String,
    pub url: String,
}

pub fn parse_bridge_requests(text: &str) -> Vec<BridgeRequest> {
    static REQUEST: LazyLock<Option<Regex>> =
        LazyLock::new(|| Regex::new(r"\[\[mac-bridge (screenshot) token=([A-Za-z0-9_\-.]+) url=(\S+?)\]\]").ok());
    let Some(re) = REQUEST.as_ref() else { return Vec::new() };
    let part = |c: &regex::Captures<'_>, i: usize| c.get(i).map(|m| m.as_str().to_owned()).unwrap_or_default();
    re.captures_iter(text).map(|c| BridgeRequest { action: part(&c, 1), token: part(&c, 2), url: part(&c, 3) }).collect()
}

/// What a closed action answered: 200 with the file it wrote, or a refusal.
#[derive(Clone, Debug, PartialEq)]
pub struct ActionResult {
    pub status: u16,
    pub media: Option<String>,
    pub note: String,
}

#[derive(Clone, Debug, Default)]
pub struct BridgeLaunch {
    /// Joins the first message: the card's files, the token, how to ask.
    pub section: String,
    /// The audit lines of the reads.
    pub notes: Vec<String>,
}

/// The Mac bridge as the cloud node sees it: present only while it is on.
#[async_trait]
pub trait CloudBridge: Send + Sync {
    fn launch(&self, body: &CreateRunBody) -> BridgeLaunch;
    async fn act(&self, task_id: &str, request: &BridgeRequest) -> ActionResult;
    /// Which local files the lane may fetch back as attachments.
    fn owns_media(&self, path: &str) -> bool;
    /// The run is over: the card's token stops working.
    fn end(&self, _task_id: &str) {}
}

/// One owner-facing notice per cause: `key` names it, so it is never sent twice while it lasts.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Notice {
    pub key: String,
    pub title: String,
    pub body: String,
}

pub type LoadOf<'a> = &'a dyn Fn(&str) -> Load;
pub type ChooseAccounts = Arc<dyn Fn(&str, &[String], LoadOf<'_>) -> Vec<String> + Send + Sync>;

pub struct CloudNodeDeps {
    pub api: Arc<CloudApi>,
    /// The card's checkout, to build the bundle of the delivered branch.
    pub repo_path_of_task: Arc<dyn Fn(&str) -> Option<PathBuf> + Send + Sync>,
    pub git: Arc<dyn Git>,
    /// For `ssh -G` on an aliased origin.
    pub commands: Arc<dyn Commands>,
    pub models: Arc<dyn ModelCatalog>,
    /// `TOPICS_CLOUD_COMPANION_REPOS`, read at each launch.
    pub companion_repos: Arc<dyn Fn() -> String + Send + Sync>,
    pub temp_dir: PathBuf,
    pub now: Clock,
    /// Silence after which an unfinished session is stalled (default 15 min).
    pub stall_ms: Option<i64>,
    /// Where live runs are kept between restarts: the lane requeues a card without
    /// cancelling anything, and this makes `create_run` idempotent on the card.
    pub state_path: Option<PathBuf>,
    pub notify: Option<Arc<dyn Fn(Notice) + Send + Sync>>,
    /// How long a refusal about one repository holds (default 6 h).
    pub repo_refusal_ms: Option<i64>,
    /// Pace of the seat measurements and first quota hold (see [`CloudSlots`]).
    pub slots_every_ms: Option<i64>,
    pub slots_hold_ms: Option<i64>,
    /// Absent while it is off (the default).
    pub bridge: Option<Arc<dyn CloudBridge>>,
    /// All the switcher accounts: a launch tries them in turn. Absent = the one login.
    pub rotation: Option<Arc<dyn AccountRotation>>,
    /// Of these accounts, the ones this card may launch on now, best first. Absent = as given.
    pub choose_accounts: Option<ChooseAccounts>,
    /// Why no account may take a card of this repository now, as the queue's brake says it.
    pub wait_reason: Option<Arc<dyn Fn(Option<&str>) -> Option<String> + Send + Sync>>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunComment {
    pub id: String,
    pub author: &'static str,
    pub kind: &'static str,
    pub created_at: String,
    pub content: String,
    /// Absolute local paths, fetched back by `fetch_media`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media: Option<Vec<String>>,
}

/// `NodeRunReport` (`services/node-client.ts`), with the fields the cloud fills.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunReport {
    pub status: &'static str,
    pub dispatch_state: &'static str,
    pub dispatch_error: Option<&'static str>,
    pub comments: Vec<RunComment>,
    pub delivery_branch: Option<String>,
    pub delivery_commit: Option<String>,
    pub base_sha: Option<String>,
    pub stat: Option<Value>,
    /// Why a run in review brings no branch, or what a `waiting` one waits for.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// The login that launched this session: a weekly limit belongs to it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    /// How long the declared wait asks for.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wait_minutes: Option<i64>,
    /// Time of the last cloud event.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alive_at: Option<i64>,
    /// What the live session is doing now.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doing: Option<TaskSessionDoing>,
}

impl RunReport {
    fn new(status: &'static str, dispatch_state: &'static str, comments: Vec<RunComment>) -> Self {
        Self {
            status,
            dispatch_state,
            comments,
            dispatch_error: None,
            delivery_branch: None,
            delivery_commit: None,
            base_sha: None,
            stat: None,
            reason: None,
            account: None,
            alive_at: None,
            wait_minutes: None,
            doing: None,
        }
    }

    fn working(comments: Vec<RunComment>) -> Self {
        Self::new("in_progress", "working", comments)
    }

    fn needs_input(error: &'static str, comments: Vec<RunComment>, reason: String) -> Self {
        Self { dispatch_error: Some(error), reason: Some(reason), ..Self::new("review", "needs_input", comments) }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum BundleResult {
    Empty,
    Bytes(Vec<u8>),
}

/// `account`: the login that created the session; every later call goes through it.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PersistedRun {
    task_id: String,
    origin_url: String,
    branch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    account: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    started_at: Option<i64>,
    /// The session is over and was reported: kept so a restart can report it again ([`Shared::settle`]).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    delivered: bool,
}

/// What a session left open in the background; a command wins, being the longer silence.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Background {
    Agent,
    Command,
}

/// Times the usual silence allowed while a background command is open: 45 minutes instead of 15.
const COMMAND_SILENCE: i64 = 3;
/// How every answer of the bridge to a session begins.
const BRIDGE_ANSWER: &str = "Mac bridge:";

struct Ask {
    id: String,
    tool: String,
    answered: bool,
}

struct CloudRun {
    base: PersistedRun,
    cursor: Option<String>,
    /// The lane swallows the first report: it stays empty on purpose.
    reported: bool,
    done: bool,
    doing: DoingWatch,
    background: Option<Background>,
    /// A turn ended well while background work was at it: an update, not the delivery.
    held_result: bool,
    /// A session taken up after a restart is being read again from its first event.
    replaying: bool,
    failed: bool,
    result_text: String,
    result_id: Option<String>,
    pushes: PushWatch,
    bridge_asks: Vec<BridgeRequest>,
    /// Bridge lines for the thread, written on the next report.
    bridge_notes: Vec<RunComment>,
    /// Branches the session itself says it pushed, in order.
    pushed_branches: Vec<String>,
    /// In the order they were asked.
    asks: Vec<Ask>,
    last_event_at: i64,
    /// Consecutive rounds in which origin did not answer.
    origin_fails: u32,
    /// A card the cloud cannot take: it closes in review with the reason, without a session.
    refused: Option<String>,
    /// Finished and delivered: a cancel afterwards must not archive it.
    finished: bool,
    bundle: Option<BundleResult>,
}

impl CloudRun {
    fn new(base: PersistedRun, now: i64) -> Self {
        Self {
            base,
            cursor: None,
            reported: false,
            done: false,
            doing: DoingWatch::default(),
            background: None,
            held_result: false,
            replaying: false,
            failed: false,
            result_text: String::new(),
            result_id: None,
            pushes: PushWatch::default(),
            bridge_asks: Vec::new(),
            bridge_notes: Vec::new(),
            pushed_branches: Vec::new(),
            asks: Vec::new(),
            last_event_at: now,
            origin_fails: 0,
            refused: None,
            finished: false,
            bundle: None,
        }
    }

    fn over(&self) -> bool {
        self.done || self.finished || self.refused.is_some()
    }

    fn answered(&mut self, request_id: Option<&str>) {
        if let Some(ask) = self.asks.iter_mut().find(|a| Some(a.id.as_str()) == request_id) {
            ask.answered = true;
        }
    }

    fn apply(&mut self, ev: &Value, with_bridge: bool) {
        watch_push(&mut self.pushes, ev);
        self.doing.watch(ev);
        let kind = text(ev, "type").unwrap_or_default();
        let subtype = text(ev, "subtype");
        if with_bridge && kind == "assistant" && !js::truthy(ev.get("parent_tool_use_id")) {
            let said = blocks(ev).iter().filter(|b| text(b, "type") == Some("text")).filter_map(|b| text(b, "text"));
            self.bridge_asks.extend(said.flat_map(parse_bridge_requests));
        }
        // Read again from the start: a request the previous process already answered is not run twice.
        if self.replaying && kind == "user" && ev.get("message").is_some_and(|m| m.to_string().contains(BRIDGE_ANSWER)) && !self.bridge_asks.is_empty() {
            self.bridge_asks.remove(0);
        }
        match kind {
            "system" if subtype == Some("background_tasks_changed") && ev.get("tasks").is_some_and(Value::is_array) => {
                let open = |kind: &str| ev["tasks"].as_array().is_some_and(|t| t.iter().any(|t| text(t, "task_type") == Some(kind)));
                self.background = if open("local_bash") {
                    Some(Background::Command)
                } else {
                    open("local_agent").then_some(Background::Agent)
                };
            }
            "result" => {
                // The turn ends each time the session waits for its background work, whose end wakes it
                // again: taking the first end as the delivery collects half a job.
                self.held_result = subtype == Some("success") && self.background.is_some();
                self.done = !self.held_result;
                self.failed = subtype != Some("success");
                if let Some(result) = text(ev, "result") {
                    self.result_text = result.to_owned();
                }
                if let Some(id) = text(ev, "uuid") {
                    self.result_id = Some(id.to_owned());
                }
            }
            // `vcs_state_changed` with kind «push» is what a real session emits;
            // `code_change_published` is the older name.
            "system" if subtype == Some("code_change_published") || (subtype == Some("vcs_state_changed") && text(ev, "kind") == Some("push")) => {
                if let Some(branch) = text(ev, "branch").filter(|b| !self.pushed_branches.iter().any(|p| p == b)) {
                    self.pushed_branches.push(branch.to_owned());
                }
            }
            "control_request" if is_permission_ask(ev) => {
                let Some(id) = text(ev, "request_id") else { return };
                let tool = js::string_or(ev.get("request").and_then(|r| r.get("tool_name")), "tool");
                match self.asks.iter_mut().find(|a| a.id == id) {
                    Some(ask) => (ask.tool, ask.answered) = (tool, false),
                    None => self.asks.push(Ask { id: id.to_owned(), tool, answered: false }),
                }
            }
            // The session withdrew the question: it is no longer waiting for anyone.
            "control_cancel_request" => self.answered(text(ev, "request_id")),
            "control_response" => self.answered(ev.get("response").and_then(|r| text(r, "request_id"))),
            _ => {}
        }
    }
}

type Run = Arc<Mutex<CloudRun>>;

struct EnvAnswer {
    ok: bool,
    reason: String,
    account: Option<String>,
}

#[derive(Default)]
struct Account {
    /// Does this account have an active cloud environment? `None` = no definite answer yet.
    env: Option<EnvAnswer>,
    env_asked_at: Option<i64>,
    /// The account that would launch right now: every answer here is about it.
    current: Option<String>,
    asked_at: Option<i64>,
    /// Causes already announced to the owner and still true.
    announced: HashSet<String>,
    /// A repository the account reaches: the measurement opens its probes on it.
    probe_repo: Option<String>,
}

/// Whoever counts what the sessions that ended lately have burnt.
pub type EndedHook = Arc<dyn Fn(&str, i64) + Send + Sync>;

struct Shared {
    deps: CloudNodeDeps,
    runs: Arc<Mutex<HashMap<String, Run>>>,
    account: Arc<Mutex<Account>>,
    refusals: Arc<RepoRefusals>,
    load: AccountLoad,
    slots: CloudSlots,
    /// One writer at a time of the state file.
    disk: Mutex<()>,
    /// Told `(account, started_at)` of each session leaving the live ones.
    on_ended: Mutex<Option<EndedHook>>,
    /// Two launches never both take an account's last room.
    choosing: Mutex<()>,
}

/// Clones share the same node.
#[derive(Clone)]
pub struct CloudNode {
    shared: Arc<Shared>,
    probing: Flight,
}

const ORIGIN_RETRIES: u32 = 10;
/// An origin that does not answer must not stop the round of all remote cards.
const GIT_TIMEOUT: Duration = Duration::from_secs(60);
const ACCOUNT_EVERY_MS: i64 = 60_000;

fn load_persisted(path: Option<&Path>) -> Map<String, Value> {
    let read = path.and_then(|p| std::fs::read(p).ok());
    match read.and_then(|bytes| serde_json::from_slice(&bytes).ok()) {
        Some(Value::Object(all)) => all,
        _ => Map::new(),
    }
}

fn persisted_run(all: &Map<String, Value>, sid: &str) -> Option<PersistedRun> {
    all.get(sid).and_then(|v| serde_json::from_value(v.clone()).ok())
}

/// Words for a person: the repository the account cannot reach, and what to do.
fn repo_refused_message(slug: &str, account: Option<&str>) -> String {
    let whose = account.filter(|a| !a.is_empty()).map(|a| format!(" per l'account {a}")).unwrap_or_default();
    format!(
        "L'app GitHub di Claude non ha accesso al repository {slug}{whose}: il cloud non può clonarlo. Dai all'app l'accesso al repository (impostazioni GitHub) o cambia account."
    )
}

/// A folder only this user reads, as `mkdtemp` makes it: it will hold the card's code.
fn private_dir(path: &Path) -> std::io::Result<()> {
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)
}

/// The temporary repository of a bundle, gone however the work ends.
struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

impl Shared {
    fn now(&self) -> i64 {
        (self.deps.now)()
    }

    fn run(&self, sid: &str) -> Option<Run> {
        lock(&self.runs).get(sid).cloned()
    }

    fn persisted(&self) -> Map<String, Value> {
        load_persisted(self.deps.state_path.as_deref())
    }

    fn save(&self, all: &Map<String, Value>) -> std::io::Result<()> {
        let Some(path) = &self.deps.state_path else { return Ok(()) };
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let mut tmp = path.clone().into_os_string();
        tmp.push(".tmp");
        std::fs::write(&tmp, serde_json::to_string_pretty(all)?)?;
        std::fs::rename(&tmp, path)
    }

    fn persist(&self, sid: &str, run: &PersistedRun) -> Result<(), CloudError> {
        let _writer = lock(&self.disk);
        let mut all = self.persisted();
        let saved = serde_json::to_value(run).and_then(|value| {
            all.insert(sid.to_owned(), value);
            Ok(self.save(&all))
        });
        saved.map_err(std::io::Error::from).and_then(|r| r).map_err(|e| CloudError::Other(e.to_string()))
    }

    /// A finished session stays readable until the board cancels it: a restart between this
    /// report and the delivery written on the card reads it again, instead of an unknown run
    /// answered «working» for ever.
    /// A session leaving the live ones: the pace still sees its burn for a few
    /// hours. Delivered ones were counted at `settle`.
    fn ended(&self, run: &PersistedRun) {
        let hook = lock(&self.on_ended).clone();
        if let (Some(hook), Some(account), Some(started_at), false) = (hook, run.account.as_deref(), run.started_at, run.delivered) {
            hook(account, started_at);
        }
    }

    fn settle(&self, sid: &str) -> Result<(), CloudError> {
        match persisted_run(&self.persisted(), sid) {
            Some(run) => {
                self.ended(&run);
                self.persist(sid, &PersistedRun { delivered: true, ..run })
            }
            None => Ok(()),
        }
    }

    fn forget(&self, sid: &str) -> Result<(), CloudError> {
        let _writer = lock(&self.disk);
        let mut all = self.persisted();
        if let Some(run) = persisted_run(&all, sid) {
            self.ended(&run);
        }
        if all.shift_remove(sid).is_some() {
            self.save(&all).map_err(|e| CloudError::Other(e.to_string()))?;
        }
        Ok(())
    }

    fn note(&self, id: String, content: String) -> RunComment {
        RunComment { id, author: "system", kind: "service", created_at: js::iso(self.now()), content, media: None }
    }

    fn delivery(&self, run: &CloudRun, sid: &str, content: String) -> RunComment {
        RunComment {
            id: run.result_id.clone().unwrap_or_else(|| format!("result-{sid}")),
            author: "agent",
            kind: "delivery",
            created_at: js::iso(self.now()),
            content,
            media: None,
        }
    }

    async fn git(&self, args: &[&str], cwd: Option<&Path>) -> super::commands::GitOutput {
        self.deps.git.run(args, cwd, GIT_TIMEOUT).await
    }

    /// `Err` = origin did not answer (retry), `Ok(None)` = the branch is not there.
    async fn remote_sha(&self, origin_url: &str, reference: &str) -> Result<Option<String>, ()> {
        let r = self.git(&["ls-remote", origin_url, reference], None).await;
        if r.code != 0 {
            return Err(());
        }
        Ok(js::words(&r.stdout).first().filter(|s| !s.is_empty()).map(|s| (*s).to_owned()))
    }

    /// The branches on origin named `<branch>-<anything>`, with their tips from
    /// the SAME answer, sorted by name: the harness appends a suffix of its own.
    async fn suffixed_branches(&self, origin_url: &str, branch: &str) -> Result<Vec<(String, String)>, ()> {
        let r = self.git(&["ls-remote", origin_url, &format!("refs/heads/{branch}-*")], None).await;
        if r.code != 0 {
            return Err(());
        }
        let mut found: Vec<(String, String)> = r
            .stdout
            .split('\n')
            .filter_map(|line| {
                let words = js::words(line);
                let (sha, reference) = (words.first()?, words.get(1)?);
                let name = reference.strip_prefix("refs/heads/")?;
                (!sha.is_empty()).then(|| (name.to_owned(), (*sha).to_owned()))
            })
            .collect();
        found.sort();
        Ok(found)
    }

    async fn default_branch(&self, origin_url: &str) -> String {
        static HEAD: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"ref: refs/heads/(\S+)\s+HEAD").ok());
        let r = self.git(&["ls-remote", "--symref", origin_url, "HEAD"], None).await;
        let found = HEAD.as_ref().and_then(|re| re.captures(&r.stdout)).and_then(|c| c.get(1).map(|m| m.as_str().to_owned()));
        found.unwrap_or_else(|| "main".into())
    }

    /// Stops the session and stops following it. Best effort.
    async fn stop(&self, sid: &str) -> Result<(), CloudError> {
        let run = self.run(sid);
        let disk = persisted_run(&self.persisted(), sid);
        let (pin, task) = match &run {
            Some(run) => {
                let run = lock(run);
                (run.base.account.clone(), Some(run.base.task_id.clone()))
            }
            None => (None, None),
        };
        let pin = pin.or_else(|| disk.as_ref()?.account.clone());
        let task = task.or_else(|| disk.map(|d| d.task_id)).filter(|t| !t.is_empty());
        if let (Some(bridge), Some(task)) = (&self.deps.bridge, task) {
            bridge.end(&task);
        }
        lock(&self.runs).remove(sid);
        self.forget(sid)?;
        let _ = self.deps.api.stop_session(sid, pin.as_deref()).await;
        Ok(())
    }

    /// The bundle of the delivered branch against a commit the checkout ALREADY
    /// has: the merge-base with its HEAD. Built in a temporary bare repository
    /// that borrows the checkout's objects, so the checkout is left untouched.
    async fn prepare_bundle(&self, task_id: &str, origin_url: &str, branch: &str) -> Result<(String, BundleResult), String> {
        let repo = (self.deps.repo_path_of_task)(task_id).ok_or("questo progetto non ha un checkout su questa macchina")?;
        let dir = self.deps.temp_dir.join(format!("topics-cloud-bundle-{}", js::head(&Uuid::new_v4().simple().to_string(), 12)));
        private_dir(&dir).map_err(|e| e.to_string())?;
        let dir = TempDir(dir);
        let work = dir.0.as_path();
        let must = |args: Vec<String>, cwd: PathBuf, what: String| async move {
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            let r = self.git(&args, Some(&cwd)).await;
            if r.code == 0 {
                return Ok(js::trim(&r.stdout).to_owned());
            }
            let why = js::trim(&r.stderr);
            Err(format!("{what}: {}", if why.is_empty() { format!("exit {}", r.code) } else { why.to_owned() }))
        };
        let list = |args: &[&str]| args.iter().map(|a| (*a).to_owned()).collect::<Vec<_>>();
        // In the throwaway repo only: no automatic maintenance and none of the user's hooks. It borrows
        // the whole checkout, and a `reference-transaction` hook run per ref costs thousands of processes.
        let scratch = |args: &[&str]| list(&[&["-c", "maintenance.auto=false", "-c", "core.hooksPath=/dev/null"], args].concat());
        let tip_ref = format!("refs/heads/{branch}");
        let dir_text = work.to_string_lossy().into_owned();

        let objects = must(list(&["rev-parse", "--path-format=absolute", "--git-common-dir"]), repo.clone(), "checkout illeggibile".into()).await?;
        let local_head = must(list(&["rev-parse", "HEAD"]), repo, "HEAD del checkout".into()).await?;
        must(scratch(&["init", "--bare", "-q", &dir_text]), self.deps.temp_dir.clone(), "repo temporaneo".into()).await?;
        let alternates = format!("{}\n", Path::new(&objects).join("objects").display());
        std::fs::write(work.join("objects").join("info").join("alternates"), alternates).map_err(|e| e.to_string())?;
        // `--no-tags`: with the objects already borrowed, git would follow every tag of the repo.
        must(scratch(&["fetch", "-q", "--no-tags", origin_url, &format!("+{tip_ref}:{tip_ref}")]), work.into(), format!("fetch del ramo {branch}")).await?;
        let base = must(scratch(&["merge-base", &tip_ref, &local_head]), work.into(), "il ramo non ha storia in comune col checkout".into()).await?;
        let tip = must(scratch(&["rev-parse", &tip_ref]), work.into(), "punta del ramo".into()).await?;
        if tip == base {
            return Ok((base, BundleResult::Empty));
        }
        let file = work.join("out.bundle");
        must(scratch(&["bundle", "create", &file.to_string_lossy(), &tip_ref, &format!("^{base}")]), work.into(), "bundle".into()).await?;
        let bytes = std::fs::read(&file).map_err(|e| e.to_string())?;
        Ok((base, BundleResult::Bytes(bytes)))
    }

    fn announce(&self, key: String, title: &str, body: String) {
        if lock(&self.account).announced.insert(key.clone()) {
            if let Some(notify) = &self.deps.notify {
                notify(Notice { key, title: title.into(), body });
            }
        }
    }

    fn current_account(&self) -> Option<String> {
        lock(&self.account).current.clone()
    }

    /// A different account than the one the answers were given for: they no longer hold.
    fn sync_account(&self, account: Option<&str>) {
        let mut a = lock(&self.account);
        if account.is_none() || account == a.current.as_deref() {
            return;
        }
        let switched = a.current.is_some();
        a.current = account.map(str::to_owned);
        if a.env.as_ref().is_some_and(|e| e.account.as_deref() != account) {
            a.env = None;
            a.env_asked_at = None;
        }
        // Learning the account for the first time is not a change: what was announced stays announced.
        if switched {
            a.announced.clear();
        }
    }

    async fn refresh_account(&self) {
        let now = self.now();
        {
            let mut a = lock(&self.account);
            if a.asked_at.is_some_and(|at| now - at < ACCOUNT_EVERY_MS) {
                return;
            }
            a.asked_at = Some(now);
        }
        let account = self.deps.api.account_key().await;
        self.sync_account(account.as_deref());
    }

    fn env_answered(&self, ok: bool, reason: &str, account: Option<String>) {
        lock(&self.account).env = Some(EnvAnswer { ok, reason: reason.to_owned(), account });
    }

    fn env_asked(&self) {
        let now = self.now();
        lock(&self.account).env_asked_at = Some(now);
    }

    /// The cloud refuses the whole account: the answer is kept for it, and the owner hears once.
    fn account_refused(&self, err: &CloudError) {
        let CloudError::Setup { message, account, refused: true } = err else { return };
        let account = account.clone().or_else(|| self.current_account());
        self.sync_account(account.as_deref());
        self.env_answered(false, message, account.clone());
        let whose = account.filter(|a| !a.is_empty()).map(|a| format!(" (account {a})")).unwrap_or_default();
        self.announce(
            format!("account:{message}"),
            "Il cloud di Claude non può lavorare le card",
            format!("{message}. Controlla il login di Claude Code su questa macchina{whose} e che abbia un ambiente cloud attivo: finché non cambia, le card vanno su un'altra macchina."),
        );
    }

    async fn environment(&self) -> Result<Environment, CloudError> {
        let answer = self.deps.api.default_environment_id(None).await;
        match &answer {
            Ok(env) => {
                self.sync_account(env.account.as_deref());
                self.env_answered(true, "", self.current_account());
            }
            Err(e @ CloudError::Setup { refused: true, .. }) => self.account_refused(e),
            Err(CloudError::Setup { message, account, .. }) => self.env_answered(false, message, account.clone().or_else(|| self.current_account())),
            Err(_) => {}
        }
        self.env_asked();
        answer
    }

    fn order(&self) -> Vec<String> {
        self.deps.rotation.as_ref().map(|r| r.order()).unwrap_or_default()
    }

    /// With several accounts the node is ready when ANY of them has an active
    /// environment. False when there is no rotation: the single login is asked instead.
    async fn rotation_environment(&self) -> bool {
        let candidates = self.order();
        let Some(rotation) = self.deps.rotation.as_ref().filter(|_| !candidates.is_empty()) else { return false };
        let mut reason = "nessun account cloud ha un ambiente attivo".to_owned();
        for account in candidates {
            match self.deps.api.default_environment_id(Some(&account)).await {
                Ok(_) => {
                    self.env_answered(true, "", Some(account));
                    self.env_asked();
                    return true;
                }
                Err(CloudError::Setup { message, .. }) => {
                    rotation.block(&account, AccountBlock::Refused, &message, None);
                    reason = message;
                }
                // The network, not an answer: keep the last one.
                Err(_) => {
                    self.env_asked();
                    return true;
                }
            }
        }
        self.env_answered(false, &reason, None);
        self.env_asked();
        true
    }

    async fn probe(&self, every_ms: i64) {
        // With a rotation the answer belongs to the account that gave it, not to the one login.
        if self.order().is_empty() {
            self.refresh_account().await;
        }
        let asked = lock(&self.account).env_asked_at;
        if asked.is_some_and(|at| self.now() - at < every_ms) {
            return;
        }
        if !self.rotation_environment().await {
            let _ = self.environment().await;
        }
    }

    /// The closed actions the session asked for since the last round: each runs
    /// here, its file joins the thread, and the session hears the outcome.
    async fn run_bridge_asks(&self, sid: &str, run: &Run) {
        let Some(bridge) = &self.deps.bridge else { return };
        let (asks, task, pin) = {
            let mut run = lock(run);
            (std::mem::take(&mut run.bridge_asks), run.base.task_id.clone(), run.base.account.clone())
        };
        for req in asks {
            let res = bridge.act(&task, &req).await;
            let done = res.status == 200;
            let id = format!("bridge-{}-{sid}-{}", req.action, js::head(&Uuid::new_v4().to_string(), 8));
            let content = if done { res.note.clone() } else { format!("Ponte Mac: richiesta rifiutata ({}, {}).", res.status, res.note) };
            let mut comment = self.note(id, content);
            if done {
                comment.media = Some(res.media.into_iter().collect());
            }
            lock(run).bridge_notes.push(comment);
            let answer = if done {
                format!("{BRIDGE_ANSWER} the screenshot of {} is attached to the card's thread.", req.url)
            } else {
                format!("{BRIDGE_ANSWER} refused ({}: {}).", res.status, res.note)
            };
            // The thread already has the outcome.
            let _ = self.deps.api.send_message(sid, &answer, pin.as_deref()).await;
        }
    }

    fn register(&self, sid: &str, base: PersistedRun, notes: &[String]) -> Result<(), CloudError> {
        let mut run = CloudRun::new(base.clone(), self.now());
        run.bridge_notes = notes.iter().enumerate().map(|(i, content)| self.note(format!("bridge-pack-{sid}-{i}"), content.clone())).collect();
        lock(&self.runs).insert(sid.to_owned(), Arc::new(Mutex::new(run)));
        self.persist(sid, &base)
    }

    /// The best account not tried yet, reserved before anybody else can choose.
    fn take_account(&self, task_id: &str, open: &[String], out: &HashSet<String>) -> Option<(String, super::account_load::Reservation)> {
        let _one_at_a_time = lock(&self.choosing);
        // Chosen over ALL the accounts, as the queue's brake does, then narrowed.
        let ranked = match (&self.deps.choose_accounts, &self.deps.rotation) {
            (Some(choose), Some(rotation)) => {
                let all: Vec<String> = rotation.rows(&|_| 0).into_iter().map(|r| r.account).collect();
                choose(task_id, &all, &|a| self.load.of(a))
            }
            _ => open.to_vec(),
        };
        let account = ranked.into_iter().find(|a| open.contains(a) && !out.contains(a))?;
        let reserved = self.load.reserve(&account);
        Some((account, reserved))
    }

    /// Several accounts: each refusal moves to the next, and only when every one
    /// refused does the card see an error.
    async fn launch_in_rotation(&self, rotation: &dyn AccountRotation, body: &CreateRunBody, slug: Option<&str>, mut session: CreateSession, notes: &[String]) -> Result<String, CloudError> {
        rotation.refresh().await;
        let open = rotation.order(); // after the fresh readings: a spent account is out
        // An account that already refused this repository is not asked again until its refusal expires.
        let skipped: Vec<String> = open.iter().filter(|a| slug.is_some_and(|s| self.refusals.live(Some(a), s).is_some())).cloned().collect();
        let mut out: HashSet<String> = skipped.iter().cloned().collect();
        let mut last: Option<CloudError> = None;
        while let Some((account, _reserved)) = self.take_account(&body.origin_task_id, &open, &out) {
            out.insert(account.clone());
            let api = &self.deps.api;
            let launched = match api.default_environment_id(Some(&account)).await {
                Ok(env) => {
                    session.environment_id = env.id;
                    api.create_session(&session, Some(&account)).await
                }
                Err(e) => Err(e),
            };
            match launched {
                Ok(sid) => {
                    let base = PersistedRun {
                        task_id: body.origin_task_id.clone(),
                        origin_url: body.origin_url.clone(),
                        branch: session.delivery_branch.clone(),
                        account: Some(account),
                        started_at: Some(self.now()),
                        delivered: false,
                    };
                    self.register(&sid, base, notes)?;
                    return Ok(sid);
                }
                // About THIS card, not the account: its seats stay for every other repository.
                Err(CloudError::RepoAccess { .. }) if slug.is_some() => self.refusals.refuse(Some(&account), slug.unwrap_or_default()),
                Err(CloudError::RepoAccess { .. }) => {}
                Err(ref e) if is_quota_refusal(e) => rotation.block(&account, AccountBlock::Quota, e.message(), None),
                Err(CloudError::Setup { ref message, .. }) => rotation.block(&account, AccountBlock::Refused, message, None),
                Err(e) => return Err(e), // a network error is not the account's answer
            }
            last = launched.err();
        }
        // Accounts nobody asked are held, not refused: the card waits for them.
        let waits = open.is_empty() || open.iter().any(|a| !out.contains(a));
        if let (false, None, Some(slug), false) = (waits, &last, slug, skipped.is_empty()) {
            return Err(CloudError::RepoRefused(repo_refused_message(slug, Some(&skipped.join(", ")))));
        }
        if let (Some(CloudError::RepoAccess { account, .. }), Some(slug)) = (&last, slug) {
            let words = repo_refused_message(slug, account.as_deref());
            self.announce_repo(account.as_deref(), slug, &words);
            if !waits {
                return Err(CloudError::RepoRefused(words));
            }
        }
        let Some(last) = last.filter(|_| !waits) else {
            let why = self.deps.wait_reason.as_ref().and_then(|f| f(slug));
            return Err(CloudError::Wait(why.unwrap_or_else(|| "nessun account cloud può prendere questa card adesso".into())));
        };
        if is_quota_refusal(&last) {
            self.slots.quota_refused(last.message());
        }
        Err(CloudError::Quota(format!("nessun account cloud accetta l'avvio adesso ({})", js::head(last.message(), 120))))
    }

    fn announce_repo(&self, account: Option<&str>, slug: &str, words: &str) {
        self.announce(format!("repo:{}:{slug}", account.unwrap_or("?")), "Il cloud di Claude non raggiunge un repository", words.to_owned());
    }

    async fn launch(&self, body: &CreateRunBody, slug: Option<&str>, mut session: CreateSession, notes: &[String]) -> Result<String, CloudError> {
        // The account first: without an active environment nothing can start.
        let env = self.environment().await?;
        session.environment_id = env.id;
        let sid = match self.deps.api.create_session(&session, env.account.as_deref()).await {
            Ok(sid) => sid,
            Err(CloudError::RepoAccess { account, .. }) if slug.is_some() => {
                let slug = slug.unwrap_or_default();
                let account = account.or_else(|| self.current_account());
                self.sync_account(account.as_deref());
                self.refusals.refuse(account.as_deref(), slug);
                let words = repo_refused_message(slug, account.as_deref());
                self.announce_repo(account.as_deref(), slug, &words);
                return Err(CloudError::RepoRefused(words));
            }
            Err(e) => {
                self.account_refused(&e);
                if is_quota_refusal(&e) {
                    self.slots.quota_refused(e.message());
                    return Err(CloudError::Quota(format!("il cloud ha raggiunto il limite di uso ({})", js::head(e.message(), 120))));
                }
                return Err(e);
            }
        };
        let base = PersistedRun {
            task_id: body.origin_task_id.clone(),
            origin_url: body.origin_url.clone(),
            branch: session.delivery_branch,
            account: env.account.filter(|a| !a.is_empty()),
            started_at: Some(self.now()),
            delivered: false,
        };
        self.register(&sid, base, notes)?;
        Ok(sid)
    }

    /// A session of a previous process: after a restart the lane goes back to reading the run
    /// its card names, and never asks to create it again.
    fn resume(&self, sid: &str) -> Option<Run> {
        let base = persisted_run(&self.persisted(), sid)?;
        let mut run = CloudRun::new(base, self.now());
        run.replaying = true;
        Some(lock(&self.runs).entry(sid.to_owned()).or_insert_with(|| Arc::new(Mutex::new(run))).clone())
    }

    async fn read(&self, sid: &str) -> Result<RunReport, CloudError> {
        let Some(run) = self.run(sid).or_else(|| self.resume(sid)) else { return Ok(RunReport::working(Vec::new())) };
        let (first, refused, pin) = {
            let mut run = lock(&run);
            (!std::mem::replace(&mut run.reported, true), run.refused.clone(), run.base.account.clone())
        };
        if let Some(why) = refused {
            if first {
                return Ok(RunReport::working(Vec::new()));
            }
            lock(&self.runs).remove(sid);
            let comments = vec![self.note(format!("refused-{sid}"), format!("Non parte nel cloud: {why}."))];
            return Ok(RunReport::needs_input("cloud_refused", comments, why));
        }
        let api = &self.deps.api;
        loop {
            let cursor = lock(&run).cursor.clone();
            let page = api.events(sid, cursor.as_deref(), pin.as_deref()).await?;
            let mut run = lock(&run);
            if page.last_id.is_some() {
                run.cursor = page.last_id;
            }
            for ev in &page.data {
                run.apply(ev, self.deps.bridge.is_some());
            }
            if !page.data.is_empty() {
                run.last_event_at = self.now();
            }
            if !page.has_more {
                break;
            }
        }
        {
            let mut run = lock(&run);
            run.replaying = false;
            // A finished session needs no answer, and a message would start it again.
            if run.done {
                run.bridge_asks.clear();
            }
        }
        let link = format!("https://claude.ai/code/{sid}");
        let mut comments = Vec::new();
        self.run_bridge_asks(sid, &run).await;
        if !first {
            comments.append(&mut lock(&run).bridge_notes);
        }
        // Ordinary tools are allowed at once; only what needs a person's words becomes a question in the thread.
        let asks: Vec<(String, String)> = lock(&run).asks.iter().filter(|a| !a.answered).map(|a| (a.id.clone(), a.tool.clone())).collect();
        for (id, tool) in asks {
            let verdict = decide_cloud_permission(&tool);
            if api.respond_permission(sid, &id, verdict.allow, verdict.message.as_deref(), pin.as_deref()).await.is_err() {
                continue;
            }
            lock(&run).answered(Some(&id));
            if verdict.needs_person && !first {
                comments.push(self.note(format!("ask-{id}"), format!("La sessione cloud voleva chiederti qualcosa ({tool}): ho risposto di scegliere da sola. Guardala su {link}")));
            }
        }
        if first {
            return Ok(RunReport { doing: Some(lock(&run).doing.doing()), ..RunReport::working(comments) });
        }

        let (done, held, background, waiting, last_event_at) = {
            let run = lock(&run);
            (run.done, run.held_result, run.background, run.asks.iter().any(|a| !a.answered), run.last_event_at)
        };
        // A command is silent while it runs, and a dev server never ends: a longer cap.
        let stall_ms = self.deps.stall_ms.unwrap_or(15 * 60_000);
        let silence_ms = if background == Some(Background::Command) { stall_ms * COMMAND_SILENCE } else { stall_ms };
        // An open question is not silence: the session is waiting, it is not stalled.
        let silent = !waiting && self.now() - last_event_at > silence_ms;
        // Work that never reports back: what the session said last is its delivery, not a stall.
        if !done && held && silent {
            lock(&run).done = true;
        } else if !done {
            if !silent {
                return Ok(RunReport { alive_at: Some(last_event_at), doing: Some(lock(&run).doing.doing()), ..RunReport::working(comments) });
            }
            let minutes = js::minutes(silence_ms);
            self.stop(sid).await?;
            comments.push(self.note(format!("stall-{sid}"), format!("La sessione cloud non manda eventi da {minutes} minuti: l'ho fermata. Guardala su {link}")));
            return Ok(RunReport::needs_input("cloud_session_stalled", comments, format!("la sessione cloud è rimasta muta per {minutes} minuti")));
        }
        self.deliver(sid, &run, comments, &link).await
    }

    /// The session is over: finds what it pushed and prepares it for the lane.
    async fn deliver(&self, sid: &str, run: &Run, mut comments: Vec<RunComment>, link: &str) -> Result<RunReport, CloudError> {
        let (base, failed, result, pushed, denied) = {
            let run = lock(run);
            (run.base.clone(), run.failed, run.result_text.clone(), run.pushed_branches.clone(), run.pushes.push_denied)
        };
        if let Some(bridge) = &self.deps.bridge {
            bridge.end(&base.task_id);
        }
        if failed {
            lock(&self.runs).remove(sid);
            self.settle(sid)?;
            let why = if result.is_empty() { ".".into() } else { format!(": {result}") };
            comments.push(self.delivery(&lock(run), sid, format!("La sessione cloud è finita con un errore{why}\n\nSessione: {link}")));
            return Ok(RunReport::needs_input("cloud_session_failed", comments, "la sessione cloud è finita con un errore".into()));
        }
        // The delivered branch is looked up on origin. What the session says it
        // pushed (the latest first) outranks the name we asked for.
        let mut names: Vec<&String> = Vec::new();
        for name in pushed.iter().rev().chain([&base.branch]) {
            if !name.is_empty() && !names.contains(&name) {
                names.push(name);
            }
        }
        let mut found: Option<(String, String)> = None;
        let mut unreachable = false;
        let mut ambiguous: Vec<String> = Vec::new();
        for name in names {
            match self.remote_sha(&base.origin_url, &format!("refs/heads/{name}")).await {
                Err(()) => unreachable = true,
                Ok(None) => {}
                Ok(Some(sha)) => {
                    found = Some((name.clone(), sha));
                    break;
                }
            }
        }
        // Neither exists: the harness may have suffixed the name we asked for.
        if found.is_none() && !unreachable && !base.branch.is_empty() {
            match self.suffixed_branches(&base.origin_url, &base.branch).await {
                Err(()) => unreachable = true,
                Ok(mut all) if all.len() == 1 => found = all.pop(),
                // Picking one would deliver somebody else's work: a person decides.
                Ok(all) => ambiguous = all.into_iter().map(|(name, _)| name).collect(),
            }
        }
        // A mute origin does not mean «branch not pushed»: retry on the next rounds.
        if found.is_none() && unreachable {
            let mut run = lock(run);
            run.origin_fails += 1;
            if run.origin_fails < ORIGIN_RETRIES {
                return Ok(RunReport::working(comments));
            }
        }
        lock(&self.runs).remove(sid);
        self.settle(sid)?;
        let wait = declared_wait(&result);
        let said = wait.as_ref().map_or(result.as_str(), |w| w.rest.as_str());
        let said = if said.is_empty() { "Sessione cloud finita." } else { said };
        let mut closing = self.delivery(&lock(run), sid, format!("{said}\n\nSessione: {link}"));
        if wait.is_some() {
            closing.kind = "comment";
        }
        comments.push(closing);
        // A wait is not a delivery: the card waits and keeps the branch. Work that did not reach origin is still an error.
        if let Some(wait) = wait.filter(|_| found.is_some() || (!unreachable && ambiguous.is_empty() && !denied)) {
            return Ok(RunReport {
                reason: Some(wait.reason),
                wait_minutes: Some(wait.minutes),
                delivery_branch: found.map(|(branch, _)| branch),
                ..RunReport::new("todo", "waiting", comments)
            });
        }
        let Some((branch, commit)) = found else {
            if unreachable {
                let why = format!("origin non risponde, e il ramo `{}` non si è potuto cercare", base.branch);
                return Ok(RunReport::needs_input("cloud_origin_unreachable", comments, why));
            }
            if ambiguous.is_empty() && denied {
                return Ok(self.push_denied(&base, comments).await);
            }
            let why = if ambiguous.is_empty() {
                format!("la sessione non ha spinto il ramo `{}` su origin", base.branch)
            } else {
                let all: Vec<String> = ambiguous.iter().map(|b| format!("`{b}`")).collect();
                format!("la sessione ha spinto più rami che iniziano per `{}-` ({}): non ne scelgo uno io", base.branch, all.join(", "))
            };
            return Ok(RunReport::needs_input("cloud_no_branch", comments, why));
        };
        match self.prepare_bundle(&base.task_id, &base.origin_url, &branch).await {
            Err(why) => {
                let why = format!("il ramo `{branch}` è su origin ma non si è potuto preparare qui ({why})");
                Ok(RunReport::needs_input("cloud_bundle_failed", comments, why))
            }
            Ok((base_sha, bundle)) => {
                {
                    let mut run = lock(run);
                    run.bundle = Some(bundle);
                    run.finished = true;
                }
                // Only for `fetch_bundle`, which comes right after.
                lock(&self.runs).insert(sid.to_owned(), run.clone());
                Ok(RunReport {
                    delivery_branch: Some(branch),
                    delivery_commit: Some(commit),
                    base_sha: Some(base_sha),
                    ..RunReport::new("review", "delivered", comments)
                })
            }
        }
    }

    /// GitHub refused the session's push: no branch name can fix it. The account
    /// is remembered as refused, so the next launch rotates to another one.
    async fn push_denied(&self, base: &PersistedRun, comments: Vec<RunComment>) -> RunReport {
        let slug = resolve_github_slug(&base.origin_url, self.deps.commands.as_ref()).await;
        let account = base.account.clone().or_else(|| self.current_account());
        if let Some(slug) = slug {
            self.refusals.refuse(account.as_deref(), &slug);
        }
        let who = account.filter(|a| !a.is_empty()).map(|a| format!(" {a}")).unwrap_or_default();
        let why = format!("GitHub ha rifiutato il push della sessione (403) e il lavoro è rimasto solo nella sessione: l'account{who} non può scrivere su questo repository");
        RunReport::needs_input("cloud_push_denied", comments, why)
    }
}

/// How the seats are measured: on a repository the cards showed to be reachable.
fn seat_measure(api: Arc<CloudApi>, account: Arc<Mutex<Account>>, refusals: Arc<RepoRefusals>, now: Clock) -> Measure {
    Arc::new(move || {
        let (api, account, refusals, now) = (api.clone(), account.clone(), refusals.clone(), now.clone());
        Box::pin(async move {
            let Some(repo) = lock(&account).probe_repo.clone().filter(|_| api.is_real()) else { return Ok(None) };
            let r = measure_cloud_slots(api as Arc<dyn SlotProbe>, &repo, CLOUD_SLOTS_CEILING, &now).await?;
            // A repository the GitHub app cannot reach says nothing about the seats:
            // remember the refusal, forget it as the probe, measure later.
            if let (0, Some(CloudError::RepoAccess { account: refused, .. })) = (r.accepted, &r.refusal) {
                let mut a = lock(&account);
                refusals.refuse(refused.as_deref().or(a.current.as_deref()), &repo);
                if a.probe_repo.as_deref() == Some(&repo) {
                    a.probe_repo = None;
                }
                return Ok(None);
            }
            Ok(Some(r))
        })
    })
}

impl CloudNode {
    pub fn new(deps: CloudNodeDeps) -> Self {
        let now = deps.now.clone();
        let runs: Arc<Mutex<HashMap<String, Run>>> = Arc::default();
        let account: Arc<Mutex<Account>> = Arc::default();
        let refusals = Arc::new(RepoRefusals::new(now.clone(), deps.repo_refusal_ms));
        let measure = seat_measure(deps.api.clone(), account.clone(), refusals.clone(), now.clone());
        let slots = CloudSlots::new(now.clone(), measure, deps.slots_every_ms, deps.slots_hold_ms);
        let state_path = deps.state_path.clone();
        let on_disk = Arc::new(move || {
            let all = load_persisted(state_path.as_deref());
            let run = |sid: &String| persisted_run(&all, sid).map(|p| LoadedRun { sid: sid.clone(), account: p.account, started_at: p.started_at, over: p.delivered });
            all.keys().filter_map(run).collect()
        });
        let live = runs.clone();
        let in_memory = Arc::new(move || {
            let all: Vec<(String, Run)> = lock(&live).iter().map(|(sid, run)| (sid.clone(), run.clone())).collect();
            all.into_iter()
                .map(|(sid, run)| {
                    let run = lock(&run);
                    LoadedRun { sid, account: run.base.account.clone(), started_at: run.base.started_at, over: run.over() }
                })
                .collect()
        });
        let load = AccountLoad::new(now, on_disk, in_memory);
        let shared = Shared { deps, runs, account, refusals, load, slots, disk: Mutex::default(), on_ended: Mutex::default(), choosing: Mutex::default() };
        Self { shared: Arc::new(shared), probing: Flight::default() }
    }

    /// Sessions alive on an account, launches in flight and sessions on disk included.
    pub fn load_of(&self, account: &str) -> Load {
        self.shared.load.of(account)
    }

    pub fn on_session_ended(&self, hook: EndedHook) {
        *lock(&self.shared.on_ended) = Some(hook);
    }

    /// Until when this account does not reach the repository.
    pub fn repo_refused_until(&self, account: &str, slug: &str) -> Option<i64> {
        self.shared.refusals.live(Some(account), slug)
    }

    fn count(&self, counts: impl Fn(&CloudRun) -> bool) -> u32 {
        let all: Vec<Run> = lock(&self.shared.runs).values().cloned().collect();
        all.iter().map(|run| u32::from(counts(&lock(run)))).sum()
    }

    /// Sessions this server started that are not finished.
    pub fn live_count(&self) -> u32 {
        self.count(|r| !r.over())
    }

    pub fn live_count_of(&self, account: &str) -> u32 {
        self.count(|r| !r.over() && r.base.account.as_deref() == Some(account))
    }

    /// The last definite answer on the account's cloud environment; `None` = none yet.
    pub fn environment_ready(&self) -> Option<EnvironmentStatus> {
        lock(&self.shared.account).env.as_ref().map(|e| EnvironmentStatus { ok: e.ok, reason: e.reason.clone() })
    }

    /// The seats the account takes at once.
    pub fn slots(&self) -> &CloudSlots {
        &self.shared.slots
    }

    /// A repository the account reaches, learned from the cards.
    pub fn note_repo(&self, slug: &str) {
        let mut account = lock(&self.shared.account);
        if self.shared.refusals.live(account.current.as_deref(), slug).is_none() {
            account.probe_repo = Some(slug.to_owned());
        }
    }

    /// Refused by EVERY account that may launch, or `None`.
    pub fn repo_refusal(&self, slug: &str) -> Option<RepoRefusal> {
        let candidates = self.shared.order();
        let accounts = if candidates.is_empty() { vec![self.shared.current_account()] } else { candidates.into_iter().map(Some).collect() };
        self.shared.refusals.of_all(&accounts, slug)
    }

    /// Asks again whether the cloud can start here, at most every `every_ms`
    /// (default 5 min): the heartbeat calls it on every beat.
    pub async fn probe_environment(&self, every_ms: Option<i64>) {
        self.probing.launch(|| {
            let shared = self.shared.clone();
            Some(async move { shared.probe(every_ms.unwrap_or(5 * 60_000)).await })
        });
        self.probing.settled().await;
    }

    /// Starts the card's session and answers its run id. After a restart the lane
    /// launches the same card again: the live session is resumed.
    pub async fn create_run(&self, body: &CreateRunBody) -> Result<String, CloudError> {
        let s = &self.shared;
        let saved = s.persisted();
        for sid in saved.keys() {
            if let Some(p) = persisted_run(&saved, sid).filter(|p| p.task_id == body.origin_task_id) {
                // A new round: that session is over.
                if p.delivered {
                    lock(&s.runs).remove(sid);
                    s.forget(sid)?;
                    continue;
                }
                // Started before the card was delivered elsewhere or sent back: it works on
                // the text of then (KANBAN-CLOUD-ROUND-01).
                let round = body.round_at.as_deref().and_then(js::parse_iso);
                if p.started_at.zip(round).is_some_and(|(started, round)| round > started) {
                    s.stop(sid).await?;
                    continue;
                }
                let now = s.now();
                lock(&s.runs).entry(sid.clone()).or_insert_with(|| Arc::new(Mutex::new(CloudRun::new(p, now))));
                return Ok(sid.clone());
            }
        }
        let slug = resolve_github_slug(&body.origin_url, s.deps.commands.as_ref()).await;
        // Outside GitHub the session cannot clone (the e2e suite's fake can): the
        // card goes to review with the reason, it is not a mute node to retry.
        if slug.is_none() && s.deps.api.is_real() {
            let sid = format!("refused-{}", Uuid::new_v4());
            let base = PersistedRun { task_id: body.origin_task_id.clone(), origin_url: body.origin_url.clone(), ..Default::default() };
            let mut run = CloudRun::new(base, s.now());
            run.refused = Some(format!("il cloud di Claude clona solo da GitHub, e l'origin di questo progetto è {}", body.origin_url));
            lock(&s.runs).insert(sid.clone(), Arc::new(Mutex::new(run)));
            return Ok(sid);
        }
        // A card that already has a branch starts from it: started from main, the
        // delivery lacked that branch's commits and conflicted with them.
        let named = |b: &Option<String>| b.as_deref().map(js::trim).filter(|b| !b.is_empty()).map(str::to_owned);
        let revision = match named(&body.base_branch).or_else(|| named(&body.work_branch)) {
            Some(own) => own,
            None => s.default_branch(&body.origin_url).await,
        };
        let branch = format!("claude/card-{}-{}", js::head(&body.origin_task_id, 8), js::head(&Uuid::new_v4().to_string(), 4));
        let bridged = s.deps.bridge.as_ref().map(|b| b.launch(body)).unwrap_or_default();
        let words = format!("{}\n{}", body.text, body.description.as_deref().unwrap_or_default());
        let session = CreateSession {
            title: js::head(&body.text, 60),
            prompt: session_prompt(body, &branch, &revision, &bridged.section),
            source: CloudSource { repo: slug.clone().unwrap_or_else(|| body.origin_url.clone()), revision },
            extra_sources: companion_sources(&words, slug.as_deref(), &(s.deps.companion_repos)()),
            delivery_branch: branch,
            model: cloud_model_for(body.model.as_deref(), s.deps.models.as_ref()),
            effort: body.effort.clone(),
            environment_id: String::new(), // known once the account is
        };
        match &s.deps.rotation {
            Some(rotation) if !rotation.order().is_empty() => s.launch_in_rotation(rotation.as_ref(), body, slug.as_deref(), session, &bridged.notes).await,
            _ => s.launch(body, slug.as_deref(), session, &bridged.notes).await,
        }
    }

    /// One round of the lane on a run.
    pub async fn read_run(&self, run_id: &str) -> Result<RunReport, CloudError> {
        let s = &self.shared;
        let live = s.run(run_id).and_then(|r| lock(&r).base.account.clone());
        let account = live.or_else(|| persisted_run(&s.persisted(), run_id)?.account).filter(|a| !a.is_empty());
        let mut report = s.read(run_id).await?;
        report.account = account;
        Ok(report)
    }

    /// The weekly limit of ONE account: skips it in the rotation; true while
    /// another account can still launch.
    pub fn block_account_for_week(&self, account: &str, why: &str, until_ms: i64) -> bool {
        let Some(rotation) = &self.shared.deps.rotation else { return false };
        rotation.block(account, AccountBlock::Quota, why, Some(until_ms));
        !rotation.order().is_empty()
    }

    /// A bridge attachment's bytes: only files the bridge itself wrote.
    pub async fn fetch_media(&self, path: &str) -> Option<Vec<u8>> {
        if !self.shared.deps.bridge.as_ref()?.owns_media(path) {
            return None;
        }
        tokio::fs::read(path).await.ok()
    }

    /// The delivery's bundle, once.
    pub fn fetch_bundle(&self, run_id: &str) -> Result<BundleResult, CloudError> {
        let run = lock(&self.shared.runs).remove(run_id);
        let bundle = run.and_then(|r| lock(&r).bundle.take());
        bundle.ok_or_else(|| CloudError::Other("nessun bundle pronto per questa corsa".into()))
    }

    pub async fn cancel_run(&self, run_id: &str) -> Result<(), CloudError> {
        let s = &self.shared;
        let live = s.run(run_id);
        // A delivered session is not touched: the delivery note links it, and
        // archiving it would take its history away from whoever reviews.
        let kept = persisted_run(&s.persisted(), run_id);
        if run_id.starts_with("refused-") || live.as_ref().is_some_and(|r| lock(r).finished) || kept.as_ref().is_some_and(|p| p.delivered) {
            lock(&s.runs).remove(run_id);
            return s.forget(run_id);
        }
        if live.is_none() && kept.is_none() {
            return Ok(());
        }
        s.stop(run_id).await
    }
}

#[cfg(test)]
mod background_tests {
    use super::*;
    use serde_json::json;

    fn result() -> Value {
        json!({ "type": "result", "subtype": "success", "result": "ok" })
    }

    #[test]
    fn a_turn_that_ends_on_background_work_is_not_the_delivery() {
        let mut run = CloudRun::new(PersistedRun::default(), 0);
        run.apply(&json!({ "type": "system", "subtype": "background_tasks_changed", "tasks": [{ "task_type": "local_agent" }, { "task_type": "local_bash" }] }), false);
        run.apply(&result(), false);
        assert_eq!((run.done, run.held_result, run.background), (false, true, Some(Background::Command)));
        run.apply(&json!({ "type": "system", "subtype": "background_tasks_changed", "tasks": [] }), false);
        run.apply(&result(), false);
        assert_eq!((run.done, run.held_result), (true, false));
    }

    #[test]
    fn a_replayed_session_does_not_run_an_answered_request_twice() {
        let mut run = CloudRun::new(PersistedRun::default(), 0);
        run.replaying = true;
        run.bridge_asks = vec![BridgeRequest { action: "screenshot".into(), url: "http://a".into(), token: String::new() }];
        run.apply(&json!({ "type": "user", "message": { "content": "Mac bridge: the screenshot of http://a is attached" } }), true);
        assert!(run.bridge_asks.is_empty());
    }
}
