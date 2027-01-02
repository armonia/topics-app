//! The life of `spawn_agent` children between their spawn and their end
//! (`subagent-runtime.ts`): the turn each is in, one result per turn, the
//! foreground wait, retirement and the limits.

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::io::{Read, Seek, SeekFrom};
use std::sync::{Arc, Mutex, MutexGuard, Weak};

use serde::Serialize;
use serde_json::Value;
use tokio::runtime::Handle;
use tokio::sync::oneshot;
use tokio::task::AbortHandle;

use super::clock::{parse_iso, Clock};
use super::spend::js_trim;
use super::turnstile::{Turn, Turnstile};
use super::types::{ChildRef, ExitInfo, Outcome, Phase, SubAgentResult, SubagentRow};
use crate::api::AbortSignal;
use crate::ports::{ChildTally, ChildTranscripts, Ending, RuntimeHost, SubagentStore};

/// Max spawned-agent ancestry depth (`subagent-tool-policy.ts`).
pub const MAX_AGENT_DEPTH: u32 = 2;
/// After this long an ended child can no longer be resumed (`subagent-store.ts`).
pub const RESUME_WINDOW_MS: i64 = 24 * 60 * 60_000;
/// A finished child idle this long after its report is retired.
pub const RETIRE_IDLE_MS: i64 = 15 * 60_000;
/// How long a foreground call waits for its child's first result.
pub const FOREGROUND_WAIT_MS: u64 = 10 * 60_000;
/// How often the live children's transcripts are looked at.
const CHILD_WATCH_MS: u64 = 2_000;

/// Where the last look at a child's transcript stopped.
struct TranscriptCursor {
    path: String,
    ino: u64,
    tally: Box<dyn ChildTally>,
}

struct ChildState {
    /// When the prompt was seeded: the 60 s of `undelivered` count from here.
    seeded_at: Option<i64>,
    undelivered_reported: bool,
    /// Transcript size at the last look: an unchanged file is not read again.
    last_size: i64,
    phase: Phase,
    transcript: Option<TranscriptCursor>,
}

impl Default for ChildState {
    fn default() -> Self {
        Self { seeded_at: None, undelivered_reported: false, last_size: -1, phase: Phase::WaitingPrompt, transcript: None }
    }
}

struct Hold {
    /// The session whose call is waiting.
    parent_session_key: String,
    /// Which hold this is: a call that outlives it must not take another's.
    epoch: u64,
    held: VecDeque<SubAgentResult>,
    waiters: Vec<(u64, oneshot::Sender<SubAgentResult>)>,
    timer: Option<AbortHandle>,
}

#[derive(Default)]
struct State {
    children: HashMap<String, ChildState>,
    delivered: HashSet<String>,
    holds: HashMap<String, Hold>,
    next_id: u64,
    watch_running: bool,
    watch_timer: Option<AbortHandle>,
    boot_swept: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "lowercase", tag = "status")]
pub enum ForegroundLeg {
    Done { result: Box<SubAgentResult> },
    Running,
    /// There is no hold: it ended, or the spawn was a background one.
    Released,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ReadEvent {
    #[serde(rename = "type")]
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadOutput {
    pub events: Vec<ReadEvent>,
    pub next_offset: u64,
    pub source: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub buffer: Option<String>,
}

pub(crate) struct Inner {
    pub(crate) store: Arc<dyn SubagentStore>,
    host: Arc<dyn RuntimeHost>,
    transcripts: Arc<dyn ChildTranscripts>,
    pub(crate) clock: Arc<dyn Clock>,
    pub(crate) gate: Turnstile,
    state: Mutex<State>,
    pub(crate) handle: Handle,
}

#[derive(Clone)]
pub struct Runtime {
    pub(crate) inner: Arc<Inner>,
}

fn file_id(path: &str) -> Option<(u64, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    #[cfg(unix)]
    let ino = std::os::unix::fs::MetadataExt::ino(&meta);
    #[cfg(not(unix))]
    let ino = 0;
    Some((meta.len(), ino))
}

/// The visible text of an assistant transcript line.
fn assistant_text(raw: &Value) -> String {
    match raw.pointer("/message/content") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter(|b| b["type"] == "text")
            .filter_map(|b| b["text"].as_str())
            .collect(),
        _ => String::new(),
    }
}

/// Puts a result that reached a call nobody is waiting on any more back where
/// the hold's release or deadline delivers it.
struct Leg {
    runtime: Runtime,
    agent_id: String,
    epoch: u64,
    waiter: u64,
    rx: oneshot::Receiver<SubAgentResult>,
}

impl Leg {
    /// Stop waiting; what had already arrived.
    fn leave(&mut self) -> Option<SubAgentResult> {
        if let Some(hold) = self.runtime.state().holds.get_mut(&self.agent_id) {
            hold.waiters.retain(|(id, _)| *id != self.waiter);
        }
        self.rx.try_recv().ok()
    }

