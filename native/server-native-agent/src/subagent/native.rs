//! Sub-agents on the Topics engine (`native-subagents.ts`): a child is a chat of
//! its own, its turns start from the chat route, and each result takes the road
//! of every child's result (`runtime`).
//!
//! The host calls [`NativeSubagents::on_turn_start`] and `on_turn_end` for every
//! turn the chat layer records (`turn-end-registry`).

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};

use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::oneshot;
use tokio::task::AbortHandle;
use tokio_util::sync::CancellationToken;
use topics_server_core::js;

use super::clock::parse_iso;
use super::place::{self, engine_model_of, flag, native_child_place, native_turn_outcome, outside_cwd_preamble, ChildRuntime};
use super::runtime::{ReadEvent, Runtime, RESUME_WINDOW_MS};
use super::spend::{Spend, SpendCaps};
use super::types::{NewSubagent, Outcome, Phase, Reason, StoredMessage, SubagentRow, Topic};
use crate::api::{StopCause, TurnEnd, TurnEndInfo};
use crate::ports::{HostError, NativeHost, PortFuture, SubagentStore};

/// How often the ended children's chats are swept.
pub const ENDED_CHILD_SWEEP_MS: u64 = 60 * 60_000;
/// A child waiting on its own work this long with no news is closed.
pub const SUBAGENT_WAIT_DEADLINE_MS: u64 = 6 * 60 * 60 * 1000;
const SPEND_WATCH_MS: u64 = 15_000;
const WAIT_POLL_MS: u64 = 5_000;
/// Waits between tries of a write refused as busy (`sqlite-busy.ts`).
const BUSY_RETRY_DELAYS_MS: [u64; 21] = [
    1_000, 2_000, 5_000, 10_000, 30_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000,
];
const ENGINE_REMOVED: &str = "the Topics engine was removed";

/// The timings a host may change; `None` is the default.
#[derive(Debug, Clone, Copy, Default)]
pub struct Timings {
    pub wait_poll_ms: Option<u64>,
    pub wait_deadline_ms: Option<u64>,
    pub spend_watch_ms: Option<u64>,
}

/// What a spawn needs to know.
#[derive(Debug, Clone, Default)]
pub struct NativeSpawn {
    pub id: String,
    pub parent_session_key: String,
    pub name: String,
    pub prompt: String,
    pub cwd: String,
    /// The parent chat, when it is one.
    pub parent_topic: Option<Topic>,
    pub project_path: Option<String>,
    pub worktree_id: Option<String>,
    pub branch: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub agent_type: Option<String>,
    pub instructions: Option<String>,
    pub tools: Option<Vec<String>>,
    pub prompt_snippet: Option<String>,
    /// `asked` by the call, or `None` for the default.
    pub runtime_reason: Option<String>,
    /// A CLI child moving to the engine: its row is updated, not replaced.
    pub migrate: bool,
    /// Who is asking, as the route that received the call proved it
    /// (`server-shared`, `message_route`).
    pub sender: Option<Value>,
}

