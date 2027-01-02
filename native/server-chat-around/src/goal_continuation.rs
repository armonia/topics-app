//! The side of the goal loop that touches the world (`server/services/goal-continuation.ts`):
//! the judge call, the resend, the waits on background work. The rules live in
//! `goal-loop.ts` and come through [`GoalRules`].
//!
//! Writes `topic_goals` through [`crate::goals`]; the chat rows it needs are
//! written by the host, the one writer of `messages`.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::{json, Value};
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_core::Db;

use crate::goals::{self, GoalError, LoopUpdate};
use crate::ports::{GoalHost, GoalRules, HookResend, PortFuture, RouteReply};

pub const GOAL_CHECK_IN_MS: i64 = 30 * 60_000;
pub const GOAL_CHECK_IN_LIMIT: u32 = 3;
/// Wait for the wake a reported task promised before looking again.
pub const GOAL_WAKE_RECHECK_MS: i64 = 60_000;

pub fn goal_check_in_delay_ms(spent: u32) -> i64 {
    GOAL_CHECK_IN_MS << spent.min(2)
}

/// What the route hands over once a turn is finalized.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TurnEnd {
    pub session_key: String,
    pub topic_id: String,
    pub dispatched: bool,
    pub end: String,
    pub cause: Option<String>,
    pub discarded: bool,
    pub pending_ask: bool,
    pub background_work: bool,
    pub background_wake_only: bool,
    pub from_human: bool,
    pub woken: bool,
    pub used_tools: bool,
    pub last_assistant_text: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct LoopCounters {
    pub continuations: i64,
    pub idle_turns: i64,
    pub state: String,
}

/// `kind` is `continue`, `achieved`, `blocked`, `capped`, `stalled` or `undecided`.
#[derive(Debug, Clone, PartialEq)]
pub struct LoopAction {
    pub kind: String,
    pub attempt: i64,
}

/// A continuation on its way to the chat route.
#[derive(Debug, Clone, PartialEq)]
pub struct Resend {
    pub session_key: String,
    pub text: String,
    pub attempt: i64,
    /// `goal-nudge` when `None`, `ripresa` or `hook-nudge`.
    pub mark: Option<String>,
    /// Which `turn-end` hook asked, written on the row.
    pub asked_by: Option<Value>,
    /// The goal a nudge pushes: one that waited is dropped if that goal no longer runs.
    pub goal_id: Option<String>,
}

/// The body of `POST /api/chat` for a continuation: the mark keeps the row honest.
pub fn continuation_body(resend: &Resend) -> Value {
    let mut body = json!({ "sessionKey": resend.session_key, "messages": [{ "role": "user", "content": resend.text }] });
    let fields: &[&str] = match resend.mark.as_deref() {
        Some("ripresa") => &["ripresa", "toolBudgetResume"],
        Some("hook-nudge") => &["hookNudge"],
        _ => &["goalNudge"],
    };
    for field in fields {
        body[*field] = json!(resend.attempt);
    }
    if let Some(goal_id) = &resend.goal_id {
        body["goalId"] = json!(goal_id);
    }
    if let Some(asked_by) = &resend.asked_by {
        body["hookAsker"] = asked_by.clone();
    }
    body
}

/// What the route's answer to a continuation means: a refusal was not sent.
pub fn continuation_outcome(reply: Option<&RouteReply>) -> Result<(), String> {
    match reply {
        Some(r) if !(200..300).contains(&r.status) => Err(format!("the chat route answered {}", r.status)),
        _ => Ok(()),
    }
}

/// What the goal reads of the session's background work when a turn ends.
/// `provider_state` is `backgroundState`; `has_background_work` stands in without it.
pub fn background_of_turn(provider_state: Option<&str>, has_background_work: bool, command: &str, subagent: &str, card: &str, waits: &str) -> (bool, bool) {
    let state = provider_state.unwrap_or(if has_background_work { "running" } else { "none" });
    let states = [state, command, subagent, card, waits];
    let work = states.iter().any(|s| *s != "none");
    let wake_only = states.contains(&"wake-queued") && states.iter().all(|s| matches!(*s, "wake-queued" | "none"));
    (work, wake_only)
}

