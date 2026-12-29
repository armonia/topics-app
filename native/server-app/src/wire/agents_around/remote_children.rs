//! The children of `spawn_agent` on a paired node (`lib/subagent-remote-*.ts`):
//! which node takes one, its run there, and the end that comes home, its branch
//! first. The rules are in `server-fleet` (the launch), `server-system-around`
//! (who may leave) and `server-subagents` (what is read and written here).

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

use serde_json::{json, Map, Value};
use topics_server_agents_around::agents::subagent_bundle::{adopt_carried_branch, snapshot_parent_as_bundle};
use topics_server_agents_around::ports::{BundleGit, GitOutput};
use topics_server_claude_code::provider::models::{long_variant_of, newest_of_family};
use topics_server_core::{dirs, js};
use topics_server_files::exec::{identity_env, COMMIT};
use topics_server_fleet::api::nodes::{mac_only_word, spawn_remote_child, BundleResult, ChildSpawn, ChildSpawnInput, NodeRunReport, Run, ISOLATED_CHILD_BRANCH_PREFIX};
use topics_server_fleet::nodes::client::{NodeCallError, NodeFailureReason};
use topics_server_fleet::nodes::jsval::uuid_v4;
use topics_server_fleet::ports::nodes::{ChildNode, ChildSpawnPorts};
use topics_server_native_agent::subagent::types::{Outcome, Reason, SubAgentResult, SubagentRow};
use topics_server_native_agent::subagent::{record_remote_child_spend, NativeSubagents, RemoteRunUsage};
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_shared::server::subagent_store as rows;
use topics_server_shared::server::turn_ceiling::TurnCeiling;
use topics_server_subagents::discovery::normalize_prompt_snippet;
use topics_server_subagents::remote::{child_answer_of, decode_log_since, encode_log_offset, random_log_epoch, RemoteChildLog};
pub use topics_server_subagents::UNREACHABLE_GIVE_UP_MS;
use topics_server_subagents::{native_row, waiting_for_node, Pending, Refusal, RemoteAttempt, RemoteChildren, RemoteStart, RemoteTry, Subagents};
use topics_server_core::playwright::PLAYWRIGHT_BROWSERS_TOOL;
use topics_server_system_around::processes::browser_words::read_browser_words;
use topics_server_system_around::processes::subagent_remote::{decide_remote_spawn, local_place_of, mac_only_match_of, mandate_tie_of, relative_to_checkout, LocalPlaceInput, RemoteSpawnRequest};
use topics_server_worktrees::api as trees;

use crate::wire::db::mac_only_match;
use crate::wire::fleet::machines::road::NodeRoad;
use crate::wire::native_agent::MovingChildren;
use crate::wire::worktrees::host::{Branches, Neighbours};
use crate::App;

/// How often the runs of the children on nodes are looked at.
pub const WATCH: Duration = Duration::from_secs(5);
/// How much of an answer a follow-up's new run is told again.
const CARRIED_ANSWER_CHARS: usize = 8_000;
/// Failed settles in a row before the parent hears "failed": about a minute of the watch.
const SETTLE_TRIES: u32 = 12;
/// How long a queued child waits before a node that did not take it is asked again.
const QUEUED_RETRY_MS: i64 = 5 * 60_000;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

/// Runs to its end even when the request that asked is gone: a run started on a
/// node must get its row, a stopped child its state.
async fn detached<T: Send + 'static>(work: impl Future<Output = T> + Send + 'static) -> Result<T, Refusal> {
    tokio::spawn(work).await.map_err(|e| (500, e.to_string()))
}

async fn off_thread<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(work).await.map_err(|e| e.to_string())
}

mod follow_up;
use follow_up::remember;
#[cfg(test)]
use follow_up::unreachable_detail;

pub struct Children(Arc<State>);

struct State {
    app: Weak<App>,
    unreachable_give_up_ms: i64,
    /// Seats of runs still starting, per node: their rows are written only once
    /// the node answers.
    starting: Mutex<HashMap<String, i64>>,
    settling: Mutex<HashSet<String>>,
    /// Failed settles in a row. In memory: a restart gives each child its tries again.
    misses: Mutex<HashMap<String, u32>>,
    /// One follow-up at a time per child: two would start two runs for one row.
    following_up: Mutex<HashSet<String>>,
    logs: Mutex<HashMap<String, Arc<tokio::sync::Mutex<RemoteChildLog>>>>,
    epoch: i64,
    /// Held while queued children are being moved: one round at a time.
    moving: tokio::sync::Mutex<()>,
    /// A node that refused a queued child is not asked again at every look.
    not_before: Mutex<HashMap<String, i64>>,
}

// ── Git ─────────────────────────────────────────────────────────────────────

struct SnapshotGit(Branches);