/// The part of an agent profile a child takes.
#[derive(Debug, Clone, Default)]
pub struct Profile {
    pub path: String,
    pub tools: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct EngineLaunch {
    pub instructions: Option<String>,
    pub tools: Option<Vec<String>>,
    pub model: Option<String>,
}

pub type RouteAnswer = Result<(), (u16, String)>;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Sent {
    pub resumed: bool,
    /// The message waits its place on the machine: it goes out by itself.
    pub queued: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveChild {
    pub agent_id: String,
    pub name: String,
    pub cwd: String,
    pub branch: Option<String>,
    pub claude_session_id: Option<String>,
    pub runtime: &'static str,
    pub session_key: Option<String>,
    pub remote_machine_id: Option<String>,
    pub busy: bool,
    pub state: &'static str,
    pub phase: Option<Phase>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatOutput {
    pub events: Vec<ReadEvent>,
    pub next_offset: usize,
    pub source: &'static str,
}

#[derive(Debug, Clone)]
struct OpenTurn {
    turn_id: String,
    driven: bool,
    /// Cut by the server's shutdown, which is no outcome.
    suspended: bool,
}

#[derive(Default)]
struct State {
    /// Children whose turn this process is sending.
    driving: HashSet<String>,
    /// The key each driven turn carries: only that turn is the driven one.
    driven_keys: HashMap<String, String>,
    /// Driven keys whose turn the chat route opened.
    started_keys: HashSet<String>,
    /// Children whose task waits its place: no turn of theirs is open yet.
    task_in_line: HashSet<String>,
    /// The spend watch of a turn the chat opened by itself (a wake, a resume):
    /// a driven one has its own.
    turn_watches: HashMap<String, AbortHandle>,
    /// The one open turn of each child's chat, oldest first.
    open: Vec<(String, OpenTurn)>,
    /// Stopped children and the turn whose result the Stop still owes
    /// (`None`: a driven turn not opened yet).
    stop_turns: HashMap<String, Option<String>>,
    /// Children the boot is adopting.
    adopting: HashSet<String>,
    cap_hits: HashMap<String, String>,
    removed_engine_turns: HashSet<String>,
    wait_watches: HashMap<String, AbortHandle>,
    wait_news_at: HashMap<String, i64>,
    /// The tail of each child's chain of reports.
    reports: HashMap<String, (u64, CancellationToken)>,
}

impl State {
    fn open(&self, id: &str) -> Option<&OpenTurn> {
        self.open.iter().find(|(k, _)| k == id).map(|(_, t)| t)
    }

    fn set_open(&mut self, id: &str, turn: OpenTurn) {
        match self.open.iter_mut().find(|(k, _)| k == id) {
            Some(slot) => slot.1 = turn,
            None => self.open.push((id.to_string(), turn)),
        }
    }

    fn close_open(&mut self, id: &str) {
        self.open.retain(|(k, _)| k != id);
    }

    fn stop_turn_watch(&mut self, id: &str) {
        if let Some(watch) = self.turn_watches.remove(id) {
            watch.abort();
        }
    }
}

struct Inner {
    host: Arc<dyn NativeHost>,
    runtime: Runtime,
    spend: Spend,
    timings: Timings,
    newest: fn(&str) -> String,
    state: Mutex<State>,
    seq: AtomicU64,
}

#[derive(Clone)]
pub struct NativeSubagents {
    inner: Arc<Inner>,
}

/// A random id in the shape of `crypto.randomUUID()`.
fn drive_key() -> String {
    let mut b = [0u8; 16];
    if getrandom::fill(&mut b).is_err() {
        b.copy_from_slice(&js::now_ms().to_le_bytes().repeat(2));
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("drive:{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

fn head(s: &str, units: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(units).collect::<Vec<_>>())
}

/// A listed chat in a project is that project's row in the sidebar.
fn holds_project(topic: &Topic) -> bool {
    flag(topic, "listed") && flag(topic, "projectPath")
}

/// Removes what a driven turn registered, however its task ends: an id left
/// behind would refuse every later send with a 409.
struct Driven {
    subagents: NativeSubagents,
    id: String,
    key: String,
    watch: Option<AbortHandle>,
}

impl Drop for Driven {
    fn drop(&mut self) {
        if let Some(watch) = self.watch.take() {
            watch.abort();
        }
        let mut state = self.subagents.state();
        state.driving.remove(&self.id);
        state.task_in_line.remove(&self.id);
        state.driven_keys.remove(&self.id);
        state.started_keys.remove(&self.key);
    }
}

struct Reported {
    subagents: NativeSubagents,
    id: String,
    seq: u64,
    done: CancellationToken,
}

impl Drop for Reported {
    fn drop(&mut self) {
        let mut state = self.subagents.state();
        if state.reports.get(&self.id).is_some_and(|(seq, _)| *seq == self.seq) {
            state.reports.remove(&self.id);
        }
        drop(state);
        self.done.cancel();
    }
}

impl NativeSubagents {
    pub fn new(host: Arc<dyn NativeHost>, runtime: Runtime, spend: Spend, timings: Timings) -> Self {
        Self::with_models(host, runtime, spend, timings, crate::api::newest_claude_id)
    }

    /// `newest`: the newest model id of a family (the access part's catalog).
    pub fn with_models(host: Arc<dyn NativeHost>, runtime: Runtime, spend: Spend, timings: Timings, newest: fn(&str) -> String) -> Self {
        Self { inner: Arc::new(Inner { host, runtime, spend, timings, newest, state: Mutex::default(), seq: AtomicU64::new(0) }) }
    }

    pub fn runtime(&self) -> &Runtime {
        &self.inner.runtime
    }

    pub fn spend(&self) -> &Spend {
        &self.inner.spend
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.inner.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn store(&self) -> &dyn SubagentStore {
        &*self.inner.runtime.inner.store
    }

    fn host(&self) -> &dyn NativeHost {
        &*self.inner.host
    }

    fn now(&self) -> i64 {
        self.inner.runtime.inner.clock.now_ms()
    }

    fn sleep(&self, ms: u64) -> super::clock::Sleep {
        self.inner.runtime.inner.clock.sleep(ms)
    }

    fn spawn(&self, task: impl Future<Output = ()> + Send + 'static) -> AbortHandle {
        self.inner.runtime.inner.handle.spawn(task).abort_handle()
    }

    fn log(&self, message: &str) {
        self.host().log(message);
    }

    fn busy(&self, session_key: &str) -> bool {
        self.host().is_busy(session_key)
    }

    /// The engine can run a child now.
    pub fn available(&self) -> bool {
        self.host().engine_ready()
    }

    /// What a child takes from its profile and model on the engine.
    pub fn engine_launch_of(&self, profile: Option<&Profile>, model: Option<&str>) -> EngineLaunch {
        EngineLaunch {
            instructions: profile.and_then(|p| self.host().profile_instructions(&p.path)),
            tools: self.host().engine_tools(profile.and_then(|p| p.tools.as_deref())),
            model: engine_model_of(model, &self.inner.newest),
        }
    }

    pub fn child_runtime_for(&self, asked: Option<&Value>, place: impl FnOnce() -> place::Place) -> ChildRuntime {
        let cli = asked.and_then(Value::as_str) == Some("claude-code");
        place::child_runtime_for(asked, !cli && self.available(), place)
    }

    fn save_archived(&self, topic: &Topic, archived: bool, now: i64) -> Result<(), HostError> {
        let mut saved = topic.clone();
        saved.insert("archived".into(), json!(archived));
        saved.insert("updatedAt".into(), json!(js::iso_time(now)));
        self.host().save_topic(&saved, false)
    }

    fn archive(&self, topic: &Topic, now: i64) -> Result<(), HostError> {
        self.host().archive(topic).unwrap_or_else(|| self.save_archived(topic, true, now))
    }

    fn reopen(&self, topic: &Topic) -> Result<(), HostError> {
        self.host().reopen(topic).unwrap_or_else(|| self.save_archived(topic, false, self.now()))
    }

    /// The slow half of a reopen, to be called with no turn held: a restore
    /// waits for whoever is building a worktree of the project, and every other
    /// sub-agent and card would wait with it.
    fn restore_before_reopen(&self, session_key: &str) -> Result<(), HostError> {
        match self.topic(session_key)?.filter(|t| flag(t, "archived")) {
            Some(topic) => self.host().restore_folder(&topic),
            None => Ok(()),
        }
    }

    fn topic(&self, session_key: &str) -> Result<Option<Topic>, HostError> {
        self.host().topic_by_session_key(session_key)
    }

    // ── Spawn ───────────────────────────────────────────────────────────────

    /// Creates the child's chat and starts its first turn, without waiting for it.
    pub fn spawn_native_child(&self, s: &NativeSpawn) -> Result<(String, Topic), HostError> {
        let _turn = self.inner.runtime.turn();
        let now = js::iso_time(self.now());
        let parent = s.parent_topic.as_ref();
        let slug: String = s
            .name
            .to_lowercase()
            .split(|c: char| !c.is_ascii_lowercase() && !c.is_ascii_digit())
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("-");
        let slug = if slug.is_empty() { head(&s.id, 8) } else { head(&slug, 60) };
        let session_key = format!("topic:{}", head(&s.id, 8));
        let color = parent.and_then(|p| p.get("color")).filter(|c| !c.is_null()).cloned().unwrap_or_else(|| json!("#5865f2"));
        let value = json!({
            "id": s.id, "name": s.name, "slug": slug, "parentId": null, "links": [], "sessionKey": session_key,
            "color": color, "icon": "Bot", "createdAt": now, "updatedAt": now, "archived": false,
            "systemPrompt": s.instructions.clone().unwrap_or_default(), "contextFiles": [], "pinnedMessages": [],
            // The engine, declared: a child must not fall onto the CLI through a default.
            "provider": "topics",
            "subagentOf": s.parent_session_key, "model": s.model, "effort": s.effort,
        });
        let mut topic = value.as_object().cloned().unwrap_or_default();
        let mut put = |key: &str, value: Option<Value>| {
            if let Some(value) = value {
                topic.insert(key.into(), value);
            }
        };
        put("worktreeId", s.worktree_id.as_deref().filter(|w| !w.is_empty()).map(|w| json!(w)));
        // The child stands where the parent stands.
        put("projectPath", s.project_path.as_deref().filter(|p| !p.is_empty()).map(|p| json!(p)));
        put("standalone", parent.filter(|p| flag(p, "standalone")).map(|_| json!(true)));
        // A child never outranks its creator: it is pinned to the parent's policy when that is tighter than its own default.
        if let Some(parent) = parent {
            match self.host().child_policy(parent, s.project_path.as_deref().filter(|p| !p.is_empty())) {
                Some((pin, level)) => {
                    put("permissionPolicy", pin.map(|p| json!(p)));
                    put("autonomyLevel", Some(json!(level)));
                }
                None => put("autonomyLevel", Some(parent).filter(|p| flag(p, "autonomyLevel")).and_then(|p| p.get("autonomyLevel").cloned())),
            }
        }
        self.host().save_topic(&topic, true)?;
        if s.migrate {
            self.store().move_to_engine(&s.id, &session_key, s.tools.as_deref(), s.model.as_deref());
        } else {
            self.store().insert(&NewSubagent {
                id: s.id.clone(),
                parent_session_key: s.parent_session_key.clone(),
                name: s.name.clone(),
                model: s.model.clone(),
                agent_type: s.agent_type.clone(),
                effort: s.effort.clone(),
                prompt_snippet: s.prompt_snippet.clone(),
                cwd: s.cwd.clone(),
                branch: s.branch.clone(),
                claude_session_id: None,
                created_at: now,
                runtime: "topics".into(),
                session_key: Some(session_key.clone()),
                tools: s.tools.clone(),
                runtime_reason: s.runtime_reason.clone().unwrap_or_else(|| "default".into()),
            });
        }
        drop(self.drive(&s.id, &s.prompt, true, false, s.sender.as_ref()));
        Ok((session_key, topic))
    }

    /// `send_to_agent` on an ended CLI child: it comes back native with the same
    /// id, unless it was asked to be a CLI or the engine cannot place or start
    /// it (`None`: the caller relights the CLI).
    pub async fn move_cli_child_to_engine(
        &self,
        row: &SubagentRow,
        input: &str,
        parent_topic: Option<Topic>,
        parent_cwd: Option<&str>,
        known_project: &(dyn Fn(&str) -> bool + Sync),
        profile_of: &(dyn Fn(&str, &str) -> Option<Profile> + Sync),
        sender: Option<&Value>,
    ) -> Option<String> {
        let (place, migrated) = {
            let _turn = self.inner.runtime.turn();
            if !self.available() || self.store().runtime_reason(&row.id).as_deref() == Some("asked") {
                return None;
            }
            let place = native_child_place(Some(&row.cwd), parent_topic.as_ref(), parent_cwd, known_project);
            if place.outside_cwd.is_some() && place.project_path.as_deref().is_none_or(str::is_empty) {
                return None;
            }
            (place, self.host().migrated_prompt(row, input))
        };
        let migrated = migrated.await;
        let _turn = self.inner.runtime.turn();
        let failed = |error: &str| self.log(&format!("moving {} to the engine failed, it resumes on the CLI: {error}", row.id));
        let migrated = match migrated {
            Ok(prompt) => prompt,
            Err(error) => {
                failed(&error);
                return None;
            }
        };
        let profile = row.agent_type.as_deref().filter(|a| !a.is_empty()).and_then(|a| profile_of(&row.cwd, a));
        let launch = self.engine_launch_of(profile.as_ref(), row.model.as_deref());
        let spawned = self.spawn_native_child(&NativeSpawn {
            id: row.id.clone(),
            parent_session_key: row.parent_session_key.clone(),
            name: row.name.clone(),
            prompt: match &place.outside_cwd {
                Some(outside) => outside_cwd_preamble(outside) + &migrated,
                None => migrated,
            },
            cwd: row.cwd.clone(),
            parent_topic,
            project_path: place.project_path,
            worktree_id: place.worktree_id,
            branch: row.branch.clone(),
            model: launch.model,
            effort: row.effort.clone(),
            agent_type: row.agent_type.clone(),
            instructions: launch.instructions,
            tools: launch.tools,
            prompt_snippet: row.prompt_snippet.clone(),
            runtime_reason: None,
            migrate: true,
            sender: sender.cloned(),
        });
        match spawned {
            Ok((session_key, _)) => {
                self.log(&format!("{} ({}) moved from the CLI to the Topics engine: {session_key}", row.id, row.name));
                Some(session_key)
            }
            Err(error) => {
                failed(&error.message);
                None
            }
        }
    }

    /// The next turn (`send_to_agent`). A child mid-turn refuses with a 409: its
    /// result arrives by itself.
    pub async fn send_to_native_child(&self, row: &SubagentRow, input: &str, sender: Option<&Value>) -> Result<Sent, (u16, String)> {
        let Some(session_key) = row.session_key.as_deref().filter(|k| !k.is_empty()) else {
            return Err((410, format!("sub-agent \"{}\" has no chat", row.name)));
        };
        self.restore_before_reopen(session_key).map_err(|e| (500, e.message))?;
        let (answer, resumed, queued) = {
            let _turn = self.inner.runtime.turn();
            let working = {
                let state = self.state();
                state.driving.contains(&row.id) || state.reports.contains_key(&row.id)
            };
            if working || self.busy(session_key) {
                return Err((409, format!("sub-agent \"{}\" is still working on its turn: its result will arrive by itself", row.name)));
            }
            let resumed = row.state != "running";
            let failed = |e: HostError| (500, e.message);
            if let Some(mut topic) = self.topic(session_key).map_err(failed)?.filter(|t| flag(t, "archived")) {
                // Only the person archives a chat holding a project: a resume
                // does not put the project back.
                if holds_project(&topic) {
                    topic.insert("listed".into(), json!(false));
                    self.host().save_topic(&topic, false).map_err(failed)?;
                }
                self.reopen(&topic).map_err(failed)?;
            }
            // A turn cut by a restart, still suspended: the new message supersedes it.
            self.state().adopting.remove(&row.id);
            let cut = if self.state().open(&row.id).is_some() { None } else { self.store().last_unreported_turn(&row.id) };
            if let Some(cut) = cut {
                if let Err(error) = self.report_turn(&row.id, &cut, None, None, true) {
                    self.log(&format!("report {}: {error}", row.id));
                }
            }
            let answer = self.drive(&row.id, input, false, false, sender);
            let queued = self.state().task_in_line.contains(&row.id);
            (answer, resumed, queued)
        };
        match answer.await {
            Ok(Ok(())) => Ok(Sent { resumed, queued }),
            Ok(Err(refused)) => Err(refused),
            Err(_) => Err((502, "the turn was not sent".into())),
        }
    }

    // ── Stop ────────────────────────────────────────────────────────────────

    /// Every live child under a session and theirs below them, read at once.
    fn live_tree(&self, session_key: &str, seen: &mut HashSet<String>, native: &mut Vec<SubagentRow>, cli: &mut Vec<SubagentRow>) {
        if !seen.insert(session_key.to_string()) {
            return;
        }
        for row in self.store().running(Some(session_key)) {
            // A person at work in an adopted chat is not stopped from above.
            if self.store().is_adopted(&row.id) {
                continue;
            }
            if row.runtime == "topics" {
                let below = row.session_key.clone();
                native.push(row);
                if let Some(below) = below.filter(|k| !k.is_empty()) {
                    self.live_tree(&below, seen, native, cli);
                }
                continue;
            }
            // A CLI child's own children hang under its id.
            self.live_tree(&row.id, seen, native, cli);
            let phase = self.inner.runtime.cli_child_phase_now(&row.id, &row.cwd, row.claude_session_id.as_deref(), row.turns_reported);
            if phase != Some(Phase::Finished) {
                cli.push(row);
            }
        }
    }

    /// The child is `stopped` and the result its Stop owes is pinned. Returns a
    /// turn a restart cut, which has no end to come.
    fn mark_stopped(&self, row: &SubagentRow) -> Option<String> {
        self.store().set_state(&row.id, "stopped");
        self.stop_watching(&row.id);
        let (open, driving) = {
            let mut state = self.state();
            state.adopting.remove(&row.id);
            (state.open(&row.id).map(|o| o.turn_id.clone()), state.driving.contains(&row.id))
        };
        let suspended = if open.is_none() && !driving { self.store().last_unreported_turn(&row.id) } else { None };
        // `None`: nothing owed; `Some(None)`: the driven turn not opened yet.
        let owed = match open {
            Some(open) => (!self.store().turn_was_reported(&row.id, &open)).then_some(Some(open)),
            None if driving => Some(None),
            None => suspended.clone().map(Some),
        };
        match owed {
            Some(owed) => self.state().stop_turns.insert(row.id.clone(), owed),
            None => self.state().stop_turns.remove(&row.id),
        };
        suspended
    }

    /// Every native node is `stopped` before the first await, so that no result
    /// of the tree wakes what was just stopped.
    async fn stop_tree(&self, native: Vec<SubagentRow>, cli: Vec<SubagentRow>) {
        {
            let _turn = self.inner.runtime.turn();
            for row in &native {
                if let Some(cut) = self.mark_stopped(row) {
                    let id = row.id.clone();
                    let end = TurnEndInfo { end: TurnEnd::Cancelled, cause: Some(StopCause::User), detail: Some("a Stop on a turn a restart cut".into()), turn_id: None };
                    self.enqueue_report(&row.id, move |me| async move { me.report_turn(&id, &cut, Some(end), None, false) });
                }
            }
            for row in &cli {
                self.host().stop_cli_child(&row.id);
            }
        }
        for row in &native {
            let Some(session_key) = row.session_key.as_deref().filter(|k| !k.is_empty()) else { continue };
            let abort = {
                let _turn = self.inner.runtime.turn();
                self.host().stop_background_work(session_key);
                (self.state().driving.contains(&row.id) || self.busy(session_key)).then(|| self.host().abort_turn(session_key))
            };
            if let Some(abort) = abort {
                if let Err(error) = abort.await {
                    self.log(&format!("stop {}: {error}", row.id));
                }
            }
        }
    }

    /// `stop_agent`: the turn in flight is cancelled and its result goes out
    /// once, as `stopped` by the parent.
    pub async fn stop_native_child(&self, row: &SubagentRow, archive: bool) -> Result<(), HostError> {
        let Some(session_key) = row.session_key.as_deref().filter(|k| !k.is_empty()) else { return Ok(()) };
        let (mut native, mut cli) = (Vec::new(), Vec::new());
        {
            let _turn = self.inner.runtime.turn();
            self.live_tree(session_key, &mut HashSet::new(), &mut native, &mut cli);
        }
        native.insert(0, row.clone());
        self.stop_tree(native, cli).await;
        if archive {
            let _turn = self.inner.runtime.turn();
            if let Some(topic) = self.topic(session_key)?.filter(|t| !flag(t, "archived") && !holds_project(t)) {
                self.archive(&topic, self.now())?;
            }
        }
        Ok(())
    }

    /// A person's Stop on the parent stops the whole live tree under it. Returns
    /// how many direct children it stopped.
    pub async fn stop_native_children_of(&self, parent_session_key: &str) -> usize {
        let (mut native, mut cli) = (Vec::new(), Vec::new());
        {
            let _turn = self.inner.runtime.turn();
            self.live_tree(parent_session_key, &mut HashSet::new(), &mut native, &mut cli);
        }
        let direct = native.iter().chain(&cli).filter(|r| r.parent_session_key == parent_session_key).count();
        self.stop_tree(native, cli).await;
        direct
    }

    // ── Turn ────────────────────────────────────────────────────────────────

    /// The user row that opened the turn, and its assistant rows.
    fn turn_of(&self, session_key: &str, turn_id: &str) -> (Option<StoredMessage>, Vec<StoredMessage>) {
        let mut all = self.host().load_messages(session_key);
        let Some(at) = all.iter().position(|m| m.id == turn_id) else { return (None, Vec::new()) };
        let rest = all.split_off(at + 1);
        let rows = rest.into_iter().take_while(|m| m.role != "user").filter(|m| m.role == "assistant").collect();
        (all.pop(), rows)
    }

    /// While a turn runs, look at the child's spend and stop it past its ceiling.
    fn watch_spend(&self, id: &str) -> AbortHandle {
        let ms = self.inner.timings.spend_watch_ms.unwrap_or(SPEND_WATCH_MS);
        let weak = Arc::downgrade(&self.inner);
        let clock = self.inner.runtime.inner.clock.clone();
        let id = id.to_string();
        self.spawn(async move {
            loop {
                clock.sleep(ms).await;
                let Some(inner) = weak.upgrade() else { return };
                NativeSubagents { inner }.spend_tick(&id);
            }
        })
    }

    fn spend_tick(&self, id: &str) {
        let _turn = self.inner.runtime.turn();
        let Some(row) = self.store().get(id) else { return };
        let Some(session_key) = row.session_key.clone().filter(|k| !k.is_empty()) else { return };
        if self.state().cap_hits.contains_key(id) {
            return;
        }
        // A failed look is made again on the next tick.
        let Ok(verdict) = self.inner.spend.verdict(&session_key, None::<SpendCaps>) else { return };
        if !verdict.over {
            return;
        }
        self.state().cap_hits.insert(id.to_string(), verdict.detail.clone());
        self.log(&format!("{id}: {}", verdict.detail));
        let me = self.clone();
        self.spawn(async move {
            if let Err(error) = me.stop_native_child(&row, false).await {
                me.log(&format!("stop {}: {error}", row.id));
            }
        });
    }

    /// Sends a child's turn through the chat route. Everything up to the request
    /// happens before this returns: a Stop from then on owes this turn's result.
    /// The receiver answers as soon as the route does.
    ///
    /// `restarted`: the task is one a stopped server never got to send.
    fn drive(&self, id: &str, text: &str, refusal_is_result: bool, restarted: bool, sender: Option<&Value>) -> oneshot::Receiver<RouteAnswer> {
        let (answered, answer) = oneshot::channel();
        let _turn = self.inner.runtime.turn();
        let row = self.store().get(id);
        let Some((row, session_key)) = row.and_then(|r| r.session_key.clone().filter(|k| !k.is_empty()).map(|k| (r, k))) else {
            let _ = answered.send(Err((410, "the sub-agent has no chat".into())));
            return answer;
        };
        let key = drive_key();
        {
            let mut state = self.state();
            state.driving.insert(id.to_string());
            state.driven_keys.insert(id.to_string(), key.clone());
            state.stop_turns.remove(id);
            // Written again by the host when this send has to wait its place.
            state.task_in_line.remove(id);
        }
        self.store().set_state(id, "running");
        // Until the chat opens the turn: a restart sends it again.
        self.store().set_queued_prompt(id, Some(text));
        self.inner.runtime.note_child_seeded(id, true);
        self.state().cap_hits.remove(id);
        let mut driven = Driven { subagents: self.clone(), id: id.to_string(), key, watch: None };
        // A chat whose children already spent its ceiling starts no other one.
        let request = match self.inner.spend.verdict(&session_key, None) {
            Ok(verdict) if verdict.over => Err(verdict.detail),
            Ok(_) if restarted => Ok(self.host().send_queued_turn(&session_key, text, &driven.key)),
            Ok(_) => Ok(self.host().send_turn(&session_key, text, &driven.key, sender)),
            Err(error) => Err(error),
        };
        // Only what was sent can spend. A task refused here is over its ceiling already: watched,
        // it was `stopped` or `retired` by whichever of the watch and the refusal came first.
        if request.is_ok() {
            driven.watch = Some(self.watch_spend(id));
        }
        let queued = {
            let mut state = self.state();
            let queued = state.task_in_line.contains(id);
            if restarted {
                state.task_in_line.insert(id.to_string());
            }
            queued
        };
        let mut run = DrivenRun { driven, row_state: row.state, session_key, refusal_is_result, answered: Some(answered) };
        // Whoever sent the message is answered as soon as the task has to wait: a later
        // refusal is the turn's result.
        if queued && request.is_ok() {
            run.answer(Ok(()));
            run.refusal_is_result = true;
        }
        match request {
            Ok(request) => {
                let me = self.clone();
                self.spawn(async move { me.run_driven_turn(run, request).await });
            }
            // Refused here: said to the caller now, not a task later.
            Err(error) => {
                self.store().set_queued_prompt(id, None);
                if !refusal_is_result {
                    self.refused(&mut run, 0, error);
                } else {
                    let me = self.clone();
                    self.spawn(async move {
                        run.answer(Ok(()));
                        me.settle_driven(run, Some(error)).await;
                    });
                }
            }
        }
        answer
    }

    async fn run_driven_turn(&self, mut run: DrivenRun, request: PortFuture<Result<Option<crate::ports::RouteResponse>, String>>) {
        let mut status = 0;
        let answer = request.await;
        // Answered, well or badly: nothing is left to send again.
        self.store().set_queued_prompt(&run.driven.id, None);
        // It went to a node while it waited: the node's run reports it, nothing here does.
        if self.store().get(&run.driven.id).is_some_and(|r| r.remote_machine_id.is_some()) {
            run.answer(Ok(()));
            return;
        }
        let route_error = match answer {
            Err(error) => Some(error),
            Ok(None) => Some("the chat route answered nothing".to_string()),
            Ok(Some(response)) => {
                status = response.status;
                if !(200..300).contains(&response.status) {
                    let said = response.error.map(|e| format!(": {e}")).unwrap_or_default();
                    Some(format!("the chat route answered {}{said}", response.status))
                } else if !self.state().started_keys.contains(&run.driven.key) {
                    // The route answered itself (a chat command): no turn.
                    Some("the chat route answered without opening a turn".to_string())
                } else {
                    run.answer(Ok(()));
                    let read = match response.stream {
                        Some(stream) => stream.await,
                        None => Ok(()),
                    };
                    match read {
                        Err(error) => Some(error),
                        Ok(()) => {
                            // The stream can close a beat before the route lets go.
                            for _ in 0..120 {
                                if !self.busy(&run.session_key) {
                                    break;
                                }
                                self.sleep(250).await;
                            }
                            None
                        }
                    }
                }
            }
        };
        match route_error {
            Some(error) if !run.refusal_is_result => self.refused(&mut run, status, error),
            route_error => {
                run.answer(Ok(()));
                self.settle_driven(run, route_error).await;
            }
        }
    }

    /// Nothing was sent: the parent hears it from its own call, and the child
    /// goes back to how it was, unless another turn holds its chat now.
    fn refused(&self, run: &mut DrivenRun, status: u16, error: String) {
        let _turn = self.inner.runtime.turn();
        let id = run.driven.id.clone();
        run.answer(Err((if status >= 400 { status } else { 502 }, error)));
        if self.state().open(&id).is_none() && run.row_state != "running" && self.store().get(&id).is_some_and(|r| r.state == "running") {
            self.store().set_state(&id, &run.row_state);
            self.inner.runtime.set_child_phase(&id, Phase::Finished);
        }
    }

    /// Its end reports a turn (`on_turn_end`). Left for here: a turn the route
    /// refused or never opened, and one still open with no end.
    async fn settle_driven(&self, run: DrivenRun, route_error: Option<String>) {
        let id = run.driven.id.clone();
        self.reports_done(&id).await;
        let job = {
            let _turn = self.inner.runtime.turn();
            let mut state = self.state();
            match state.open(&id).filter(|o| o.driven && !o.suspended).map(|o| o.turn_id.clone()) {
                Some(open) => {
                    state.close_open(&id);
                    Some(open)
                }
                None if route_error.is_some() => {
                    let named = drive_key();
                    if state.stop_turns.get(&id) == Some(&None) {
                        state.stop_turns.insert(id.clone(), Some(named.clone()));
                    }
                    Some(named)
                }
                None => None,
            }
        };
        if let Some(turn_id) = job {
            let child = id.clone();
            let done = self.enqueue_report(&id, move |me| async move { me.report_turn(&child, &turn_id, None, route_error.as_deref(), false) });
            done.cancelled().await;
        }
        drop(run);
    }

    /// Hands the turn to the parent. One turn, one result: it is claimed first,
    /// and a second report of it goes nowhere.
    fn report_turn(&self, id: &str, turn_id: &str, end: Option<TurnEndInfo>, route_error: Option<&str>, lost: bool) -> Result<(), HostError> {
        let _turn = self.inner.runtime.turn();
        let Some(row) = self.store().get(id) else { return Ok(()) };
        let Some(session_key) = row.session_key.as_deref().filter(|k| !k.is_empty()) else { return Ok(()) };
        let by_parent = row.state == "stopped";
        if by_parent && self.state().stop_turns.get(id).and_then(|t| t.as_deref()) != Some(turn_id) {
            return Ok(());
        }
        let (opener, rows) = self.turn_of(session_key, turn_id);
        let last = rows.last();
        let cap = self.state().cap_hits.get(id).cloned().filter(|d| !d.is_empty());
        let content = last.map_or("", |m| m.content.as_str());
        let mut outcome = if lost && end.is_none() {
            Outcome { status: "lost".into(), partial: true, text: content.to_string(), reason: Some(Reason::code("exited-mid-turn")) }
        } else {
            native_turn_outcome(end.as_ref(), content, route_error, by_parent)
        };
        // Stopped by the spend ceiling: it says so, not the parent's own Stop.
        if let (Some(detail), true) = (&cap, outcome.status == "stopped") {
            outcome = Outcome { status: "failed".into(), partial: true, text: outcome.text, reason: Some(Reason::with("api-error", detail.clone())) };
        }
        if self.store().claim_turn_report(id, turn_id, &outcome.status) {
            if let Err(error) = self.inner.spend.record_child_turn_usage(session_key, Some(&row.cwd), row.model.as_deref(), &rows) {
                self.log(&format!("usage of {id}: {error}"));
            }
            if by_parent {
                self.state().stop_turns.remove(id);
            }
            let duration = last.and_then(|last| {
                last.latency_ms.map(|ms| ms as i64).or_else(|| Some(parse_iso(&last.timestamp)? - parse_iso(&opener.as_ref()?.timestamp)?))
            });
            let model = last.and_then(|m| m.model.clone()).or_else(|| row.model.clone());
            self.inner.runtime.report_native_child_turn(
                (id, &row.name, &row.cwd, &row.parent_session_key),
                row.turns_reported + 1,
                outcome.clone(),
                Some((model, duration.filter(|d| *d >= 0))),
                by_parent && cap.is_none(),
            );
        }
        // A later turn is open on the chat already: that turn closes the child.
        if self.state().open(id).is_some() {
            return Ok(());
        }
        // A child that delegated, left a command running or asked to be woken is
        // not done: it waits, and its own wake turn reports again. Closed here,
        // its chat was archived and the wake it had asked for cancelled.
        let completed = outcome.status == "completed";
        if self.store().get(id).is_some_and(|r| r.state == "running") && self.still_working_for(session_key) {
            self.inner.runtime.set_child_phase(id, Phase::WaitingResults);
            self.watch_waiting_child(id, completed, None);
            return Ok(());
        }
        self.close_turn(id, completed)
    }

    /// The turn is over and nothing is owed to the chat. A turn that ended on
    /// its own leaves the view; a stopped, engaged or incomplete one stays.
    fn close_turn(&self, id: &str, completed: bool) -> Result<(), HostError> {
        let Some(row) = self.store().get(id) else { return Ok(()) };
        let Some(session_key) = row.session_key.filter(|k| !k.is_empty()) else { return Ok(()) };
        let retired_now = row.state == "running";
        if retired_now {
            self.store().set_state(id, "retired");
            // An adopted chat's quiet commands are its person's: they stay.
            if !self.store().is_adopted(id) {
                self.host().stop_orphan_servers(&session_key);
            }
        }
        self.inner.runtime.set_child_phase(id, Phase::Finished);
        let topic = if retired_now && completed { self.topic(&session_key)? } else { None };
        let Some(topic) = topic.filter(|t| !flag(t, "archived") && !holds_project(t)) else { return Ok(()) };
        if self.store().is_engaged(id) {
            return Ok(());
        }
        // The state is already `retired`: no later tick comes back for this.
        self.archive_when_free(id.to_string(), session_key, Some(topic), 0)
    }

    fn archive_when_free(&self, id: String, session_key: String, first: Option<Topic>, tries: usize) -> Result<(), HostError> {
        let attempt = || -> Result<(), HostError> {
            // A retry reads the chat again, never writing back a stale copy.
            let now = match first {
                Some(topic) => Some(topic),
                None => self.topic(&session_key)?,
            };
            let Some(now) = now.filter(|t| !flag(t, "archived") && !holds_project(t)) else { return Ok(()) };
            if self.store().get(&id).is_none() || self.store().is_engaged(&id) {
                return Ok(());
            }
            self.archive(&now, self.now())
        };
        let Err(error) = attempt() else { return Ok(()) };
        if !error.busy {
            return Err(error);
        }
        let label = format!("archive of child {id}");
        let Some(&delay) = BUSY_RETRY_DELAYS_MS.get(tries) else {
            self.log(&format!("[sqlite-busy] {label}: database still busy after {} tries, write given up", tries + 1));
            return Ok(());
        };
        self.log(&format!("[sqlite-busy] {label}: database busy, write retried in {delay} ms (try {})", tries + 1));
        let me = self.clone();
        self.spawn(async move {
            me.sleep(delay).await;
            let _turn = me.inner.runtime.turn();
            if let Err(error) = me.archive_when_free(id, session_key, None, tries + 1) {
                me.log(&format!("{label}: {error}"));
            }
        });
        Ok(())
    }

    /// The chats of children that are over and nobody will come back to: the
    /// parent's chat is archived, or the resume window has passed. A chat whose tab is
    /// open in a saved layout stays until the tab is closed.
    pub fn archive_ended_child_chats(&self, now: Option<i64>) -> usize {
        let _turn = self.inner.runtime.turn();
        let now = now.unwrap_or_else(|| self.now());
        let Some(open_tabs) = self.store().open_chat_tabs() else { return 0 };
        let mut archived = 0;
        for row in self.store().ended_native() {
            let Some(session_key) = row.session_key.as_deref() else { continue };
            {
                let state = self.state();
                if state.driving.contains(&row.id) || state.adopting.contains(&row.id) || state.open(&row.id).is_some() || state.reports.contains_key(&row.id) {
                    continue;
                }
            }
            if self.busy(session_key) || self.unreported_turn_within(&row.id, now) {
                continue;
            }
            let swept = (|| -> Result<bool, HostError> {
                let Some(topic) = self.topic(session_key)?.filter(|t| !flag(t, "archived") && !holds_project(t)) else { return Ok(false) };
                if topic.get("id").and_then(Value::as_str).is_some_and(|id| open_tabs.contains(id)) {
                    return Ok(false);
                }
                let past = row.ended_at.as_deref().and_then(parse_iso).is_some_and(|at| now - at > RESUME_WINDOW_MS);
                let parent_archived = self.topic(&row.parent_session_key)?.is_some_and(|p| p.get("archived") == Some(&Value::Bool(true)));
                if !past && !parent_archived {
                    return Ok(false);
                }
                self.archive(&topic, now)?;
                Ok(true)
            })();
            match swept {
                Ok(true) => archived += 1,
                Ok(false) => {}
                // Tried again on the next sweep.
                Err(error) => self.log(&format!("archive of ended child {}: {error}", row.id)),
            }
        }
        if archived > 0 {
            self.log(&format!("archived {archived} chat(s) of ended sub-agents"));
        }
        archived
    }

    /// A turn the chat opened, never reported, started within the resume window.
    fn unreported_turn_within(&self, id: &str, now: i64) -> bool {
        let Some(turn) = self.store().last_unreported_turn(id) else { return false };
        match self.store().turn_started_at(id, &turn) {
            Some(at) => at.as_deref().and_then(parse_iso).is_none_or(|at| now - at <= RESUME_WINDOW_MS),
            // Unknown is not a reason to archive.
            None => true,
        }
    }

    // ── Waiting children ────────────────────────────────────────────────────

    /// Work that will wake this chat: a child's result, or background work.
    fn still_working_for(&self, session_key: &str) -> bool {
        self.inner.runtime.wake_owed(session_key) || self.host().background_work(session_key) || self.host().open_waits(session_key)
    }

    /// The child waits for something of its own, so it will speak again: its result does not have to wake the parent.
    pub fn waits_on_its_own(&self, id: &str) -> bool {
        self.running_session(id).is_some_and(|key| self.still_working_for(&key))
    }

    /// The same, or the turn that wait opened is on its way: its result comes next.
    pub fn child_at_work(&self, id: &str) -> bool {
        let Some(key) = self.running_session(id) else { return false };
        let speaking = {
            let state = self.state();
            state.driving.contains(id) || state.open(id).is_some() || state.reports.contains_key(id)
        };
        speaking || self.busy(&key) || self.still_working_for(&key)
    }

    fn running_session(&self, id: &str) -> Option<String> {
        self.store().get(id).filter(|r| r.state == "running")?.session_key.filter(|k| !k.is_empty())
    }

    /// What a waiting child still waits for, in words for its parent.
    fn waited_for(&self, session_key: &str) -> String {
        let mut parts: Vec<String> = self
            .store()
            .running(Some(session_key))
            .into_iter()
            .filter(|r| self.inner.runtime.child_phase(&r.id) != Some(Phase::Finished))
            .map(|r| format!("sub-agent \"{}\" ({})", r.name, r.id))
            .collect();
        if parts.is_empty() && self.inner.runtime.wake_owed(session_key) {
            parts.push("results of its sub-agents not yet delivered".into());
        }
        if self.host().background_work(session_key) {
            parts.push("background commands of its own".into());
        }
        if self.host().open_waits(session_key) {
            parts.push("an event it asked to be woken for".into());
        }
        if parts.is_empty() {
            "work of its own".into()
        } else {
            parts.join(", ")
        }
    }

    /// The deadline passed: one more, partial, result, then the child is closed.
    fn expire_waiting_child(&self, id: &str, row: &SubagentRow, session_key: &str, deadline_ms: u64) -> Result<(), HostError> {
        let turn_id = format!("wait-expired:{}", row.turns_reported);
        let messages = self.host().load_messages(session_key);
        let last = messages.iter().rev().find(|m| m.role == "assistant").map(|m| m.content.clone()).unwrap_or_default();
        let hours = (deadline_ms as f64 / 3_600_000.0 * 10.0).round() / 10.0;
        let detail = format!("{} h, waiting for {}", js::number(hours), self.waited_for(session_key));
        let outcome = Outcome { status: "stopped".into(), partial: true, text: last, reason: Some(Reason::with("wait-expired", detail.clone())) };
        if self.store().claim_turn_report(id, &turn_id, &outcome.status) {
            self.inner.runtime.report_native_child_turn((id, &row.name, &row.cwd, &row.parent_session_key), row.turns_reported + 1, outcome, Some((row.model.clone(), None)), false);
        }
        self.log(&format!("waiting child {id} closed: {detail}"));
        self.close_turn(id, false)
    }

    /// A child whose work is not over is looked at again until it is: its wake
    /// turn closes it, or this does.
    fn watch_waiting_child(&self, id: &str, completed: bool, news_at: Option<i64>) {
        let news_at = news_at.unwrap_or_else(|| self.now());
        let mut state = self.state();
        state.wait_news_at.insert(id.to_string(), news_at);
        if state.wait_watches.contains_key(id) {
            return;
        }
        let ms = self.inner.timings.wait_poll_ms.unwrap_or(WAIT_POLL_MS);
        let weak: Weak<Inner> = Arc::downgrade(&self.inner);
        let clock = self.inner.runtime.inner.clock.clone();
        let child = id.to_string();
        let timer = self.spawn(async move {
            loop {
                clock.sleep(ms).await;
                let Some(inner) = weak.upgrade() else { return };
                NativeSubagents { inner }.wait_tick(&child, completed);
            }
        });
        state.wait_watches.insert(id.to_string(), timer);
    }

    fn wait_tick(&self, id: &str, completed: bool) {
        let _turn = self.inner.runtime.turn();
        let row = self.store().get(id).filter(|r| r.state == "running");
        let Some((row, session_key)) = row.and_then(|r| r.session_key.clone().filter(|k| !k.is_empty()).map(|k| (r, k))) else {
            self.stop_watching(id);
            return;
        };
        let occupied = {
            let state = self.state();
            state.driving.contains(id) || state.adopting.contains(id) || state.open(id).is_some() || state.reports.contains_key(id)
        };
        // A turn of its own is open or being reported: that path closes it.
        if occupied || self.busy(&session_key) {
            let now = self.now();
            self.state().wait_news_at.insert(id.to_string(), now);
            return;
        }
        if self.still_working_for(&session_key) {
            let deadline = self.inner.timings.wait_deadline_ms.unwrap_or(SUBAGENT_WAIT_DEADLINE_MS);
            let now = self.now();
            let news = self.state().wait_news_at.get(id).copied().unwrap_or(now);
            if now - news < deadline as i64 {
                return;
            }
            if let Err(error) = self.expire_waiting_child(id, &row, &session_key, deadline) {
                self.log(&if error.busy { format!("expiry of waiting child {id}: database busy, tried again on the next tick") } else { format!("expiry of waiting child {id}: {error}") });
                return;
            }
            if self.store().get(id).is_none_or(|r| r.state != "running") {
                self.stop_watching(id);
            }
            return;
        }
        // Close first, stop watching after: a busy database refuses the close,
        // and this interval is what tries again.
        if let Err(error) = self.close_turn(id, completed) {
            self.log(&if error.busy { format!("close of waiting child {id}: database busy, tried again on the next tick") } else { format!("close of waiting child {id}: {error}") });
            return;
        }
        // The store swallows its write errors: read the row back.
        if self.store().get(id).is_some_and(|r| r.state == "running") {
            self.log(&format!("close of waiting child {id}: the row is still running, tried again on the next tick"));
            return;
        }
        self.stop_watching(id);
    }

    fn stop_watching(&self, id: &str) {
        let mut state = self.state();
        state.wait_news_at.remove(id);
        if let Some(timer) = state.wait_watches.remove(id) {
            drop(state);
            timer.abort();
        }
    }

    // ── Report chains ───────────────────────────────────────────────────────

    /// The reports of each child's turns run one after the other. The token is
    /// cancelled when this one is done.
    fn enqueue_report<F, Fut>(&self, id: &str, job: F) -> CancellationToken
    where
        F: FnOnce(NativeSubagents) -> Fut + Send + 'static,
        Fut: Future<Output = Result<(), HostError>> + Send + 'static,
    {
        let seq = self.inner.seq.fetch_add(1, Ordering::Relaxed);
        let done = CancellationToken::new();
        let prev = self.state().reports.insert(id.to_string(), (seq, done.clone()));
        let reported = Reported { subagents: self.clone(), id: id.to_string(), seq, done: done.clone() };
        let me = self.clone();
        let child = id.to_string();
        self.spawn(async move {
            if let Some((_, prev)) = prev {
                prev.cancelled().await;
            }
            if let Err(error) = job(me.clone()).await {
                me.log(&format!("report {child}: {error}"));
            }
            drop(reported);
        });
        done
    }

    async fn reports_done(&self, id: &str) {
        let tail = self.state().reports.get(id).map(|(_, done)| done.clone());
        if let Some(tail) = tail {
            tail.cancelled().await;
        }
    }

    // ── Turn events ─────────────────────────────────────────────────────────

    /// The task of this child waits its place on the machine (`onQueued`).
    pub fn note_task_in_line(&self, session_key: &str) {
        let _turn = self.inner.runtime.turn();
        if let Some(row) = self.store().by_session_key(session_key) {
            self.state().task_in_line.insert(row.id);
        }
    }

    /// A turn opened on a chat (`key` is the send's own, `by_person` a message a
    /// person typed). On a stopped child only a person reopens it.
    pub fn on_turn_start(&self, session_key: &str, turn_id: &str, by_person: bool, key: Option<&str>) -> Result<(), HostError> {
        // Only a person reopens a stopped child. A folder that does not come back
        // is reported where the reopen would be, with the turn already written down.
        let by_hand = by_person && self.store().by_session_key(session_key).is_some_and(|r| r.runtime == "topics" && r.state == "stopped");
        let restored = if by_hand { self.restore_before_reopen(session_key) } else { Ok(()) };
        let _turn = self.inner.runtime.turn();
        let Some(row) = self.store().by_session_key(session_key).filter(|r| r.runtime == "topics") else { return Ok(()) };
        let driven = {
            let mut state = self.state();
            let driven = state.driving.contains(&row.id) && key.is_some() && state.driven_keys.get(&row.id).map(String::as_str) == key;
            // The task is still in line: whatever else opens on the chat is not its turn, and reports nothing.
            if !driven && state.task_in_line.contains(&row.id) {
                return Ok(());
            }
            if let (true, Some(key)) = (driven, key) {
                state.started_keys.insert(key.to_string());
                state.task_in_line.remove(&row.id);
                self.store().set_queued_prompt(&row.id, None);
            }
            state.stop_turn_watch(&row.id);
            // The ceiling holds mid-turn for the turns nobody drives too. A person's own message is theirs to spend.
            if !driven && !by_person && row.state != "stopped" {
                state.cap_hits.remove(&row.id);
                let watch = self.watch_spend(&row.id);
                state.turn_watches.insert(row.id.clone(), watch);
            }
            state.set_open(&row.id, OpenTurn { turn_id: turn_id.to_string(), driven, suspended: false });
            driven
        };
        self.store().record_turn_started(&row.id, turn_id);
        if row.state == "stopped" {
            let mut state = self.state();
            // A driven turn a Stop reached before the route opened it.
            if driven {
                if state.stop_turns.get(&row.id) == Some(&None) {
                    state.stop_turns.insert(row.id.clone(), Some(turn_id.to_string()));
                }
                return Ok(());
            }
            if !by_person {
                return Ok(());
            }
            state.stop_turns.remove(&row.id);
            drop(state);
            if let Some(topic) = self.topic(session_key)?.filter(|t| flag(t, "archived")) {
                restored?;
                self.reopen(&topic)?;
            }
        } else if row.state != "retired" {
            // A waiting child woken by its own work is at work again.
            self.inner.runtime.set_child_phase(&row.id, Phase::Working);
            return Ok(());
        }
        self.store().set_state(&row.id, "running");
        self.inner.runtime.note_child_seeded(&row.id, true);
        Ok(())
    }

    /// Any end recorded on a child's chat closes its open turn. The server's
    /// shutdown is no outcome: the turn stays open, suspended.
    pub fn on_turn_end(&self, session_key: &str, info: &TurnEndInfo) {
        let _turn = self.inner.runtime.turn();
        let Some(row) = self.store().by_session_key(session_key).filter(|r| r.runtime == "topics") else { return };
        let Some(open) = self.state().open(&row.id).cloned() else { return };
        if let Some(named) = info.turn_id.as_deref().filter(|t| !t.is_empty() && *t != open.turn_id) {
            self.log(&format!("{}: an end of turn {named} while {} is open, ignored", row.id, open.turn_id));
            return;
        }
        let end = {
            let mut state = self.state();
            state.stop_turn_watch(&row.id);
            // The engine was removed under it: no resume comes.
            let engine_gone = state.removed_engine_turns.remove(&row.id) && info.cause == Some(StopCause::ServerShutdown);
            if info.cause == Some(StopCause::ServerShutdown) && !engine_gone {
                state.set_open(&row.id, OpenTurn { suspended: true, ..open });
                return;
            }
            state.close_open(&row.id);
            if row.state == "stopped" && state.stop_turns.get(&row.id).and_then(|t| t.as_deref()) != Some(open.turn_id.as_str()) {
                return;
            }
            if engine_gone {
                TurnEndInfo { end: TurnEnd::Error, cause: None, detail: Some(ENGINE_REMOVED.into()), turn_id: info.turn_id.clone() }
            } else {
                info.clone()
            }
        };
        let (id, sk) = (row.id.clone(), session_key.to_string());
        self.enqueue_report(&row.id, move |me| async move {
            // The end is recorded before the route writes the turn's last
            // words: wait for the session to let go, or for the next turn.
            for _ in 0..120 {
                if !me.busy(&sk) || me.state().open(&id).is_some() {
                    break;
                }
                me.sleep(250).await;
            }
            me.report_turn(&id, &open.turn_id, Some(end), None, false)
        });
    }

    /// The engine is being removed: the turns it cuts end `failed`.
    pub fn engine_removed(&self) {
        let _turn = self.inner.runtime.turn();
        let open = self.state().open.clone();
        for (id, turn) in open {
            if !turn.suspended {
                self.state().removed_engine_turns.insert(id);
                continue;
            }
            self.state().close_open(&id);
            let child = id.clone();
            let end = TurnEndInfo { end: TurnEnd::Error, cause: None, detail: Some(ENGINE_REMOVED.into()), turn_id: Some(turn.turn_id.clone()) };
            self.enqueue_report(&id, move |me| async move { me.report_turn(&child, &turn.turn_id, Some(end), None, false) });
        }
        // And the turns an earlier shutdown cut, waiting for a resume.
        for row in self.store().running(None) {
            let Some(session_key) = row.session_key.as_deref().filter(|k| !k.is_empty() && row.runtime == "topics") else { continue };
            if self.state().open(&row.id).is_none() {
                self.abandon_cut_turn(session_key, Some(ENGINE_REMOVED));
            }
        }
    }

    // ── Boot ────────────────────────────────────────────────────────────────

    /// Native children still `running` after a restart: a turn resumed is
    /// reported by its own end, one that never comes back is `lost`.
    pub async fn adopt_native_children_at_boot(&self, wait_ms: Option<u64>, poll_ms: Option<u64>) {
        let wait_ms = wait_ms.unwrap_or(60_000);
        let poll_ms = poll_ms.unwrap_or(1_000);
        let rows: Vec<(SubagentRow, String)> = {
            let _turn = self.inner.runtime.turn();
            let rows: Vec<_> = self
                .store()
                .running(None)
                .into_iter()
                .filter(|r| r.runtime == "topics" && !self.state().driving.contains(&r.id))
                .filter_map(|r| r.session_key.clone().filter(|k| !k.is_empty()).map(|k| (r, k)))
                .collect();
            // Claimed before any wait: a send or a Stop meanwhile takes over.
            self.state().adopting.extend(rows.iter().map(|(r, _)| r.id.clone()));
            rows
        };
        let each = rows.into_iter().map(|(row, session_key)| self.adopt(row, session_key, wait_ms, poll_ms));
        futures_util::future::join_all(each).await;
    }

    async fn adopt(&self, row: SubagentRow, session_key: String, wait_ms: u64, poll_ms: u64) {
        // Its task never opened a turn (in line at the machine ceiling): it is sent again.
        if let Some(queued) = self.store().queued_prompt(&row.id) {
            if self.state().adopting.remove(&row.id) {
                let _ = self.drive(&row.id, &queued, true, true, None).await;
            }
            return;
        }
        let until = {
            let _turn = self.inner.runtime.turn();
            // Only a turn its parent never heard of can be at work after a restart.
            let cut = self.store().last_unreported_turn(&row.id).is_some();
            self.inner.runtime.note_child_seeded(&row.id, cut);
            if !cut {
                self.inner.runtime.set_child_phase(&row.id, Phase::WaitingResults);
            }
            self.now() + wait_ms as i64
        };
        while self.state().adopting.contains(&row.id) && !self.busy(&session_key) && self.now() < until {
            self.sleep(poll_ms).await;
        }
        if !self.state().adopting.remove(&row.id) {
            return;
        }
        while self.busy(&session_key) {
            self.sleep(poll_ms).await;
        }
        self.reports_done(&row.id).await;
        let (cut, resumable) = {
            let _turn = self.inner.runtime.turn();
            let Some(current) = self.store().get(&row.id).filter(|r| r.state == "running") else { return };
            if self.state().open(&row.id).is_some() {
                return;
            }
            match self.store().last_unreported_turn(&current.id) {
                Some(cut) => (cut, self.host().cut_turn_resumable(&session_key)),
                None => {
                    // How its last turn ended, as the live path read it.
                    let completed = self.store().last_reported_status(&row.id).as_deref() == Some("completed");
                    if self.still_working_for(&session_key) {
                        self.inner.runtime.set_child_phase(&row.id, Phase::WaitingResults);
                        // Its last news is its last report, not this boot.
                        let reported = current.reported_at.as_deref().and_then(parse_iso);
                        self.watch_waiting_child(&row.id, completed, reported);
                    } else if let Err(error) = self.close_turn(&row.id, completed) {
                        self.log(&format!("adoption of {}: {error}", row.id));
                    }
                    return;
                }
            }
        };
        // The resume can still send it: it stays suspended.
        if resumable.await {
            return;
        }
        let id = row.id.clone();
        let done = self.enqueue_report(&row.id, move |me| async move { me.report_turn(&id, &cut, None, None, true) });
        done.cancelled().await;
    }

    /// The boot's resume gave a chat's last turn up for good: its one result.
    pub fn abandon_cut_turn(&self, session_key: &str, failure: Option<&str>) {
        let _turn = self.inner.runtime.turn();
        let Some(row) = self.store().by_session_key(session_key).filter(|r| r.runtime == "topics" && r.state == "running") else { return };
        {
            let state = self.state();
            if state.driving.contains(&row.id) || state.adopting.contains(&row.id) || state.open(&row.id).is_some() || state.reports.contains_key(&row.id) {
                return;
            }
        }
        if self.busy(session_key) {
            return;
        }
        let Some(cut) = self.store().last_unreported_turn(&row.id) else { return };
        // A refusal the chat route will repeat: `failed`, with why.
        let end = failure.filter(|f| !f.is_empty()).map(|f| TurnEndInfo { end: TurnEnd::Error, cause: None, detail: Some(f.to_string()), turn_id: Some(cut.clone()) });
        let lost = end.is_none();
        let id = row.id.clone();
        self.enqueue_report(&row.id, move |me| async move { me.report_turn(&id, &cut, end, None, lost) });
    }

    // ── list_agents, read_agent ─────────────────────────────────────────────

    /// Native children have no terminal: their running rows are the live list.
    pub fn live_native_children(&self, parent_session_key: &str) -> Vec<LiveChild> {
        let _turn = self.inner.runtime.turn();
        self.store()
            .running(Some(parent_session_key))
            .into_iter()
            .filter(|r| r.runtime == "topics")
            .map(|r| {
                let phase = self.inner.runtime.child_phase(&r.id);
                LiveChild {
                    busy: !matches!(phase, Some(Phase::Finished | Phase::WaitingResults)),
                    phase,
                    agent_id: r.id,
                    name: r.name,
                    cwd: r.cwd,
                    branch: r.branch,
                    claude_session_id: None,
                    runtime: "topics",
                    session_key: r.session_key,
                    remote_machine_id: r.remote_machine_id,
                    state: "running",
                }
            })
            .collect()
    }

    /// A native child's answers and tool calls, from its chat. The offset is a
    /// row index.
    pub fn read_native_child_output(&self, row: &SubagentRow, since: f64) -> ChatOutput {
        let rows = row.session_key.as_deref().filter(|k| !k.is_empty()).map(|k| self.host().load_messages(k)).unwrap_or_default();
        let start = if since.is_finite() && since >= 0.0 && since <= rows.len() as f64 { since as usize } else { 0 };
        let mut events = Vec::new();
        for m in rows.iter().skip(start).filter(|m| m.role == "assistant") {
            for call in m.tool_calls.iter().flatten() {
                events.push(ReadEvent { kind: "tool_use", text: None, name: Some(call.name.clone()), input: Some(call.args.clone()) });
            }
            if !m.content.is_empty() {
                events.push(ReadEvent { kind: "assistant", text: Some(m.content.clone()), name: None, input: None });
            }
        }
        ChatOutput { events, next_offset: rows.len(), source: "chat" }
    }

    /// Stop every timer and forget what this process drives.
    pub fn reset(&self) {
        let mut state = self.state();
        for (_, timer) in state.wait_watches.drain() {
            timer.abort();
        }
        for (_, watch) in state.turn_watches.drain() {
            watch.abort();
        }
        *state = State::default();
    }
}

struct DrivenRun {
    driven: Driven,
    row_state: String,
    session_key: String,
    refusal_is_result: bool,
    answered: Option<oneshot::Sender<RouteAnswer>>,
}

impl DrivenRun {
    fn answer(&mut self, answer: RouteAnswer) {
        if let Some(sender) = self.answered.take() {
            let _ = sender.send(answer);
        }
    }
}