    fn give_back(&self, result: SubAgentResult) {
        let _turn = self.runtime.turn();
        let mut state = self.runtime.state();
        match state.holds.get_mut(&self.agent_id).filter(|h| h.epoch == self.epoch) {
            Some(hold) => hold.held.push_front(result),
            None => {
                drop(state);
                self.runtime.deliver_child_result(&result, None, None);
            }
        }
    }
}

impl Drop for Leg {
    fn drop(&mut self) {
        if let Some(result) = self.leave() {
            self.give_back(result);
        }
    }
}

impl Runtime {
    /// `handle`: where the timers and the deferred reports run.
    pub fn new(store: Arc<dyn SubagentStore>, host: Arc<dyn RuntimeHost>, transcripts: Arc<dyn ChildTranscripts>, clock: Arc<dyn Clock>, handle: Handle) -> Self {
        Self { inner: Arc::new(Inner { store, host, transcripts, clock, gate: Turnstile::default(), state: Mutex::default(), handle }) }
    }

    #[track_caller]
    pub(crate) fn turn(&self) -> Turn<'_> {
        self.inner.gate.enter()
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.inner.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn store(&self) -> &dyn SubagentStore {
        &*self.inner.store
    }

    fn now(&self) -> i64 {
        self.inner.clock.now_ms()
    }

    /// Run `then` after `ms`, unless the runtime is gone by then.
    fn after(&self, ms: u64, then: impl FnOnce(Runtime) + Send + 'static) -> AbortHandle {
        let clock = self.inner.clock.clone();
        let weak: Weak<Inner> = Arc::downgrade(&self.inner);
        self.inner
            .handle
            .spawn(async move {
                // Made here: the caller may be a thread outside the runtime.
                clock.sleep(ms).await;
                if let Some(inner) = weak.upgrade() {
                    then(Runtime { inner });
                }
            })
            .abort_handle()
    }

    // ── Foreground holds ────────────────────────────────────────────────────

    /// A foreground `spawn_agent` holds its child's results until the call
    /// collects them, so the same turn does not also wake the parent.
    pub fn hold_foreground(&self, id: &str, parent_session_key: &str, ms: u64) {
        let _turn = self.turn();
        let epoch = {
            let mut state = self.state();
            state.next_id += 1;
            state.next_id
        };
        let agent = id.to_string();
        let timer = self.after(ms, move |rt| {
            let _turn = rt.turn();
            if rt.state().holds.get(&agent).is_some_and(|h| h.epoch == epoch) {
                rt.release_foreground(&agent);
            }
        });
        let mut state = self.state();
        let prev = state.holds.remove(id);
        let (held, waiters) = match prev {
            Some(prev) => {
                if let Some(timer) = prev.timer {
                    timer.abort();
                }
                (prev.held, prev.waiters)
            }
            None => Default::default(),
        };
        state.holds.insert(id.to_string(), Hold { parent_session_key: parent_session_key.to_string(), epoch, held, waiters, timer: Some(timer) });
    }

    /// The session is quiet because a foreground call of its waits for a child.
    pub fn awaits_foreground_child(&self, parent_session_key: &str) -> bool {
        self.state().holds.values().any(|h| h.parent_session_key == parent_session_key)
    }

    pub fn release_foreground(&self, id: &str) {
        let _turn = self.turn();
        let Some(hold) = self.state().holds.remove(id) else { return };
        if let Some(timer) = hold.timer {
            timer.abort();
        }
        for result in &hold.held {
            self.deliver_child_result(result, None, None);
        }
    }