#[derive(Clone)]
struct Waiting {
    info: TurnEnd,
    since: i64,
    timer: Option<u64>,
    wake_only: bool,
}

#[derive(Default)]
struct State {
    resumed_after_budget: HashSet<String>,
    deferred: HashMap<String, Waiting>,
    check_ins: HashMap<String, u32>,
    /// Check-ins that reached a free session: only these count toward the pause.
    idle_check_ins: HashMap<String, u32>,
    counted_goal: HashMap<String, String>,
    held: HashMap<String, (TurnEnd, bool, bool)>,
}

pub struct GoalContinuation {
    db: Db,
    host: Arc<dyn GoalHost>,
    rules: Arc<dyn GoalRules>,
    state: Mutex<State>,
}

fn id_of(goal: &Value) -> String {
    goal["id"].as_str().unwrap_or_default().to_owned()
}

impl GoalContinuation {
    pub fn new(db: Db, host: Arc<dyn GoalHost>, rules: Arc<dyn GoalRules>) -> Self {
        Self { db, host, rules, state: Mutex::default() }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn log(&self, line: &str) {
        self.host.log(line);
    }

    async fn active_goal(&self, topic_id: &str) -> Result<Option<Value>, String> {
        let topic = topic_id.to_owned();
        self.db.read(move |c| Ok(goals::get_active_goal(c, &topic))).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
    }

    async fn change<T: Send + 'static>(&self, change: impl FnOnce(&Connection) -> Result<T, GoalError> + Send + 'static) -> Result<T, String> {
        self.db.write(move |c| Ok(change(c))).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
    }

    async fn set_loop(&self, goal_id: String, update: LoopUpdate) -> Result<Option<Value>, String> {
        self.change(move |c| goals::set_goal_loop(c, &goal_id, &update)).await
    }

    async fn announce(&self, topic_id: &str) {
        match self.active_goal(topic_id).await {
            Ok(goal) => self.host.broadcast(json!({ "type": "goal:updated", "topicId": topic_id, "goal": goal })),
            Err(error) => self.log(&format!("goal-loop: cannot read the goal ({error})")),
        }
    }

    fn reset_check_ins(state: &mut State, session: &str) {
        state.check_ins.remove(session);
        state.idle_check_ins.remove(session);
    }

    fn drop_waiting(&self, state: &mut State, session: &str) -> Option<Waiting> {
        let waiting = state.deferred.remove(session)?;
        if let Some(timer) = waiting.timer {
            self.host.clear_timer(timer);
        }
        Some(waiting)
    }