impl BundleGit for SnapshotGit {
    fn run(&self, cwd: &str, args: &[&str], env: &[(&str, &str)]) -> GitOutput {
        // Only the snapshot commit signs anything.
        let mut all = if args.first() == Some(&"commit-tree") { identity_env(Path::new(cwd)) } else { Vec::new() };
        all.push(("GIT_TERMINAL_PROMPT".into(), "0".into()));
        all.extend(env.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        let out = trees::run_git(Path::new(cwd), args, all, COMMIT);
        GitOutput { code: out.code, stdout: out.stdout, stderr: out.stderr }
    }
    fn is_own_git_root(&self, path: &str) -> bool {
        trees::is_own_git_root(Path::new(path), false)
    }
    fn is_plain_branch_name(&self, name: &str) -> bool {
        trees::is_plain_branch_name(name)
    }
    fn carried_ref(&self, branch: &str) -> String {
        trees::carried_ref(branch)
    }
    fn bundle_branch(&self, repo: &str, branch: &str, margin_commits: u32) -> Option<Vec<u8>> {
        trees::bundle_branch(&self.0, Some(Path::new(repo)), branch, trees::BundleReach::Margin(margin_commits))
    }
}

fn snapshot_git(app: &Arc<App>) -> SnapshotGit {
    SnapshotGit(Branches(Neighbours::new(app)))
}

// ── The launch ──────────────────────────────────────────────────────────────

/// One spawn on its way to a node. The seats it held are given back when it is
/// dropped: by then its row, when there is one, counts in their place.
struct Launch {
    state: Arc<State>,
    app: Arc<App>,
    road: NodeRoad,
    /// The nodes that can do its headless browser work; `None`: any.
    only: Option<HashSet<String>>,
    /// Asked first: the node a follow-up's earlier run was on.
    prefer: Option<String>,
    parent_session_key: String,
    held: Mutex<Vec<String>>,
}

impl Drop for Launch {
    fn drop(&mut self) {
        let mut starting = lock(&self.state.starting);
        for id in lock(&self.held).drain(..) {
            if let Some(n) = starting.get_mut(&id) {
                *n -= 1;
            }
        }
    }
}

impl Launch {
    /// The first online node with a free seat, outside `asked`.
    fn free_node(&self, starting: &HashMap<String, i64>, fits: impl Fn(&str) -> bool) -> Option<ChildNode> {
        let mut nodes = self.road.online().map_err(|e| eprintln!("[spawn] the nodes were not read: {e}")).ok()?;
        nodes.sort_by_key(|n| self.prefer.as_deref() != Some(n.id.as_str()));
        nodes.into_iter().filter(|n| fits(&n.id) && self.only.as_ref().is_none_or(|only| only.contains(&n.id))).find_map(|n| {
            let running = self.app.ctx.db.read_blocking(|c| Ok(rows::count_running_remote_children(c, &n.id))).ok()?;
            let load = running + starting.get(&n.id).copied().unwrap_or(0);
            (load < n.slots).then_some(ChildNode { machine_id: n.id, name: n.name })
        })
    }
}

impl ChildSpawnPorts for Launch {
    fn decide_remote(&self, input: &ChildSpawnInput) -> Result<(), String> {
        let decision = decide_remote_spawn(&RemoteSpawnRequest {
            runtime: input.runtime.clone(),
            is_git_repo: input.is_git_repo,
            mac_only_resource: input.mac_only_resource.clone(),
            mac_only_word: input.mac_only_word.clone(),
            machine: input.machine.clone(),
            local_place: input.local_place.clone(),
        });
        if decision.remote { Ok(()) } else { Err(decision.reason) }
    }
    fn pick_node(&self, asked: &[String]) -> Option<ChildNode> {
        let starting = lock(&self.state.starting);
        self.free_node(&starting, |id| !asked.iter().any(|a| a == id))
    }
    fn hold_seat(&self, machine_id: &str) -> bool {
        let mut starting = lock(&self.state.starting);
        // Counted again under the lock: two spawns may have picked the same last seat.
        if self.free_node(&starting, |id| id == machine_id).is_none() {
            return false;
        }
        *starting.entry(machine_id.to_string()).or_default() += 1;
        lock(&self.held).push(machine_id.to_string());
        true
    }
    fn refusal(&self) -> Result<Option<String>, String> {
        let natives = self.app.services.find::<NativeSubagents>().ok_or("not wired: server-native-agent::NativeSubagents (the spend ceiling cannot be read)")?;
        let verdict = natives.spend().spawn_verdict(&self.parent_session_key)?;
        Ok(verdict.over.then_some(verdict.detail))
    }
    fn is_plain_branch_name(&self, branch: &str) -> bool {
        trees::is_plain_branch_name(branch)
    }
    fn newest_of_family(&self, family: &str, available: &[String]) -> Option<String> {
        newest_of_family(family, available, false)
    }
    fn long_variant_of(&self, id: &str, available: &[String]) -> String {
        long_variant_of(id, available)
    }
    fn base_url_of(&self, machine_id: &str) -> Option<String> {
        self.road.base_url_of(machine_id).ok().flatten()
    }
    fn token_of(&self, machine_id: &str) -> Option<String> {
        self.road.token_of(machine_id)
    }
    async fn node_models(&self, base_url: &str, token: &str) -> Option<Vec<String>> {
        self.road.client().coding_models(base_url, token).await.ok()
    }
    async fn snapshot_bundle(&self, repo: &str, branch: &str, margin: u32, start_from: Option<&str>) -> Option<Vec<u8>> {
        let (git, repo, branch) = (snapshot_git(&self.app), repo.to_string(), branch.to_string());
        let start_from = start_from.map(str::to_string);
        off_thread(move || snapshot_parent_as_bundle(&git, &repo, &branch, margin, start_from.as_deref())).await.ok().flatten()
    }
    async fn start_run(&self, node: &ChildNode, body: Map<String, Value>) -> Result<Result<String, String>, String> {
        let (Some(base_url), Some(token)) = (self.base_url_of(&node.machine_id), self.token_of(&node.machine_id)) else {
            return Ok(Err("node address or token unavailable".into()));
        };
        self.road.client().create_run(&base_url, &token, &body, None).await.map(Ok).map_err(|e| e.to_string())
    }
    fn warn(&self, message: &str) {
        eprintln!("{message}");
    }
}

fn child_git(repo: &str, args: &[&str]) -> (i32, String, String) {
    let out = trees::run_git(Path::new(repo), args, vec![("GIT_TERMINAL_PROMPT".into(), "0".into())], COMMIT);
    (out.code, out.stdout, out.stderr)
}

/// The branch of origin an isolated child is born from, as this checkout knows it.
fn origin_base_branch(cwd: &str) -> Option<String> {
    let (code, head, _) = child_git(cwd, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    if code == 0 {
        if let Some(branch) = head.trim().strip_prefix("origin/") {
            return Some(branch.to_string());
        }
    }
    ["main", "master"].into_iter().find(|name| child_git(cwd, &["rev-parse", "--verify", "-q", &format!("refs/remotes/origin/{name}")]).0 == 0).map(str::to_string)
}

/// The chat of a child that left for a node before its first turn.
async fn archive_child_chat(app: &Arc<App>, session: &str) {
    let key = session.to_string();
    let topic = app.ctx.db.read(move |c| c.query_row("SELECT id FROM topics WHERE session_key = ?1", [&key], |r| r.get::<_, String>(0)).optional()).await;
    let Ok(Some(topic)) = topic else { return };
    let app = app.clone();
    let archived = off_thread(move || crate::wire::chat_api::archive_for_system(&app, &topic, "subagent-moved-to-node")).await;
    if let Err(error) = archived.and_then(|done| done) {
        eprintln!("[spawn] the chat of a moved child was not archived: {error}");
    }
}

/// Is `cwd` a git working tree, and its origin.
fn git_place(cwd: &str) -> (bool, Option<String>) {
    let cwd = Path::new(cwd);
    let origin = trees::checkpoint_git(cwd, &["remote", "get-url", "origin"], Vec::new(), trees::CHECKPOINT_GIT_TIMEOUT);
    (trees::is_git_repo(cwd), Some(origin.stdout).filter(|url| origin.code == 0 && !url.is_empty()))
}

impl State {
    fn road(&self) -> Result<(Arc<App>, NodeRoad), String> {
        let app = self.app.upgrade().ok_or("the server is closing")?;
        let road = NodeRoad::of(&app).ok_or("not wired: server-fleet::machines (the node client)")?;
        Ok((app, road))
    }

    /// Eligibility and the run on a node, with no row written: a new spawn and a child
    /// leaving the line share it. The seats it holds go back when `Launch` is dropped.
    async fn launch(self: &Arc<Self>, id: &str, name: &str, asked: &RemoteAttempt) -> Result<(ChildSpawn, Option<Launch>), Refusal> {
        let (app, road) = self.road().map_err(|e| (503, e))?;
        let blocked = asked.blocked.is_some();
        let home = dirs::home().to_string_lossy().into_owned();
        // What is SENT to the node. Every check below reads the mandate as written: a path
        // of this machine made relative first would pass, and is not on a node.
        let prompt = if blocked { relative_to_checkout(&asked.prompt, &asked.cwd, &home) } else { asked.prompt.clone() };
        let cwd = asked.cwd.clone();
        let isolated = asked.isolated;
        let (is_git_repo, origin_url, base) = off_thread(move || {
            let (is_git_repo, origin_url) = git_place(&cwd);
            (is_git_repo, origin_url, isolated.then(|| origin_base_branch(&cwd)).flatten())
        })
        .await
        .map_err(|e| (500, e))?;
        if isolated && base.is_none() {
            return Ok((ChildSpawn::Stayed { reason: "origin's default branch is unknown in this checkout, so a node has nothing to start the worktree from".into() }, None));
        }
        let mac_only = mac_only_match_of(&asked.prompt, asked.agent_type.as_deref(), blocked, |text| mac_only_match(text, "").or_else(|| mac_only_word(text)));
        // Headless work leaves only for a node that reports Playwright's browsers.
        let words = || read_browser_words(&format!("{}\n{}", asked.prompt, asked.agent_type.as_deref().unwrap_or_default())).playwright;
        let headless = Some(()).filter(|()| blocked && asked.machine.is_none()).and_then(|()| words());
        let only = match &headless {
            Some(_) => Some(road.online_with(PLAYWRIGHT_BROWSERS_TOOL).await.map_err(|e| (500, e))?),
            None => None,
        };
        if let (Some(word), None, true) = (&headless, &mac_only, only.as_ref().is_some_and(HashSet::is_empty)) {
            return Ok((ChildSpawn::Stayed { reason: format!("the prompt says \"{word}\" and no paired node online reports Playwright's browsers") }, None));
        }
        let folder = |path: &Path| path.to_string_lossy().into_owned();
        let own_checkout = folder(&app.root);
        let data_dirs = vec![folder(road.app_data_dir()), folder(&dirs::home().join(".topics"))];
        let scratch_dirs: Vec<String> = vec!["/tmp".into(), "/private/tmp".into(), folder(&std::env::temp_dir())];
        let local_place = if blocked {
            let own: Vec<String> = [own_checkout].into_iter().chain(data_dirs).chain(scratch_dirs).chain([home]).collect();
            mandate_tie_of(&asked.prompt, &own)
        } else {
            local_place_of(&LocalPlaceInput { cwd: asked.cwd.clone(), prompt: prompt.clone(), own_checkout, data_dirs, scratch_dirs }).map(str::to_string)
        };
        let input = ChildSpawnInput {
            id: id.to_string(),
            cwd: asked.cwd.clone(),
            prompt,
            name: name.to_string(),
            model: asked.model.clone(),
            effort: asked.effort.clone(),
            runtime: None,
            mac_only_resource: mac_only.as_ref().map(|m| m.0.to_string()),
            mac_only_word: mac_only.map(|m| m.1),
            machine: asked.machine.clone(),
            local_place,
            isolated_base: base,
            snapshot_branch: None,
            start_from: None,
            is_git_repo,
            origin_url,
            max_bundle_bytes: None,
        };
        let launch = Launch { state: self.clone(), app: app.clone(), road, only, prefer: None, parent_session_key: asked.parent_session_key.clone(), held: Mutex::default() };
        let spawned = spawn_remote_child(&launch, &input).await;
        Ok((spawned, Some(launch)))
    }

    /// `trySpawnRemote`.
    async fn try_spawn(self: Arc<Self>, asked: RemoteAttempt) -> Result<RemoteTry, Refusal> {
        let wants_node = asked.machine.as_deref() == Some("node");
        let (app, road) = self.road().map_err(|e| (503, e))?;
        // The same answers without a probe of git: pinned here, or no node to ask.
        if !wants_node && (asked.machine.as_deref() == Some("local") || road.online().is_ok_and(|nodes| nodes.is_empty())) {
            return Ok(RemoteTry::Stayed(String::new()));
        }
        let id = uuid_v4();
        // As it is sent: a follow-up has to tell the next run again.
        let mandate = if asked.blocked.is_some() { relative_to_checkout(&asked.prompt, &asked.cwd, &dirs::home().to_string_lossy()) } else { asked.prompt.clone() };
        let name = asked.name.clone().unwrap_or_else(|| format!("agent {}", id.get(..8).unwrap_or(&id)));
        let (spawned, launch) = self.launch(&id, &name, &asked).await?;
        let (machine_id, run_id, branch) = match spawned {
            ChildSpawn::Started { machine_id, run_id, branch } => (machine_id, run_id, branch),
            // An explicit "node" is never answered with a child of this machine.
            ChildSpawn::Stayed { reason } if wants_node => return Err((502, format!("machine \"node\" cannot be honoured: {reason}"))),
            ChildSpawn::Stayed { reason } => return Ok(RemoteTry::Stayed(reason)),
            ChildSpawn::Refused { reason } => return Err((502, reason)),
            ChildSpawn::OverCap { reason } => return Err((429, reason)),
        };
        let row = rows::NewSubagent {
            id: id.clone(),
            parent_session_key: asked.parent_session_key,
            name: name.clone(),
            model: asked.model,
            agent_type: asked.agent_type,
            effort: asked.effort,
            prompt_snippet: Some(normalize_prompt_snippet(&asked.prompt)),
            cwd: asked.cwd,
            branch: Some(branch.clone()),
            created_at: js::iso_time(js::now_ms()),
            runtime_reason: Some(asked.runtime_reason),
            ..Default::default()
        };
        let written = match app.services.find::<Subagents>() {
            Some(subagents) => subagents.insert_remote_child(row, &machine_id, &run_id).await,
            None => Err("not wired: server-subagents::Subagents".into()),
        };
        if let Err(error) = written {
            // Nobody would ever read that run.
            self.cancel(&road, &machine_id, &run_id).await.unwrap_or_else(|e| eprintln!("[spawn] remote child {id}: {e}"));
            return Err((500, error));
        }
        remember(&app, &id, mandate).await;
        drop(launch);
        let machine = road.name_of(&machine_id);
        Ok(RemoteTry::Started(RemoteStart { agent_id: id, name, branch, machine }))
    }

    // ── In line, then on a node (SUBAGENT-42) ───────────────────────────────

    /// A child already in line leaves it for a node with a free seat.
    async fn move_queued(self: Arc<Self>) {
        let Ok(_one) = self.moving.try_lock() else { return };
        let Ok((app, road)) = self.road() else { return };
        let Some(ceiling) = crate::wire::turn_ceiling::door(&app).and_then(|d| d.ceiling().cloned()) else { return };
        if road.online().is_ok_and(|nodes| nodes.is_empty()) {
            return;
        }
        let queued = app.ctx.db.read(|c| {
            Ok(rows::running_subagents(c, None)
                .into_iter()
                .filter(|r| r.turns_reported == 0 && r.remote_machine_id.is_none() && !rows::is_subagent_pinned_local(c, &r.id))
                .filter_map(|r| rows::queued_prompt_of(c, &r.id).map(|prompt| (native_row(r), prompt)))
                .collect::<Vec<_>>())
        });
        for (row, prompt) in queued.await.unwrap_or_default() {
            let Some(session) = row.session_key.clone().filter(|s| ceiling.is_queued(s)) else { continue };
            if lock(&self.not_before).get(&row.id).is_some_and(|at| *at > js::now_ms()) {
                continue;
            }
            if let Err((_, error)) = self.move_one(&app, &road, &ceiling, &row, &session, prompt).await {
                eprintln!("[spawn] moving a queued child to a node: {error}");
            }
        }
    }

    async fn move_one(self: &Arc<Self>, app: &Arc<App>, road: &NodeRoad, ceiling: &TurnCeiling, row: &SubagentRow, session: &str, prompt: String) -> Result<(), Refusal> {
        let moving = app.services.find::<MovingChildren>().ok_or((500, "not wired: MovingChildren".to_string()))?;
        // Its own turn waits for this answer before it opens.
        let _claim = moving.claim(&row.id);
        let asked = RemoteAttempt {
            parent_session_key: row.parent_session_key.clone(),
            cwd: row.cwd.clone(),
            prompt,
            name: Some(row.name.clone()),
            model: row.model.clone(),
            effort: row.effort.clone(),
            agent_type: row.agent_type.clone(),
            machine: None,
            runtime_reason: "default".into(),
            isolated: row.branch.as_deref().is_some_and(|b| !b.is_empty()),
            blocked: Some("the child is waiting its turn here".into()),
        };
        let (spawned, launch) = self.launch(&row.id, &row.name, &asked).await?;
        let ChildSpawn::Started { machine_id, run_id, branch } = spawned else {
            lock(&self.not_before).insert(row.id.clone(), js::now_ms() + QUEUED_RETRY_MS);
            return Ok(());
        };
        let (id, machine, run, at_branch) = (row.id.clone(), machine_id.clone(), run_id.clone(), branch.clone());
        // Written only while the child is still running: a stop that came meanwhile wins.
        let moved = app.ctx.db.write(move |c| Ok(rows::move_queued_subagent_to_node(c, &id, &machine, &run, &at_branch))).await;
        remember(app, &row.id, asked.prompt.clone()).await;
        drop(launch);
        if !moved.map_err(|e| (500, e.to_string()))? {
            return self.cancel(road, &machine_id, &run_id).await.map_err(|e| (502, e));
        }
        ceiling.drop_waiter(session);
        // Its chat never got a message: it leaves the sidebar.
        archive_child_chat(app, session).await;
        Ok(())
    }

    /// `stopRemoteChild` without the row.
    async fn cancel(&self, road: &NodeRoad, machine_id: &str, run_id: &str) -> Result<(), String> {
        let (Some(base_url), Some(token)) = (road.base_url_of(machine_id)?, road.token_of(machine_id)) else {
            return Err(format!("run {run_id} not cancelled: node address or token unavailable"));
        };
        let run = Run { base_url: &base_url, token: &token, run_id, capability: None };
        road.client().cancel_run(run).await.map_err(|e| format!("run {run_id} not cancelled on the node: {e}"))
    }

    // ── The end ─────────────────────────────────────────────────────────────

    /// One more failed settle; true once it failed `SETTLE_TRIES` times in a row.
    fn missed(&self, id: &str) -> bool {
        let mut misses = lock(&self.misses);
        let n = misses.entry(id.to_string()).or_default();
        *n += 1;
        *n >= SETTLE_TRIES
    }

    /// Settles a child whose run is over (`settleIfDone`): its branch comes home,
    /// the row retires and the parent is told. `prefetched`: a whole report.
    async fn settle(self: Arc<Self>, row: SubagentRow, prefetched: Option<NodeRunReport>) {
        if !lock(&self.settling).insert(row.id.clone()) {
            return;
        }
        struct Done<'a>(&'a State, &'a str);
        impl Drop for Done<'_> {
            fn drop(&mut self) {
                lock(&self.0.settling).remove(self.1);
            }
        }
        let _done = Done(&self, &row.id);
        if let Err(error) = self.settle_once(&row, prefetched).await {
            eprintln!("[spawn] remote child {}: {error}", row.id);
        }
    }

    async fn settle_once(&self, row: &SubagentRow, prefetched: Option<NodeRunReport>) -> Result<(), String> {
        let (app, road) = self.road()?;
        let (Some(machine_id), Some(run_id)) = (row.remote_machine_id.as_deref(), row.remote_run_id.as_deref()) else { return Ok(()) };
        // Unpaired, or its token lost: nothing will ever answer for this run, and
        // a row left `running` holds a seat for good.
        let (Some(base_url), Some(token)) = (road.base_url_of(machine_id)?, road.token_of(machine_id)) else {
            if self.missed(&row.id) {
                self.finish(&app, row, String::new(), Some("the node is no longer paired: its run cannot be read".into())).await?;
            }
            return Ok(());
        };
        let run = Run { base_url: &base_url, token: &token, run_id, capability: None };
        let report = match prefetched {
            Some(report) => report,
            None => match road.client().read_run(run, None).await {
                Ok(report) => report,
                Err(error) => return self.unheard(&app, &road, row, &error).await,
            },
        };
        let id = row.id.clone();
        app.ctx.db.write(move |c| {
            rows::clear_remote_silent(c, &id);
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())?;
        // Every report, not only the last: a child stopped or lost midway has spent too.
        if let Some(usage) = report.usage {
            let usage = RemoteRunUsage { tokens: usage.tokens, cache_read_tokens: usage.cache_read_tokens, cost_cents: usage.cost_cents };
            let id = row.id.clone();
            let run = run_id.to_string();
            app.ctx.db.write(move |c| record_remote_child_spend(c, &id, usage, js::now_ms(), Some(&run))).await.map_err(|e| format!("its spend was not written: {e}"))?;
        }
        let Some(ending) = ending_of(&report) else { return Ok(()) };
        // Settled, stopped or followed up while the node was being asked.
        let id = row.id.clone();
        let now = app.ctx.db.read(move |c| Ok(rows::get_subagent(c, &id).map(|r| (r.state, r.remote_run_id)))).await.map_err(|e| e.to_string())?;
        if !now.is_some_and(|(state, run)| state == "running" && run.as_deref() == Some(run_id)) {
            return Ok(());
        }
        let text = child_answer_of(&report.comments);
        if ending != Ending::Delivered {
            let filled = |s: &Option<String>| s.clone().filter(|s| !s.is_empty());
            let detail = if ending == Ending::Cut {
                format!("the run {run_id} was archived on the node before it finished")
            } else {
                filled(&report.dispatch_error).or_else(|| filled(&report.reason)).unwrap_or_else(|| "the node parked the run".into())
            };
            return self.finish(&app, row, text, Some(detail)).await.map(|_| ());
        }
        let mut delivered_row = row.clone();
        if let Some(branch) = row.branch.as_deref().filter(|b| !b.is_empty()) {
            let publish = branch.starts_with(ISOLATED_CHILD_BRANCH_PREFIX);
            match bring_branch_home(&app, &road, run, &row.cwd, branch, report.delivery_branch.as_deref(), publish, false).await {
                Ok(true) => {}
                // An isolated child that committed nothing: there is no branch to hand over.
                Ok(false) => delivered_row.branch = None,
                // A network hiccup must not lose the child's work: still running, the
                // next look fetches again.
                Err(reason) => {
                    eprintln!("[spawn] remote child {}: branch not landed: {reason}", row.id);
                    if self.missed(&row.id) {
                        let detail = format!("the child's branch did not come back: {reason} (run {run_id} on the node still has it)");
                        self.finish(&app, row, text, Some(detail)).await?;
                    }
                    return Ok(());
                }
            }
        }
        if self.finish(&app, &delivered_row, text, None).await? {
            // The work is home: the node's card is archived, so its worktree goes
            // with the node's own cleanup. Best effort.
            self.cancel(&road, machine_id, run_id).await?;
        }
        Ok(())
    }

    /// Retires the row and tells the parent; `false` when the run of `row` (as it was when
    /// the node was asked) is not the child's to end any more.
    async fn finish(&self, app: &Arc<App>, row: &SubagentRow, text: String, failure: Option<String>) -> Result<bool, String> {
        let subagents = app.services.find::<Subagents>().ok_or("not wired: server-subagents::Subagents")?;
        let failed = failure.is_some();
        // Each run of a follow-up is a turn of its own: the same number would be dropped as already delivered.
        let id = row.id.clone();
        let (reported, mandate) = app
            .ctx
            .db
            .read(move |c| Ok((rows::get_subagent(c, &id).map_or(0, |r| r.turns_reported), rows::remote_mandate_of(c, &id))))
            .await
            .map_err(|e| e.to_string())?;
        let carried = mandate.filter(|_| !failed && !text.is_empty()).map(|mandate| {
            let answer: String = text.chars().take(CARRIED_ANSWER_CHARS).collect();
            format!("{mandate}\n\nYour answer to it:\n{answer}")
        });
        let result = SubAgentResult {
            outcome: Outcome {
                status: if failed { "failed" } else { "completed" }.into(),
                partial: false,
                text,
                reason: failure.map(|detail| Reason::with("api-error", detail)),
            },
            agent_id: row.id.clone(),
            name: row.name.clone(),
            turn: reported + 1,
            model: row.model.clone(),
            agent_type: row.agent_type.clone(),
            cwd: row.cwd.clone(),
            // A branch that never landed is not handed to the parent as if it existed.
            branch: if failed { None } else { row.branch.clone() },
            ..Default::default()
        };
        let run_id = row.remote_run_id.as_deref().unwrap_or_default();
        let ended = subagents.end_remote_child(&row.parent_session_key, if failed { "lost" } else { "retired" }, run_id, carried, result).await?;
        if ended {
            lock(&self.misses).remove(&row.id);
        }
        Ok(ended)
    }

    // ── read_agent and stop_agent ───────────────────────────────────────────

    async fn read(self: Arc<Self>, row: SubagentRow, since: f64) -> Result<Value, Refusal> {
        let (app, road) = self.road().map_err(|e| (503, e))?;
        let (machine_id, run_id) = (row.remote_machine_id.clone().unwrap_or_default(), row.remote_run_id.clone().unwrap_or_default());
        let log = lock(&self.logs).entry(format!("{machine_id}:{run_id}")).or_default().clone();
        // One read of a child at a time: two would fold the same report into the log out of order.
        let mut log = log.lock().await;
        let base_url = road.base_url_of(&machine_id).map_err(|e| (500, e))?;
        let (Some(base_url), Some(token)) = (base_url, road.token_of(&machine_id)) else {
            return Err((502, "node address or token unavailable".into()));
        };
        let run = Run { base_url: &base_url, token: &token, run_id: &run_id, capability: None };
        let whole = log.last_at.is_none();
        let report = match road.client().read_run(run, log.last_at.as_deref()).await {
            Ok(report) => report,
            Err(error) => {
                let refused = (502, format!("node did not answer: {error}"));
                if row.state != "running" {
                    return Err(refused);
                }
                self.unheard(&app, &road, &row, &error).await.map_err(|e| (500, e))?;
                let id = row.id.clone();
                let silent = app.ctx.db.read(move |c| Ok(rows::get_subagent(c, &id).filter(|r| r.state == "running").and_then(|_| rows::remote_silent_since(c, &id)))).await;
                let Some(since_silent) = silent.map_err(|e| (500, e.to_string()))? else { return Err(refused) };
                let (texts, next) = log.page(decode_log_since(self.epoch, since));
                let events: Vec<Value> = texts.iter().map(|text| json!({ "type": "assistant", "text": text })).collect();
                let waiting = waiting_for_node(&road.name_of(&machine_id), since_silent, js::now_ms());
                return Ok(json!({ "ok": true, "events": events, "nextOffset": encode_log_offset(self.epoch, next), "source": "node", "waiting": waiting }));
            }
        };
        if row.state == "running" {
            let id = row.id.clone();
            app.ctx.db.write(move |c| {
                rows::clear_remote_silent(c, &id);
                Ok(())
            })
            .await
            .map_err(|e| (500, e.to_string()))?;
        }
        log.fold(&report.comments);
        let (texts, next) = log.page(decode_log_since(self.epoch, since));
        let events: Vec<Value> = texts.iter().map(|text| json!({ "type": "assistant", "text": text })).collect();
        drop(log);
        // A report asked from a date on lacks the first part of the answer: read again whole.
        if row.state == "running" && (whole || ending_of(&report).is_some()) {
            self.clone().settle(row, whole.then_some(report)).await;
        }
        Ok(json!({ "ok": true, "events": events, "nextOffset": encode_log_offset(self.epoch, next), "source": "node" }))
    }

    async fn stop(self: Arc<Self>, row: SubagentRow) {
        let (machine_id, run_id) = (row.remote_machine_id.as_deref().unwrap_or_default(), row.remote_run_id.as_deref().unwrap_or_default());
        let Ok((app, road)) = self.road() else { return };
        // The person asked: it reads as stopped here even when the node could not be told,
        // and before it is told, so a check that lands meanwhile finds no run to fail.
        if let Some(subagents) = app.services.find::<Subagents>() {
            subagents.mark_stopped(&row.id);
        }
        if let Err(error) = self.cancel(&road, machine_id, run_id).await {
            eprintln!("[spawn] remote child {}: {error}", row.id);
        }
        lock(&self.logs).remove(&format!("{machine_id}:{run_id}"));
        lock(&self.misses).remove(&row.id);
    }
}


#[derive(Debug, Clone, Copy, PartialEq)]
enum Ending {
    Delivered,
    /// The node gave the run up: it never comes back however often it is read.
    Parked,
    /// Archived on the node before it was over: its card will never move again.
    Cut,
}

/// `None`: still at work.
fn ending_of(report: &NodeRunReport) -> Option<Ending> {
    match (report.status.as_str(), report.dispatch_state.as_deref()) {
        ("review", _) => Some(Ending::Delivered),
        ("backlog", Some("failed" | "blocked")) => Some(Ending::Parked),
        (status, _) if report.archived && status != "done" => Some(Ending::Cut),
        _ => None,
    }
}

/// `settleRemoteChildBranch`: the bundle of the run becomes an ordinary branch of
/// the parent's checkout, published on origin for an isolated child. The node
/// delivers under a name of its own. `false`: the child committed nothing.
/// `empty_ok`: a run with no commit past its fork is nothing to bring, not a bundle that is missing.
#[allow(clippy::too_many_arguments)]
async fn bring_branch_home(app: &Arc<App>, road: &NodeRoad, run: Run<'_>, repo: &str, branch: &str, delivered: Option<&str>, publish: bool, empty_ok: bool) -> Result<bool, String> {
    let bytes = match road.client().fetch_bundle(run).await {
        Ok(BundleResult::Bytes(bytes)) => bytes,
        // The node knows the base it forked from and counts no commit past it.
        Ok(BundleResult::Empty { base_sha: Some(_) }) if publish || empty_ok => return Ok(false),
        Ok(BundleResult::Empty { .. }) => return Err("the node answered with no branch bundle".into()),
        Err(error) => return Err(format!("the bundle did not arrive from the node: {error}")),
    };
    let source = delivered.filter(|d| !d.is_empty()).unwrap_or(branch).to_string();
    let (git, repo, branch) = (snapshot_git(app), repo.to_string(), branch.to_string());
    off_thread(move || {
        // The node forked from origin as it is now: this checkout may not hold that base yet.
        if publish {
            child_git(&repo, &["fetch", "--no-tags", "origin"]);
        }
        trees::plant_carried_branch(&git.0, Path::new(&repo), &branch, &bytes, &source).map_err(|reason| format!("branchBundle: {reason}"))?;
        adopt_carried_branch(&git, &repo, &branch)?;
        if publish {
            let (code, _, stderr) = child_git(&repo, &["push", "origin", &format!("refs/heads/{branch}:refs/heads/{branch}")]);
            if code != 0 {
                return Err(format!("branch {branch} is here but not published on origin: {}", stderr.trim()));
            }
        }
        Ok(true)
    })
    .await?
}

impl Children {
    pub fn new(app: &Arc<App>, unreachable_give_up_ms: i64) -> Self {
        Self(Arc::new(State {
            app: Arc::downgrade(app),
            unreachable_give_up_ms,
            starting: Mutex::default(),
            settling: Mutex::default(),
            misses: Mutex::default(),
            following_up: Mutex::default(),
            logs: Mutex::default(),
            epoch: random_log_epoch(),
            moving: tokio::sync::Mutex::default(),
            not_before: Mutex::default(),
        }))
    }

    /// The parent of a child is told even when it never asks (`startWatch`).
    pub fn start_watch(&self, every: Duration) {
        let state = Arc::downgrade(&self.0);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(every).await;
                let Some(state) = state.upgrade() else { return };
                look(&state).await;
            }
        });
    }
}