    /// The foreground wait of one leg: a result the hold has, or the next one
    /// within `leg_ms`. A caller that walked away takes nothing.
    pub async fn wait_foreground_leg(&self, agent_id: &str, leg_ms: u64, signal: Option<AbortSignal>) -> ForegroundLeg {
        let done = |result| ForegroundLeg::Done { result: Box::new(result) };
        let aborted = |signal: &Option<AbortSignal>| signal.as_ref().is_some_and(AbortSignal::aborted);
        let mut leg = {
            let _turn = self.turn();
            let mut state = self.state();
            state.next_id += 1;
            let waiter = state.next_id;
            let Some(hold) = state.holds.get_mut(agent_id) else { return ForegroundLeg::Released };
            if aborted(&signal) {
                return ForegroundLeg::Running;
            }
            if let Some(held) = hold.held.pop_front() {
                let drained = hold.held.is_empty();
                drop(state);
                if drained {
                    self.release_foreground(agent_id);
                }
                return done(held);
            }
            let (tx, rx) = oneshot::channel();
            hold.waiters.push((waiter, tx));
            Leg { runtime: self.clone(), agent_id: agent_id.to_string(), epoch: hold.epoch, waiter, rx }
        };
        let gone = async {
            match &signal {
                Some(signal) => signal.cancelled().await,
                None => std::future::pending().await,
            }
        };
        let got = tokio::select! {
            biased;
            got = &mut leg.rx => got.ok(),
            () = gone => None,
            () = self.inner.clock.sleep(leg_ms) => None,
        };
        let _turn = self.turn();
        let Some(got) = got.or_else(|| leg.leave()) else { return ForegroundLeg::Running };
        if aborted(&signal) {
            leg.give_back(got);
            return ForegroundLeg::Running;
        }
        self.release_foreground(agent_id);
        done(got)
    }

    // ── Results ─────────────────────────────────────────────────────────────

    /// The result of one turn of a child, from its row first.
    #[allow(clippy::too_many_arguments)]
    fn result_of(&self, id: &str, name: &str, cwd: &str, row: Option<&SubagentRow>, turn: i64, outcome: Outcome, facts: Option<(Option<String>, Option<i64>)>) -> SubAgentResult {
        let (model, duration_ms) = facts.unwrap_or_default();
        SubAgentResult {
            outcome,
            agent_id: id.to_string(),
            name: row.map_or_else(|| name.to_string(), |r| r.name.clone()),
            turn,
            model: model.or_else(|| row.and_then(|r| r.model.clone())),
            agent_type: row.and_then(|r| r.agent_type.clone()),
            duration_ms,
            cwd: cwd.to_string(),
            branch: self.inner.host.branch_of(cwd).or_else(|| row.and_then(|r| r.branch.clone())),
            stopped_by_parent: false,
            row_written: false,
        }
    }

    /// One result of one turn, recorded once: collected by a foreground call,
    /// or sent to the parent.
    pub fn emit_child_result(&self, parent_session_key: &str, result: SubAgentResult, exit_code: Option<i64>) {
        let _turn = self.turn();
        if !self.state().delivered.insert(result.key()) {
            return;
        }
        let undelivered = result.outcome.status == "undelivered";
        if undelivered {
            self.state().children.entry(result.agent_id.clone()).or_default().undelivered_reported = true;
            // Turn 0: the retire clock starts, turn 1 stays open for a late prompt.
            self.store().mark_turn_reported(&result.agent_id, 0);
        } else {
            self.store().mark_turn_reported(&result.agent_id, result.turn);
        }
        let finished = !undelivered
            && self.state().children.get_mut(&result.agent_id).is_some_and(|child| {
                child.phase = Phase::Finished;
                // A look already in flight may set the phase back: read again.
                child.last_size = -1;
                true
            });
        if finished {
            self.inner.host.wait_changed(parent_session_key);
        }
        self.inner.host.broadcast();
        {
            let mut state = self.state();
            if let Some(hold) = state.holds.get_mut(&result.agent_id) {
                if hold.waiters.is_empty() {
                    hold.held.push_back(result);
                } else {
                    for (_, waiter) in hold.waiters.drain(..) {
                        let _ = waiter.send(result.clone());
                    }
                }
                return;
            }
        }
        self.deliver_child_result(&result, exit_code, Some(parent_session_key));
    }