    /// Waits for the background work and arms what looks again if it never reports.
    fn defer(&self, info: TurnEnd) -> &'static str {
        let session = info.session_key.clone();
        let now = self.host.now_ms();
        let wake_only = info.background_wake_only;
        let mut state = self.state();
        if let Some(previous) = state.deferred.get_mut(&session) {
            if previous.wake_only == wake_only && previous.timer.is_some() {
                previous.info = info;
                return "background";
            }
        }
        let previous = state.deferred.get(&session);
        if let Some(timer) = previous.and_then(|p| p.timer) {
            self.host.clear_timer(timer);
        }
        let since = match previous {
            Some(p) if !p.wake_only && !wake_only => p.since,
            _ => now,
        };
        let spent = state.check_ins.get(&session).copied().unwrap_or(0);
        let delay = if wake_only {
            Some(GOAL_WAKE_RECHECK_MS)
        } else if state.idle_check_ins.get(&session).copied().unwrap_or(0) < GOAL_CHECK_IN_LIMIT {
            Some((since + goal_check_in_delay_ms(spent) - now).max(0))
        } else {
            None
        };
        let timer = delay.map(|ms| self.host.set_timer(&session, ms));
        state.deferred.insert(session.clone(), Waiting { info, since, timer, wake_only });
        let what = if wake_only {
            "a background task just reported, the goal waits for the wake answering it".to_owned()
        } else {
            let check = match delay {
                Some(ms) => format!(" (check-in in {} min)", (ms + 30_000) / 60_000),
                None => " (check-ins paused until the next message)".into(),
            };
            format!("background work still running, the goal waits for the turn it wakes{check}")
        };
        self.log(&format!("goal-loop: {session}: {what}"));
        "background"
    }

    /// A timer set through [`GoalHost::set_timer`] fired.
    pub async fn check_in(&self, session: &str) {
        let waiting = {
            let mut state = self.state();
            let Some(w) = state.deferred.get(session).cloned() else { return };
            // A turn in flight ends by itself, and its end decides.
            let rearm = if self.host.is_busy(session) {
                Some(None)
            } else if self.host.wake_queued(session) || !self.host.gate_allows(&w.info.topic_id) {
                // A wake about to start, or a paused project: no check-in is spent.
                Some(Some(self.host.set_timer(session, GOAL_WAKE_RECHECK_MS)))
            } else if self.host.declared_wait(session) {
                // The server owes this chat a wake, at the deadline at the latest. The
                // clock counts from the oldest work the goal waited for, so a wait
                // declared a moment ago would be checked in on at once.
                Some(Some(self.host.set_timer(session, GOAL_WAKE_RECHECK_MS)))
            } else {
                None
            };
            if let Some(timer) = rearm {
                if let Some(entry) = state.deferred.get_mut(session) {
                    entry.timer = timer;
                }
                return;
            }
            state.deferred.remove(session);
            if !w.wake_only {
                *state.check_ins.entry(session.to_owned()).or_insert(0) += 1;
                *state.idle_check_ins.entry(session.to_owned()).or_insert(0) += 1;
            }
            w
        };
        let why = if waiting.wake_only {
            "the wake a background report promised did not come, judging the waiting turn"
        } else {
            "checking in on the goal after its background work ran without reporting"
        };
        self.log(&format!("goal-loop: {session}: {why}"));
        let info = TurnEnd { background_work: false, ..waiting.info.clone() };
        let outcome = self.judge(info, self.host.background_work(session), true).await;
        if outcome != "busy" {
            return;
        }
        // The judge was paid, so the interval doubles; nothing reached the chat,
        // so the pause after three does not move.
        let mut state = self.state();
        let spent = state.check_ins.get(session).copied().unwrap_or(0);
        if !waiting.wake_only {
            let idle = state.idle_check_ins.get(session).copied().unwrap_or(1);
            state.idle_check_ins.insert(session.to_owned(), idle.saturating_sub(1));
        }
        let delay = if waiting.wake_only { GOAL_WAKE_RECHECK_MS } else { goal_check_in_delay_ms(spent) };
        if !state.deferred.contains_key(session) {
            let timer = Some(self.host.set_timer(session, delay));
            state.deferred.insert(session.to_owned(), Waiting { timer, ..waiting });
        }
    }

    /// A turn that ran a tool, or a wake, is progress: the idle streak restarts.
    async fn note_progress(&self, goal: Option<&Value>, info: &TurnEnd) {
        let Some(goal) = goal else { return };
        if goal["idleTurns"].as_i64().unwrap_or(0) == 0 || !(info.used_tools || info.woken) {
            return;
        }
        // The next judged turn counts again if this write fails.
        let _ = self.set_loop(id_of(goal), LoopUpdate { idle_turns: Some(0), ..Default::default() }).await;
    }

    /// The goal of the turn's topic, with the counters and pause of a new turn applied.
    async fn read_for_turn(&self, info: &TurnEnd) -> Result<Option<Value>, String> {
        let session = info.session_key.as_str();
        let mut goal = self.active_goal(&info.topic_id).await?;
        if let Some(goal) = &goal {
            let id = id_of(goal);
            let mut state = self.state();
            if state.counted_goal.get(session) != Some(&id) {
                if state.counted_goal.contains_key(session) {
                    Self::reset_check_ins(&mut state, session);
                    self.drop_waiting(&mut state, session);
                }
                state.counted_goal.insert(session.to_owned(), id);
            }
        }
        // The person's message lifts a pause.
        let blocked = goal.as_ref().filter(|g| info.from_human && g["loopState"] == "blocked").map(id_of);
        if let Some(id) = blocked {
            let update = LoopUpdate { state: Some("running".into()), idle_turns: Some(0), ..Default::default() };
            goal = self.set_loop(id, update).await?.or(goal);
            self.announce(&info.topic_id).await;
        }
        Ok(goal)
    }

    /// The end of a turn, seen by the goal. The answer says what was decided.
    pub async fn on_turn_end(&self, info: TurnEnd) -> String {
        let session = info.session_key.clone();
        {
            let mut state = self.state();
            if info.end == "end_turn" {
                state.resumed_after_budget.remove(&session);
            }
            if info.from_human {
                Self::reset_check_ins(&mut state, &session);
            }
        }
        let goal = match self.read_for_turn(&info).await {
            Ok(goal) => goal,
            Err(error) => {
                self.log(&format!("goal-loop: cannot read the goal ({error})"));
                return "error".into();
            }
        };
        let without_background = TurnEnd { background_work: false, ..info.clone() };
        if info.background_work && self.rules.turn_can_continue(&without_background, goal.as_ref()) {
            // A message typed while the goal waited starts a fresh stretch.
            if info.from_human {
                self.drop_waiting(&mut self.state(), &session);
            }
            self.note_progress(goal.as_ref(), &info).await;
            return self.defer(info).into();
        }
        // An empty or failed wake with the work still listed keeps the goal waiting.
        let still = self.state().deferred.get(&session).map(|w| w.info.clone());
        let empty_or_failed = (info.discarded && info.end == "end_turn")
            || info.end == "error"
            || (info.end == "cancelled" && info.cause.as_deref() != Some("user"));
        if let Some(still) = still.filter(|_| empty_or_failed && !info.dispatched && info.background_work) {
            if info.from_human {
                self.drop_waiting(&mut self.state(), &session);
            }
            self.note_progress(goal.as_ref(), &info).await;
            return self.defer(TurnEnd { background_wake_only: info.background_wake_only, ..still }).into();
        }
        let waiting = {
            let mut state = self.state();
            let waiting = self.drop_waiting(&mut state, &session);
            if !info.background_work {
                Self::reset_check_ins(&mut state, &session);
            }
            waiting
        };
        // The empty wake after the work reported: judge the turn that did it.
        match waiting {
            Some(w) if info.discarded && info.end == "end_turn" && !info.dispatched => {
                self.judge(TurnEnd { background_work: false, ..w.info }, false, false).await
            }
            _ => self.judge(info, false, false).await,
        }
    }

    /// Is the goal of this chat waiting for background work?
    pub fn is_waiting(&self, session: &str) -> bool {
        self.state().deferred.contains_key(session)
    }

    /// The person stopped the background work the goal was waiting for.
    pub fn stop_waiting(&self, session: &str) {
        let mut state = self.state();
        if self.drop_waiting(&mut state, session).is_some() {
            self.log(&format!("goal-loop: {session}: its background work was stopped, the goal stops waiting for it"));
        }
        Self::reset_check_ins(&mut state, session);
    }

    /// "Continua" on a paused project: the parked round is judged again.
    pub async fn resume_held(&self, key: &str) {
        let parked = self.state().held.remove(key);
        if let Some((info, background, check_free)) = parked {
            self.judge(info, background, check_free).await;
        }
    }

    async fn resend(&self, info: &TurnEnd, text: String, attempt: i64, mark: Option<&str>, goal_id: Option<String>, what: &str) {
        let resend = Resend { session_key: info.session_key.clone(), text, attempt, mark: mark.map(str::to_owned), asked_by: None, goal_id };
        if let Err(error) = self.host.resend(resend).await {
            self.log(&format!("goal-loop: {what} did not go through ({error})"));
        }
    }

    fn judge<'a>(&'a self, info: TurnEnd, background_still_running: bool, check_free: bool) -> std::pin::Pin<Box<dyn std::future::Future<Output = String> + Send + 'a>> {
        Box::pin(self.judge_turn(info, background_still_running, check_free))
    }

    async fn judge_turn(&self, info: TurnEnd, background_still_running: bool, check_free: bool) -> String {
        let session = info.session_key.as_str();
        // A sub-agent its parent stopped is not pushed on.
        if self.host.stopped_subagent_chat(&info.topic_id) {
            return "skipped".into();
        }
        // Project pause: neither the judge nor a nudge runs.
        if !self.host.gate_allows(&info.topic_id) {
            if let Some(project) = self.host.project_of_topic(&info.topic_id) {
                let key = format!("goal:{session}");
                self.state().held.insert(key.clone(), (info.clone(), background_still_running, check_free));
                self.host.hold_until_resumed(&project, &key);
            }
            self.log(&format!("goal-loop: {session}: project paused, no judge and no nudge this round"));
            return "skipped".into();
        }
        let goal = match self.active_goal(&info.topic_id).await {
            Ok(goal) => goal,
            Err(error) => {
                self.log(&format!("goal-loop: cannot read the goal ({error})"));
                return "error".into();
            }
        };
        let Some(active) = goal.as_ref().filter(|g| self.rules.turn_can_continue(&info, Some(g))) else {
            return self.resume_after_budget(&info).await;
        };

        self.log(&format!("goal-loop: judge call at={} session_key={session}", topics_server_core::js::iso_time(self.host.now_ms())));
        let content = active["content"].as_str().unwrap_or_default().to_owned();
        let steps: Vec<Value> = active["steps"].as_array().into_iter().flatten().map(|s| json!({ "content": s["content"], "status": s["status"] })).collect();
        let prompt = self.rules.judge_prompt(&content, &steps, &info.last_assistant_text);
        let verdict = match self.host.judge(&prompt, &info).await {
            Ok(answer) => {
                let verdict = self.rules.parse_verdict(&answer);
                let start: Vec<u16> = answer.encode_utf16().take(40).collect();
                let quoted = Value::String(String::from_utf16_lossy(&start)).to_string();
                self.log(&format!("goal-loop: judge said {quoted} -> {}", verdict.as_deref().unwrap_or("unreadable")));
                verdict
            }
            Err(error) => {
                self.log(&format!("goal-loop: the judge did not answer ({error})"));
                None
            }
        };
        let counters = LoopCounters {
            continuations: active["continuations"].as_i64().unwrap_or(0),
            idle_turns: active["idleTurns"].as_i64().unwrap_or(0),
            state: active["loopState"].as_str().unwrap_or("running").to_owned(),
        };
        let (action, next) = self.rules.goal_loop_step(verdict.as_deref(), &counters, info.used_tools);
        if action.kind == "undecided" {
            return "undecided".into();
        }
        // Nothing is spent on a session somebody else took while the judge thought.
        if check_free && (self.host.is_busy(session) || self.host.wake_queued(session)) {
            self.log(&format!("goal-loop: {session}: a turn started while the judge thought, it decides instead"));
            return "busy".into();
        }
        // The counters go down before the turn is bought.
        let goal_id = id_of(active);
        let nudged = goal_id.clone();
        let update = LoopUpdate { continuations: Some(next.continuations), idle_turns: Some(next.idle_turns), state: Some(next.state) };
        if let Err(error) = self.set_loop(goal_id.clone(), update).await {
            self.log(&format!("goal-loop: cannot write the counters, stopping ({error})"));
            return "error".into();
        }
        match action.kind.as_str() {
            "achieved" => {
                let now = self.host.now_ms();
                match self.change(move |c| goals::close_goal(c, &goal_id, "achieved", now)).await {
                    Ok(_) => {
                        self.announce(&info.topic_id).await;
                        self.log(&format!("goal-loop: {session}: objective reached, closed at the end of the turn"));
                    }
                    Err(error) => self.log(&format!("goal-loop: cannot close the goal ({error})")),
                }
                "achieved".into()
            }
            "blocked" => {
                self.announce(&info.topic_id).await;
                self.log(&format!("goal-loop: {session}: waiting for the human, the objective stays open"));
                "blocked".into()
            }
            "capped" | "stalled" => {
                if let Some(text) = self.rules.stop_notice(&action, &content).filter(|t| !t.is_empty()) {
                    if let Err(error) = self.write_stop_notice(&info, &text, &action.kind).await {
                        self.log(&format!("goal-loop: cannot write the stop notice ({error})"));
                    }
                }
                self.announce(&info.topic_id).await;
                self.log(&format!("goal-loop: {session}: loop stopped ({})", action.kind));
                action.kind
            }
            _ => {
                self.announce(&info.topic_id).await;
                self.log(&format!("goal-loop: {session}: continuation {} sent", action.attempt));
                let text = self.rules.nudge_text(&content, background_still_running);
                self.resend(&info, text, action.attempt, None, Some(nudged), "the continuation").await;
                "continued".into()
            }
        }
    }

    /// No goal drives the turn, but our budget of tool rounds cut it: resume once.
    async fn resume_after_budget(&self, info: &TurnEnd) -> String {
        let session = info.session_key.as_str();
        let resumed = self.state().resumed_after_budget.contains(session);
        match self.rules.tool_budget_resume_step(info, resumed).as_str() {
            "none" => "skipped".into(),
            "stop" => {
                self.state().resumed_after_budget.remove(session);
                let text = self.rules.tool_budget_stop_notice();
                if let Err(error) = self.host.write_restart_notice(&info.topic_id, session, &text).await {
                    self.log(&format!("goal-loop: {session}: cannot write the tool-budget stop notice ({error})"));
                }
                self.log(&format!("goal-loop: {session}: tool budget hit twice in a row, handing over to the human"));
                "tool-budget-stopped".into()
            }
            _ => {
                self.state().resumed_after_budget.insert(session.to_owned());
                self.log(&format!("goal-loop: {session}: turn cut by the tool budget, resuming once"));
                let text = self.rules.tool_budget_resume_text();
                self.resend(info, text, 1, Some("ripresa"), None, "the tool-budget resume").await;
                "tool-budget-resumed".into()
            }
        }
    }

    /// The one line that explains a loop stopping by itself.
    async fn write_stop_notice(&self, info: &TurnEnd, text: &str, reason: &str) -> Result<(), String> {
        let blocks = json!([{ "kind": "goal-stop", "reason": reason }]);
        let id = self.host.append_assistant_notice(&info.session_key, text, &topics_server_core::js::stringify(&blocks)).await?;
        let preview: Vec<u16> = text.encode_utf16().take(100).collect();
        self.host.broadcast(json!({
            "type": "message:new",
            "topicId": info.topic_id,
            "sessionKey": info.session_key,
            "role": "assistant",
            "messageId": id,
            "content": text,
            "preview": String::from_utf16_lossy(&preview),
            "blocks": blocks,
        }));
        Ok(())
    }

    /// The goals that waited, back after a restart.
    pub async fn resume_after_boot(&self, session_keys: &[String]) {
        for session in session_keys {
            let Some((topic_id, archived)) = self.host.topic_of_session(session) else { continue };
            if archived {
                continue;
            }
            let failed = |error: String| self.log(&format!("goal-loop: {session}: cannot resume the waiting goal ({error})"));
            let last = match self.host.last_assistant_words(session) {
                Ok(last) => last,
                Err(error) => {
                    failed(error);
                    continue;
                }
            };
            let topic = topic_id.clone();
            let dispatched = self
                .db
                .read(move |c| c.query_row("SELECT 1 FROM tasks WHERE status = 'in_progress' AND assigned_topic_id = ?", [topic], |_| Ok(())).optional())
                .await;
            let dispatched = match dispatched {
                Ok(found) => found.is_some(),
                Err(error) => {
                    failed(error.to_string());
                    continue;
                }
            };
            self.on_turn_end(TurnEnd {
                session_key: session.clone(),
                topic_id,
                dispatched,
                end: "end_turn".into(),
                pending_ask: self.host.has_open_question(session),
                used_tools: true,
                background_work: true,
                last_assistant_text: last.unwrap_or_default(),
                ..Default::default()
            })
            .await;
        }
    }
}

impl HookResend for GoalContinuation {
    fn resend<'a>(&'a self, session_key: &'a str, text: &'a str, attempt: usize, mark: &'a str, asked_by: Option<Value>) -> PortFuture<'a, Result<(), String>> {
        self.host.resend(Resend { session_key: session_key.into(), text: text.into(), attempt: attempt as i64, mark: Some(mark.into()), asked_by, goal_id: None })
    }

    fn log(&self, line: &str) {
        self.host.log(line);
    }
}