/// One look at every child running on a node, each on its own.
async fn look(state: &Arc<State>) -> Vec<tokio::task::JoinHandle<()>> {
    let Some(app) = state.app.upgrade() else { return Vec::new() };
    let running = app.ctx.db.read(|c| Ok(rows::running_subagents(c, None))).await.unwrap_or_default();
    let remote = running.into_iter().filter(|r| r.remote_machine_id.is_some() && r.remote_run_id.is_some());
    let mut looks: Vec<_> = remote.map(|row| tokio::spawn(state.clone().settle(native_row(row), None))).collect();
    looks.push(tokio::spawn(state.clone().move_queued()));
    looks
}

impl RemoteChildren for Children {
    fn try_spawn(&self, attempt: RemoteAttempt) -> Pending<'_, Result<RemoteTry, Refusal>> {
        Box::pin(async move { detached(self.0.clone().try_spawn(attempt)).await? })
    }
    fn read(&self, row: SubagentRow, since: f64) -> Pending<'_, Result<Value, Refusal>> {
        Box::pin(async move { detached(self.0.clone().read(row, since)).await? })
    }
    fn follow_up(&self, row: SubagentRow, input: String) -> Pending<'_, Result<(String, Option<String>), Refusal>> {
        Box::pin(async move { detached(self.0.clone().follow_up(row, input)).await? })
    }
    fn stop(&self, row: SubagentRow) -> Pending<'_, ()> {
        Box::pin(async move {
            if let Err((_, error)) = detached(self.0.clone().stop(row)).await {
                eprintln!("[spawn] a remote child was not stopped: {error}");
            }
        })
    }
}

#[cfg(test)]
mod tests;