    /// Written on the child's row first, so a restart cannot lose it, then
    /// handed over. A terminal parent gets no push.
    pub fn deliver_child_result(&self, result: &SubAgentResult, exit_code: Option<i64>, parent_key: Option<&str>) {
        let _turn = self.turn();
        let parent = parent_key.map(str::to_string).or_else(|| self.store().get(&result.agent_id).map(|r| r.parent_session_key));
        let Some(parent) = parent.filter(|p| p.starts_with("topic:")) else { return };
        if !self.inner.host.has_result_handler() {
            return;
        }
        self.store().add_pending_result(&result.agent_id, result);
        let info = ExitInfo {
            parent_session_key: parent,
            child_id: result.agent_id.clone(),
            name: result.name.clone(),
            outcome: result.outcome.clone(),
            exit_code,
            branch: result.branch.clone(),
            turn: result.turn,
            model: result.model.clone(),
            agent_type: result.agent_type.clone(),
            duration_ms: result.duration_ms,
            cwd: result.cwd.clone(),
            stopped_by_parent: result.stopped_by_parent,
            row_written: result.row_written,
        };
        if let Err(error) = self.inner.host.deliver_result(info) {
            eprintln!("[Terminal] subAgentExitHandler failed for {}: {error}", result.agent_id);
        }
    }

    /// The result reached the parent chat: the copy kept on the row can go.
    pub fn settle_result(&self, child_id: &str, turn: i64, status: &str) {
        self.store().clear_pending_result(child_id, turn, status);
    }

    /// The card is a row of the parent chat now; only its turn is still owed.
    pub fn mark_row_written(&self, child_id: &str, turn: i64, status: &str) {
        self.store().mark_pending_row_written(child_id, turn, status);
    }

    fn redeliver_pending(&self) {
        for (row, results) in self.store().all_pending_results() {
            for result in results {
                if !self.state().delivered.insert(result.key()) {
                    continue;
                }
                self.deliver_child_result(&result, None, Some(&row.parent_session_key));
            }
        }
    }

    // ── The watch on CLI children ───────────────────────────────────────────

    /// Fold the child's transcript up to its end, reading only what was
    /// appended. A file cut short, or another under the same name, starts over.
    fn fold_transcript<'a>(&self, child: &'a mut ChildState, path: &str, stat: Option<(u64, u64)>) -> &'a mut dyn ChildTally {
        let stale = child.transcript.as_ref().is_none_or(|cur| cur.path != path || stat.is_some_and(|(size, ino)| ino != cur.ino || size < cur.tally.offset()));
        if stale {
            child.transcript = None;
        }
        let cursor = child.transcript.get_or_insert_with(|| TranscriptCursor {
            path: path.to_string(),
            ino: stat.map_or(0, |s| s.1),
            tally: self.inner.transcripts.open(path),
        });
        if stat.is_some() {
            cursor.tally.read_appended();
        }
        &mut *cursor.tally
    }

    /// Report the turns a live child has finished.
    pub fn check_child_turns(&self, mut child: ChildRef) {
        let _turn = self.turn();
        let Some(row) = self.store().get(&child.id).filter(|r| r.state == "running") else { return };
        self.inner.host.adopt_transcript_id(&mut child);
        let Some(session) = child.claude_session_id.as_deref().filter(|s| !s.is_empty()) else {
            self.state().children.entry(child.id.clone()).or_default();
            return;
        };
        let path = self.inner.transcripts.path(&child.cwd, session);
        let stat = file_id(&path);
        let (pending, model, before, after) = {
            let mut state = self.state();
            let rt = state.children.entry(child.id.clone()).or_default();
            // After a restart the row says what this process has forgotten.
            let seeded_at = rt
                .seeded_at
                .map(|at| at as f64)
                .or_else(|| (row.turns_reported == 0).then(|| parse_iso(&row.created_at).map_or(f64::NAN, |ms| ms as f64)));
            let undelivered_reported = rt.undelivered_reported || (row.turns_reported == 0 && row.reported_at.is_some());
            let size = stat.map_or(-1, |s| s.0 as i64);
            let undelivered_due = seeded_at.is_some() && !undelivered_reported;
            // A closed turn waiting on silent background work ends by the clock.
            let awaits = rt.transcript.as_ref().is_some_and(|t| t.tally.awaits_background());
            if size == rt.last_size && !(undelivered_due && rt.phase == Phase::WaitingPrompt) && !awaits {
                return;
            }
            rt.last_size = size;
            let before = rt.phase;
            let tally = self.fold_transcript(rt, &path, stat);
            tally.forget_turns(row.turns_reported);
            let prompts = tally.prompts();
            let pending: Vec<_> = tally
                .pending_turns(row.turns_reported, seeded_at, self.now(), undelivered_reported)
                .into_iter()
                .map(|(turn, outcome)| (turn, outcome, tally.turn_duration_ms(turn)))
                .collect();
            let model = tally.model();
            rt.phase = phase_of(prompts, row.turns_reported);
            (pending, model, before, rt.phase)
        };
        for (turn, outcome, duration) in pending {
            let result = self.result_of(&child.id, &child.name, &child.cwd, Some(&row), turn, outcome, Some((model.clone(), duration)));
            self.emit_child_result(&row.parent_session_key, result, None);
        }
        if after != before {
            self.inner.host.broadcast();
            self.inner.host.wait_changed(&row.parent_session_key);
        }
    }

    /// Retire a finished child idle since its report: PTY closed, row kept.
    pub fn retire_idle_child(&self, child: &ChildRef, now: i64, idle_ms: i64) -> bool {
        let _turn = self.turn();
        let Some(row) = self.store().get(&child.id).filter(|r| r.state == "running") else { return false };
        let Some(reported_at) = row.reported_at.as_deref().filter(|r| !r.is_empty()) else { return false };
        let phase = self.state().children.entry(child.id.clone()).or_default().phase;
        if phase != Phase::Finished && !(phase == Phase::WaitingPrompt && row.turns_reported == 0) {
            return false;
        }
        if parse_iso(reported_at).is_some_and(|at| now - at < idle_ms) {
            return false;
        }
        if self.state().holds.contains_key(&child.id) {
            return false;
        }
        self.inner.host.park(child, idle_ms, &|| self.store().set_state(&child.id, "retired"))
    }

    /// One pass over the live children: their turns, then retirement.
    pub fn watch_children(&self) {
        if std::mem::replace(&mut self.state().watch_running, true) {
            return;
        }
        for child in self.inner.host.live_children() {
            self.check_child_turns(child.clone());
            self.retire_idle_child(&child, self.now(), RETIRE_IDLE_MS);
        }
        self.state().watch_running = false;
    }

    /// Start the watch, once.
    pub fn start_child_watch(&self) {
        if self.state().watch_timer.is_some() {
            return;
        }
        let weak = Arc::downgrade(&self.inner);
        let clock = self.inner.clock.clone();
        let task = self.inner.handle.spawn(async move {
            loop {
                clock.sleep(CHILD_WATCH_MS).await;
                let Some(inner) = weak.upgrade() else { return };
                let runtime = Runtime { inner };
                runtime.watch_children();
                let _turn = runtime.turn();
                for (result, parent) in runtime.inner.host.stale_results() {
                    runtime.deliver_child_result(&result, None, Some(&parent));
                }
            }
        });
        self.state().watch_timer = Some(task.abort_handle());
    }

    /// The `Stop` hook of a child's session: look now, not at the next tick.
    pub fn note_stop_hook(&self, claude_session_id: &str) {
        for child in self.inner.host.live_children() {
            if child.claude_session_id.as_deref() == Some(claude_session_id) {
                self.after(300, move |rt| rt.check_child_turns(child));
            }
        }
    }

    /// Forget what this process remembers of its children, as a restart does.
    pub fn forget(&self) {
        let mut state = self.state();
        state.children.clear();
        state.delivered.clear();
        self.inner.host.reset_stale_sweep();
        for (_, hold) in state.holds.drain() {
            if let Some(timer) = hold.timer {
                timer.abort();
            }
        }
    }

    // ── A child's end ───────────────────────────────────────────────────────

    /// A child's process ended: its row records it, and the turn it was in is
    /// reported unless it was already. A Reload is not an end.
    pub fn report_child_end(&self, child: ChildRef, exit_code: Option<i64>, ending: &str) {
        let report = self.end_of(child, exit_code, ending);
        if let Some(report) = report {
            self.inner.handle.spawn(report);
        }
    }

    /// The row is written at once; the future reads the transcript and reports.
    fn end_of(&self, child: ChildRef, exit_code: Option<i64>, ending: &str) -> Option<impl Future<Output = ()> + Send + 'static> {
        let _turn = self.turn();
        let parent = child.parent_session_key.clone().filter(|p| !p.is_empty())?;
        let row = self.store().get(&child.id);
        if row.as_ref().is_some_and(|r| r.state == "retired") {
            return None;
        }
        let reloaded = ending == "reloaded";
        if row.is_some() && !reloaded {
            self.store().set_state(&child.id, if ending == "lost" { "lost" } else { "stopped" });
        }
        let undelivered_in_memory = {
            let mut state = self.state();
            let known = state.children.get(&child.id).is_some_and(|c| c.undelivered_reported);
            if !reloaded {
                state.children.remove(&child.id);
            }
            known
        };
        let runtime = self.clone();
        let ending = ending.to_string();
        Some(async move {
            let verdict = |lines: Option<&[String]>| {
                let latest = runtime.store().get(&child.id);
                let turns_reported = latest.as_ref().map_or(0, |r| r.turns_reported);
                runtime.inner.transcripts.ending_turn(
                    lines,
                    Ending {
                        turns_reported,
                        // On the row too: a restart forgot what was reported.
                        undelivered_reported: undelivered_in_memory || latest.is_some_and(|r| r.turns_reported == 0 && r.reported_at.is_some()),
                        ending: &ending,
                        exit_code,
                    },
                )
            };
            // Anything but `completed` is read again: the last record may still
            // be in the CLI's buffer.
            let mut lines = None;
            for attempt in 0..3 {
                runtime.inner.clock.sleep(if attempt == 0 { 800 } else { 700 }).await;
                lines = runtime.inner.host.read_lines(&child).await;
                let _turn = runtime.turn();
                if verdict(lines.as_deref()).is_none_or(|v| v.1.status == "completed") {
                    break;
                }
            }
            let _turn = runtime.turn();
            let Some((turn, outcome)) = verdict(lines.as_deref()) else { return };
            let transcripts = &runtime.inner.transcripts;
            let facts = lines.as_deref().map(|l| (transcripts.child_model(l), transcripts.turn_duration_ms(l, turn)));
            let latest = runtime.store().get(&child.id);
            let mut result = runtime.result_of(&child.id, &child.name, &child.cwd, latest.as_ref(), turn, outcome, facts);
            result.stopped_by_parent = ending == "stopped";
            runtime.emit_child_result(&parent, result, exit_code);
        })
    }

    /// A native child's turn is over: reported like a CLI child's.
    pub fn report_native_child_turn(&self, child: (&str, &str, &str, &str), turn: i64, outcome: Outcome, facts: Option<(Option<String>, Option<i64>)>, stopped_by_parent: bool) {
        let _turn = self.turn();
        let (id, name, cwd, parent) = child;
        let row = self.store().get(id);
        let mut result = self.result_of(id, name, cwd, row.as_ref(), turn, outcome, facts);
        result.stopped_by_parent = stopped_by_parent;
        self.emit_child_result(parent, result, None);
    }

    fn report_lost_children(&self) {
        let live: HashSet<String> = self.inner.host.live_children().into_iter().map(|c| c.id).collect();
        for row in self.store().running(None) {
            // A native child is adopted by `native`; a remote one runs on its node.
            if live.contains(&row.id) || row.runtime == "topics" || row.remote_machine_id.as_deref().is_some_and(|m| !m.is_empty()) {
                continue;
            }
            let child = ChildRef {
                id: row.id,
                name: row.name,
                created_at: row.created_at,
                cwd: row.cwd,
                claude_session_id: row.claude_session_id,
                parent_session_key: Some(row.parent_session_key),
                spawn_prompt_snippet: row.prompt_snippet,
            };
            self.report_child_end(child, None, "lost");
        }
    }

    /// Dormant terminal rows of children that ended more than 24 hours ago.
    fn sweep_dormant_rows(&self) {
        let now = self.now();
        for (id, created_at) in self.inner.host.dormant_child_rows() {
            let sub = self.store().get(&id);
            let ended_at = match &sub {
                Some(sub) => sub.ended_at.as_deref().and_then(parse_iso),
                None => created_at.as_deref().and_then(parse_iso),
            };
            if ended_at.is_some_and(|at| now - at > RESUME_WINDOW_MS) {
                self.inner.host.delete_terminal_row(&id);
            }
        }
    }

    /// Once, after the roster is reconciled and a result handler is wired.
    pub fn boot_child_sweep(&self) {
        let _turn = self.turn();
        if self.state().boot_swept || !self.inner.host.has_result_handler() {
            return;
        }
        self.state().boot_swept = true;
        self.report_lost_children();
        self.sweep_dormant_rows();
        self.redeliver_pending();
    }

    // ── Limits, models, wake state, phases ──────────────────────────────────

    /// Why a new child of `parent_key` cannot start. A `None` without
    /// `skip_memory` IS the admission: it takes the reservation.
    pub fn limit_refusal(&self, parent_key: &str, live_depth: u32, live_child_ids: &[String], skip_memory: bool) -> Option<String> {
        if live_depth.max(self.store().depth(parent_key)) + 1 > MAX_AGENT_DEPTH {
            return Some(format!("sub-agent depth limit ({MAX_AGENT_DEPTH}) reached"));
        }
        if skip_memory {
            return None;
        }
        // Asked before the turn is taken: the dispatcher answers, and it may be
        // waiting for the turn itself (`wake_owed`). Neither wait has an end.
        let room = self.inner.host.machine_room();
        let _turn = self.turn();
        // An adopted chat is not counted as a child.
        let mut mine: HashSet<String> = self.store().running(Some(parent_key)).into_iter().filter(|r| !self.store().is_adopted(&r.id)).map(|r| r.id).collect();
        mine.extend(live_child_ids.iter().cloned());
        self.inner.host.admit_local_child(parent_key, mine.len(), room.as_ref())
    }

    /// The model a chat parent runs on: its pin, or its provider's default.
    pub fn chat_parent_model(&self, model: Option<&str>, provider: Option<&str>) -> Option<String> {
        match model.filter(|m| !m.is_empty()) {
            Some(model) => Some(model.to_string()),
            None => self.inner.host.default_model(provider),
        }
    }

    /// The model of a CLI parent: the last assistant record of its transcript.
    pub fn parent_transcript_model(&self, cwd: &str, claude_session_id: Option<&str>) -> Option<String> {
        let session = claude_session_id.filter(|s| !s.is_empty())?;
        let path = self.inner.transcripts.path(cwd, session);
        let text = self.inner.transcripts.read_end(&path, 1024 * 1024)?;
        text.split('\n').rev().filter(|l| l.contains("\"assistant\"")).find_map(|line| {
            let event: Value = serde_json::from_str(js_trim(line)).ok()?;
            let model = event.pointer("/message/model")?.as_str()?;
            (event["type"] == "assistant" && model != "<synthetic>").then(|| model.to_string())
        })
    }

    pub fn wake_owed(&self, parent_session_key: &str) -> bool {
        self.wake_state(parent_session_key) != "none"
    }

    /// `running` while a child's turn is open, `wake-queued` when only a result
    /// still has to reach the chat, else `none`.
    pub fn wake_state(&self, parent_session_key: &str) -> &'static str {
        let _turn = self.turn();
        let mut held = false;
        for row in self.store().running(Some(parent_session_key)) {
            if self.child_phase(&row.id) != Some(Phase::Finished) {
                return "running";
            }
            held |= self.state().holds.get(&row.id).is_some_and(|h| !h.held.is_empty());
        }
        if held || self.store().parent_has_pending_results(parent_session_key) {
            "wake-queued"
        } else {
            "none"
        }
    }

    pub fn child_phase(&self, id: &str) -> Option<Phase> {
        self.state().children.get(id).map(|c| c.phase)
    }

    /// A CLI child's phase now, read off the transcript after a restart.
    pub fn cli_child_phase_now(&self, id: &str, cwd: &str, claude_session_id: Option<&str>, turns_reported: i64) -> Option<Phase> {
        let _turn = self.turn();
        let known = self.child_phase(id);
        let Some(session) = claude_session_id.filter(|s| !s.is_empty()) else { return known };
        if known.is_some() {
            return known;
        }
        let path = self.inner.transcripts.path(cwd, session);
        let stat = file_id(&path);
        let mut state = self.state();
        let rt = state.children.entry(id.to_string()).or_default();
        let prompts = self.fold_transcript(rt, &path, stat).prompts();
        rt.phase = phase_of(prompts, turns_reported);
        Some(rt.phase)
    }

    /// A child was just told something: its turn is open.
    pub fn note_child_seeded(&self, id: &str, working: bool) {
        let _turn = self.turn();
        let now = self.now();
        self.state().children.entry(id.to_string()).or_default().seeded_at = Some(now);
        if working {
            self.set_child_phase(id, Phase::Working);
        }
    }

    /// Every writer of a phase goes through here, so the parent chat is told.
    pub fn set_child_phase(&self, id: &str, phase: Phase) {
        let _turn = self.turn();
        {
            let mut state = self.state();
            let rt = state.children.entry(id.to_string()).or_default();
            if rt.phase == phase {
                return;
            }
            rt.phase = phase;
        }
        if let Some(row) = self.store().get(id) {
            self.inner.host.wait_changed(&row.parent_session_key);
        }
    }

    /// `send_to_agent` on a live child: a new turn is open.
    pub fn note_child_steered(&self, id: &str) {
        let _turn = self.turn();
        if !self.state().children.contains_key(id) {
            return;
        }
        self.set_child_phase(id, Phase::Working);
        self.inner.host.broadcast();
    }

    // ── read_agent ──────────────────────────────────────────────────────────

    /// A CLI child's output from its transcript, paged by byte offset; the raw
    /// scrollback while the transcript is not there yet.
    pub async fn read_agent_output(&self, cwd: &str, claude_session_id: Option<&str>, since: f64, terminal_buffer: impl Future<Output = String> + Send) -> ReadOutput {
        if let Some(session) = claude_session_id.filter(|s| !s.is_empty()) {
            let path = self.inner.transcripts.path(cwd, session);
            let transcripts = self.inner.transcripts.clone();
            let read = tokio::task::spawn_blocking(move || read_from(&*transcripts, &path, since)).await;
            if let Ok(Ok(output)) = read {
                return output;
            }
        }
        let next_offset = if since.is_finite() && since > 0.0 { since as u64 } else { 0 };
        ReadOutput { events: Vec::new(), next_offset, source: "buffer", buffer: Some(terminal_buffer.await) }
    }
}

fn phase_of(prompts: i64, turns_reported: i64) -> Phase {
    if prompts == 0 {
        Phase::WaitingPrompt
    } else if prompts <= turns_reported {
        Phase::Finished
    } else {
        Phase::Working
    }
}

fn read_from(transcripts: &dyn ChildTranscripts, path: &str, since: f64) -> std::io::Result<ReadOutput> {
    let size = std::fs::metadata(path)?.len();
    let mut start = if since.is_finite() && since >= 0.0 { since as u64 } else { 0 };
    // Truncated or rotated: read again from the top.
    if start > size {
        start = 0;
    }
    let mut output = ReadOutput { events: Vec::new(), next_offset: size, source: "jsonl", buffer: None };
    if start == size {
        return Ok(output);
    }
    let mut file = std::fs::File::open(path)?;
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.take(size - start).read_to_end(&mut bytes)?;
    let chunk = String::from_utf8_lossy(&bytes);
    let (head, remainder) = match chunk.rsplit_once('\n') {
        Some((head, rest)) => (head, rest),
        None => ("", &*chunk),
    };
    // The partial last line is read again by the next call.
    output.next_offset = size.saturating_sub(remainder.len() as u64);
    for line in head.split('\n').filter(|l| !l.is_empty()) {
        let Some(event) = transcripts.parse_line(line) else { continue };
        if event.kind == "assistant" {
            let text = assistant_text(&event.raw);
            if !text.is_empty() {
                output.events.push(ReadEvent { kind: "assistant", text: Some(text), name: None, input: None });
            }
        } else if event.kind == "tool_use" {
            output.events.push(ReadEvent { kind: "tool_use", text: None, name: event.name, input: event.input });
        }
    }
    Ok(output)
}
