//! `task-dispatcher-launch.ts`: from a claimed card to a running turn.

use std::future::Future;
use std::pin::Pin;
use std::rc::Rc;
use std::sync::{Arc, Mutex, PoisonError};
use std::task::{Context, Poll, Waker};

use regex::Regex;
use serde_json::{json, Map, Value};

use crate::carryover::{self as carry, CarriedWorktree, CarryInput, ResumeFacts};
use crate::core::Delegation;
use crate::delegated::{effective_delegated_settings, run_with_delegated_deadline, DelegatedPolicy};
use crate::engine::Engine;
use crate::free::{resolve_free_selection, FreeSelectionInput};
use crate::ports::{PortError, PortResult, Ports, ResolvedProject};
use crate::ports_helpers::{Attempt, BoxFut, CarryHost, DelegatedHost};
use crate::remote::LaunchSettings;
use crate::support::{self, utf16_prefix, CHIP_BLOCKED, CHIP_FAILED, CHIP_WORKING, DEFAULT_AUTO_EFFORT};
use crate::types::{text, TaskExt};

#[derive(Default)]
pub struct LaunchState {}

/// The future of work that already ran up to its first await, as a JS async
/// call does: `ready` when it finished without waiting.
pub struct Started<T> {
    ready: Option<T>,
    pending: Option<Pin<Box<dyn Future<Output = T>>>>,
}

impl<T: Unpin> Future for Started<T> {
    type Output = T;
    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<T> {
        if let Some(value) = self.ready.take() {
            return Poll::Ready(value);
        }
        match self.pending.as_mut() {
            Some(pending) => pending.as_mut().poll(cx),
            None => Poll::Pending,
        }
    }
}

impl Started<()> {
    /// `void call()`: the rest goes on by itself. Spawned as it is: polled here
    /// again, it would run past its first await before the caller goes on.
    pub(crate) fn run_on(self) {
        if self.pending.is_some() {
            tokio::task::spawn_local(self);
        }
    }
}

/// Runs `future` now up to its first await. The caller awaits or spawns what
/// comes back at once: a second poll registers the real waker.
pub(crate) fn start<T: 'static>(future: impl Future<Output = T> + 'static) -> Started<T> {
    let mut pinned: Pin<Box<dyn Future<Output = T>>> = Box::pin(future);
    match pinned.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(value) => Started { ready: Some(value), pending: None },
        Poll::Pending => Started { ready: None, pending: Some(pinned) },
    }
}

/// `void (async () => ...)()`: starts now, goes on by itself.
pub(crate) fn detach(future: impl Future<Output = ()> + 'static) {
    let started = start(future);
    if started.pending.is_some() {
        tokio::task::spawn_local(started);
    }
}

/// A JSON number as JavaScript writes it: an integer without a decimal point.
pub(crate) fn num(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9e15 {
        json!(n as i64)
    } else {
        json!(n)
    }
}

/// Adds `key` only when there is a value (`undefined` is not written).
pub(crate) fn put(object: &mut Value, key: &str, value: Option<impl Into<Value>>) {
    if let (Some(map), Some(value)) = (object.as_object_mut(), value) {
        map.insert(key.into(), value.into());
    }
}

fn flag(value: &Value, key: &str) -> bool {
    value.get(key).and_then(Value::as_bool) == Some(true)
}

/// `startErrorText(err)`.
pub fn start_error_text(message: &str) -> String {
    let words = message.split(support::is_js_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    if words.encode_utf16().count() > 400 {
        format!("{}…", utf16_prefix(&words, 399))
    } else if words.is_empty() {
        "errore sconosciuto".into() // allow-italian: card chip text
    } else {
        words
    }
}

/// The worktree was given up while it waited behind a stuck creation: nothing of
/// this card ever ran (`NEVER_STARTED` in the worktree manager).
fn is_creation_never_started(message: &str) -> bool {
    message.contains("never started: the line of creations is stuck")
}

/// `resolveBranchBaseRef`'s refusal: the branch a run must start from is not on origin.
pub fn is_base_branch_missing(message: &str) -> bool {
    Regex::new(r"base branch '[^']*' is not on origin").is_ok_and(|re| re.is_match(message))
}

struct Delegated {
    ports: Arc<dyn Ports>,
}

impl DelegatedHost for Delegated {
    fn clock(&self) -> i64 {
        self.ports.now_ms()
    }
    fn is_human_hold(&self, session_key: &str) -> bool {
        self.ports.is_human_hold(session_key)
    }
    fn can_abort_turn(&self) -> bool {
        self.ports.has_abort_turn()
    }
    fn abort_turn(&self, session_key: String, cause: &'static str) -> BoxFut<'static, ()> {
        let ports = self.ports.clone();
        Box::pin(async move {
            if let Some(abort) = ports.abort_turn(&session_key, json!(cause)) {
                let _ = abort.await;
            }
        })
    }
}

/// The carry-over's host. It keeps the thrown error whole: its name and code
/// decide whether a failed setup parks the card.
struct Carry {
    ports: Arc<dyn Ports>,
    thrown: Mutex<Option<PortError>>,
}

impl Carry {
    fn keep(&self, error: PortError) -> String {
        let message = error.message.clone();
        *self.thrown.lock().unwrap_or_else(PoisonError::into_inner) = Some(error);
        message
    }

    fn error(&self, message: String) -> PortError {
        let kept = self.thrown.lock().unwrap_or_else(PoisonError::into_inner).take();
        kept.filter(|e| e.message == message).unwrap_or_else(|| PortError::new(message))
    }
}

impl CarryHost for Carry {
    fn attempts(&self, task_id: &str) -> Result<Vec<Attempt>, String> {
        if !self.ports.has_attempts() {
            return Ok(Vec::new());
        }
        let rows = self.ports.attempt_list(task_id).map_err(|e| e.message)?;
        Ok(rows.into_iter().filter_map(|r| serde_json::from_value(r).ok()).collect())
    }
    fn create_worktree<'a>(&'a self, project_store_id: &'a str, base_branch: Option<&'a str>, published_only: bool) -> BoxFut<'a, Result<String, String>> {
        Box::pin(async move {
            let mut born = Map::new();
            if let Some(base) = base_branch {
                born.insert("baseBranch".into(), base.into());
            }
            if published_only {
                born.insert("publishedOnly".into(), true.into());
            }
            let born = if born.is_empty() { Value::Null } else { Value::Object(born) };
            match self.ports.create_worktree(project_store_id, born) {
                Some(created) => created.await.map_err(|e| self.keep(e)),
                None => Err("createWorktree is not a function".into()),
            }
        })
    }
    fn worktree_branch(&self, worktree_id: &str) -> Result<Option<String>, String> {
        Ok(self.ports.worktree_branch(worktree_id))
    }
    fn has_resume_probe(&self) -> bool {
        self.ports.has_resume_probe()
    }
    fn resume_probe<'a>(&'a self, project_store_id: &'a str, worktree_id: &'a str, branch: &'a str, base_branch: &'a str) -> BoxFut<'a, Result<Option<ResumeFacts>, String>> {
        let probe = self.ports.resume_probe(project_store_id, worktree_id, branch, base_branch);
        Box::pin(async move {
            let facts = probe.await.map_err(|e| e.message)?;
            facts.map(|f| serde_json::from_value(f).map_err(|e| e.to_string())).transpose()
        })
    }
    fn has_revive_worktree(&self) -> bool {
        self.ports.has_revive_worktree()
    }
    fn revive_worktree<'a>(&'a self, project_store_id: &'a str, branch: &'a str, base_branch: &'a str) -> BoxFut<'a, Result<(String, Vec<String>), String>> {
        Box::pin(async move {
            let Some(revive) = self.ports.revive_worktree(project_store_id, branch, base_branch) else { return Err("reviveWorktree is absent".into()) };
            let revived = revive.await.map_err(|e| e.message)?;
            let id = text(&revived, "worktreeId").ok_or("reviveWorktree answered no worktree")?.to_string();
            let conflict = revived.get("mergeConflict").and_then(Value::as_array).map(|files| files.iter().filter_map(Value::as_str).map(str::to_string).collect());
            Ok((id, conflict.unwrap_or_default()))
        })
    }
    fn log(&self, message: &str, error: Option<&str>) {
        self.ports.log(&support::dispatcher_log_line(message), error);
    }
}

/// What the `try` of a launch leaves for its `catch`.
#[derive(Default)]
struct Setup {
    worktree_id: Option<String>,
    attempt_id: Option<String>,
}

impl Engine {
    /// Launches one already claimed card: (worktree?), topic, turn, reconcile.
    /// The setup up to the first wait runs before this returns, as in JS.
    pub fn launch(self: &Rc<Self>, task_id: &str, settings: Value, resolved: ResolvedProject) -> Started<()> {
        start(self.clone().run_launch(task_id.to_string(), settings, resolved))
    }

    fn park_blocked(self: &Rc<Self>, task_id: &str, reason: &str) {
        let args = json!({ "taskId": task_id, "requeue": false, "rollbackAttempt": true, "parkState": CHIP_BLOCKED, "reason": reason });
        if let Err(err) = self.release_and_emit(args, true) {
            self.log_error(&format!("launch: release failed for task {task_id}"), &err);
        }
    }

    async fn run_launch(self: Rc<Self>, task_id: String, mut settings: Value, resolved: ResolvedProject) {
        let task_id = task_id.as_str();
        let before = match self.ports.get(task_id, None) {
            Ok(found) => found.and_then(|f| f.get("task").cloned()).filter(|t| !t.is_null()),
            Err(err) => return self.log_error(&format!("launch failed for task {task_id}"), &err),
        };
        let Some(before) = before else { return self.clear_no_check_reservation(task_id) };
        let delegated = match self.delegated_policy(&before) {
            Delegation::Invalid => return self.park_blocked(task_id, "Delegated start authorization is no longer valid."),
            Delegation::Owner => false,
            Delegation::Policy(policy) => {
                settings = effective_delegated_settings(&settings, &policy);
                true
            }
        };
        // The remote lane comes first: a card that names a node gets no worktree,
        // no topic and no turn here.
        let remote_settings = LaunchSettings {
            effort: text(&settings, "effort").unwrap_or("").to_string(),
            model: settings.get("model").and_then(Value::as_str).map(str::to_string),
            timeout_min: settings.get("timeoutMin").and_then(Value::as_f64).unwrap_or(f64::NAN),
        };
        if let Some(remote) = self.remote_lane().remote_launch(task_id, remote_settings) {
            if let Err(err) = remote.await {
                self.log_error(&format!("launch failed for task {task_id}"), &err);
            }
            return;
        }
        if delegated && !self.ports.has_abort_turn() {
            return self.park_blocked(task_id, "Delegated duration enforcement is unavailable.");
        }
        let mut deadline = None;
        if delegated {
            match self.begin_delegated(&before, "dispatch", None) {
                Ok(at) => deadline = at,
                Err(err) => {
                    self.log_error(&format!("delegated begin failed for task {task_id}"), &err);
                    return self.park_blocked(task_id, "Delegated dispatch authorization could not be persisted.");
                }
            }
        }
        let run_id = self.begin_run(task_id, "");
        let mut setup = Setup::default();
        if let Err(err) = self.launch_body(task_id, run_id, settings, &resolved, delegated, deadline, &mut setup).await {
            if let Err(again) = self.launch_failed(task_id, &err, &setup).await {
                self.log_error(&format!("launch recovery failed for task {task_id}"), &again);
            }
        }
        self.end_run(task_id, run_id);
    }

    #[allow(clippy::too_many_arguments)]
    async fn launch_body(
        self: &Rc<Self>,
        task_id: &str,
        run_id: u64,
        mut settings: Value,
        resolved: &ResolvedProject,
        delegated: bool,
        mut deadline: Option<i64>,
        setup: &mut Setup,
    ) -> PortResult<()> {
        let ports = self.ports.clone();
        let has_attempts = ports.has_attempts();
        let Some(task) = ports.get(task_id, None)?.and_then(|f| f.get("task").cloned()).filter(|t| !t.is_null()) else { return Ok(()) };

        // Never two live attempts on one card.
        let live = has_attempts
            .then(|| ports.attempt_list(task_id).ok())
            .flatten()
            .and_then(|rows| {
                let rows: Vec<Attempt> = rows.into_iter().filter_map(|r| serde_json::from_value(r).ok()).collect();
                let busy = |key: &str| Ok(ports.is_session_busy(key));
                carry::live_attempt_session(&rows, Some(&busy))
            });
        if live.is_some() {
            let reason = "Il tentativo precedente su questa card sta ancora lavorando: non ne parte un secondo."; // allow-italian: card thread text
            self.release_and_emit(json!({ "taskId": task_id, "requeue": true, "rollbackAttempt": true, "reason": reason }), true)?;
            return Ok(());
        }

        // Context reuse: ride the blocker agent's topic and the cwd it carries.
        let mut reuse: Option<String> = None;
        if flag(&task, "reuseBlockerContext") {
            if let Some(blocker) = text(&task, "blockedByTaskId") {
                reuse = ports.get(blocker, None).ok().flatten().and_then(|f| f.get("task").and_then(|t| t.assigned_topic_id().map(str::to_string)));
            }
        }

        // The classifier comes before the worktree: a heavy verdict requeues the
        // card, and nothing must exist to undo yet.
        let comments_of = |id: &str| -> PortResult<Vec<Value>> {
            Ok(ports.get(id, None)?.and_then(|f| f.get("comments").and_then(Value::as_array).cloned()).unwrap_or_default())
        };
        let comments = comments_of(task_id)?;
        let board_model = settings.get("model").and_then(Value::as_str).map(str::to_string);
        let free = resolve_free_selection(
            &*ports,
            &FreeSelectionInput {
                project_id: task.project_id(),
                text: task.get("text").and_then(Value::as_str).unwrap_or(""),
                description: task.get("description").and_then(Value::as_str),
                model: task.model(),
                board_model: board_model.as_deref(),
                board_path: Some(&resolved.path),
                comments: &comments,
            },
        );
        if let Some(note) = free.note.as_deref().filter(|n| !n.is_empty()) {
            self.log(&format!("task {task_id}: {note}"));
        }
        let mut selection = free.selection;
        let requested = ports.task_model_selection(selection.as_deref());
        let mut model = text(&requested, "model").map(str::to_string);
        let mut provider = text(&requested, "provider").map(str::to_string);
        // A pinned model the catalog no longer offers never parks the card.
        let mut pin_note = None;
        if reuse.is_none() {
            if let (Some(p), Some(m)) = (&provider, &model) {
                if ports.pinned_model_missing(p, m) == Some(true) {
                    pin_note = Some(format!("Il modello fissato {m} non è offerto da {p}: la card parte sul modello automatico della board.")); // allow-italian: card thread text
                    selection = None;
                    model = None;
                    provider = None;
                }
            }
        }
        let requested_model = model.clone();
        let reused = reuse.as_deref().and_then(|id| ports.topic_model_selection(id)).filter(|s| !s.is_null());
        // The reuse gate reads the STORED preference: one never written adopts the session's switch.
        let stored = settings.get("topicsRoutingStored").or_else(|| settings.get("topicsRouting")).and_then(Value::as_bool);
        if reuse.is_some()
            && (model.is_some() || ports.has_topic_model_selection())
            && !ports.task_model_matches_session(selection.as_deref(), reused.as_ref(), stored)
        {
            let route = ports.reused_session_route_conflict(selection.as_deref(), reused.as_ref(), stored);
            let session_model = reused.as_ref().and_then(|s| s.get("model")).and_then(Value::as_str);
            let route_reason = route.as_deref().filter(|_| model.is_none() || model.as_deref() == session_model).and_then(support::reused_session_route_reason);
            let reason = route_reason.unwrap_or(if model.is_some() {
                "Il modello scelto per questo task non coincide con la sessione precedente. Disattiva il riuso della sessione o scegli lo stesso modello prima di avviare il task." // allow-italian: park reason
            } else {
                "La sessione precedente non è disponibile come agente di coding. Disattiva il riuso della sessione prima di avviare il task." // allow-italian: park reason
            });
            self.release_and_emit(json!({ "taskId": task_id, "requeue": false, "parkState": CHIP_BLOCKED, "reason": reason }), true)?;
            return Ok(());
        }
        if let (Some(topic), Some(session)) = (&reuse, &reused) {
            let routing = ports.reused_session_routing(selection.as_deref(), session, stored);
            if let Some(map) = settings.as_object_mut() {
                map.insert("topicsRouting".into(), routing.into());
            }
            if session.get("topicsRouting").is_none_or(Value::is_null) {
                ports.set_topic_routing(topic, routing);
            }
        }
        // The effort follows the model's rule: the board's value wins, `auto` asks the classifier.
        let board_effort = text(&settings, "effort").unwrap_or("").to_string();
        let auto = board_effort == "auto";
        let concrete = requested_model.is_some();
        let mut effort = match text(&task, "modelEffort") {
            Some(own) if auto && concrete => own.to_string(),
            _ if auto => DEFAULT_AUTO_EFFORT.to_string(),
            _ => board_effort.clone(),
        };
        if !concrete && reuse.is_none() {
            let mut options = json!({ "effort": board_effort });
            put(&mut options, "topicsRouting", settings.get("topicsRouting").cloned());
            put(&mut options, "avoidProvider", support::empty_review_avoided_provider(&comments_of(task_id)?));
            if let Some(pick) = ports.pick_auto_model(&task, selection.as_deref(), options) {
                let picked = pick.await?;
                if auto {
                    effort = picked.get("effort").and_then(Value::as_str).unwrap_or(DEFAULT_AUTO_EFFORT).to_string();
                }
                if self.absorb_weight(&task, picked.get("weight").and_then(Value::as_str)) {
                    return Ok(());
                }
                provider = picked.get("provider").and_then(Value::as_str).map(str::to_string);
                model = picked.get("model").and_then(Value::as_str).map(str::to_string);
            }
        }

        if self.defer_held_launch(&task, model.as_deref())? {
            return Ok(());
        }

        // A card that names a registry agent runs in that agent's workspace, never in a board worktree.
        let mut agent_cwd = None;
        if let Some(agent) = text(&task, "agentId") {
            agent_cwd = ports.agent_workspace(agent).filter(|p| !p.is_empty());
            if agent_cwd.is_none() {
                let reason = format!("Avvio automatico fermato: l'agente \"{agent}\" non è nel registro."); // allow-italian: text a person reads
                self.release_and_emit(json!({ "taskId": task_id, "requeue": false, "parkState": CHIP_BLOCKED, "reason": reason }), true)?;
                return Ok(());
            }
        }

        let mut carried: Option<CarriedWorktree> = None;
        let work_branch = topics_server_core::work_branch::of(std::path::Path::new(&resolved.path));
        let base_branch = text(&task, "baseBranch").unwrap_or(&work_branch).to_string();
        if reuse.is_none() && agent_cwd.is_none() && flag(&settings, "useWorktree") {
            let store_id = resolved.project_store_id.as_deref().filter(|s| !s.is_empty());
            let Some(store_id) = store_id.filter(|_| ports.has_worktrees()) else {
                let reason = "Avvio automatico fermato: worktree richiesto ma il progetto non è un repo git registrato. Disattiva 'worktree isolato' nelle impostazioni del board per eseguire in-place."; // allow-italian: park reason
                self.release_and_emit(json!({ "taskId": task_id, "requeue": false, "parkState": CHIP_BLOCKED, "reason": reason }), true)?;
                return Ok(());
            };
            // The new attempt resumes from the previous branch, not from main.
            let host = Carry { ports: ports.clone(), thrown: Mutex::new(None) };
            let input = CarryInput {
                task_id,
                project_store_id: store_id,
                base_branch: text(&task, "baseBranch"),
                work_branch: &work_branch,
                published_only: support::is_mirror_card(Some(&task)),
                landing_state: task.get("landingState").and_then(Value::as_str),
                land_intent: text(&task, "landIntent"),
            };
            let resolved_worktree = carry::resolve_carried_worktree(&host, input).await;
            let found = resolved_worktree.map_err(|message| host.error(message))?;
            setup.worktree_id = Some(found.worktree_id.clone());
            if self.defer_held_launch(&task, model.as_deref())? {
                if let Some(id) = carry::release_deferred_worktree(&found) {
                    self.cleanup_worktree(id, true).await;
                }
                return Ok(());
            }
            carried = Some(found);
        }

        // Said only once no deferral is left, naming the model that really started.
        if let Some(note) = &pin_note {
            let started = match (&provider, &model) {
                (Some(p), Some(m)) => ports.task_model_value(p, m),
                (_, m) => m.clone().unwrap_or_else(|| "automatico".into()), // allow-italian: card thread text
            };
            let content = format!("{note} Modello partito: {started}."); // allow-italian: card thread text
            let _ = ports.add_comment(json!({ "taskId": task_id, "author": "system", "content": content }));
        }

        if let Some(note) = carried.as_ref().and_then(|c| c.card_note.as_deref()) {
            let _ = ports.add_comment(json!({ "taskId": task_id, "author": "system", "content": note }));
        }

        let branch = carried.as_ref().and_then(|c| c.carried_branch.clone()).filter(|b| !b.is_empty());
        let conflict = carried.as_ref().and_then(|c| c.merge_conflict.clone()).unwrap_or_default();
        let local_base = carried.as_ref().is_some_and(|c| c.local_base == Some(true));
        let conflict_note = branch.as_deref().filter(|_| !conflict.is_empty()).map(|b| carry::merge_conflict_note(b, &base_branch, local_base, &conflict));
        // Answered while the card had no agent: the new one starts with the answer.
        let (mut kickoff, _) = self.with_owed_answers(task.id(), &self.build_kickoff(&task), Default::default());
        if let Some(branch) = &branch {
            let uncommitted = carried.as_ref().and_then(|c| c.uncommitted.clone()).unwrap_or_default();
            kickoff = carry::carry_over_kickoff_note(branch, &uncommitted) + &kickoff;
        }
        if let Some(note) = &conflict_note {
            kickoff = format!("{note}\n\n{kickoff}");
        } else if let Some(reason) = carried.as_ref().and_then(|c| c.fresh_reason.as_deref()).filter(|r| !r.is_empty()) {
            kickoff = carry::fresh_start_kickoff_note(reason) + &kickoff;
        }
        if reuse.is_some() {
            kickoff = format!("New task in the SAME session as the previous one: the context you built is shared on purpose, reuse it where it helps.\n\n{kickoff}");
        }

        // A project-less card resolves to the catch-all folder and gets a private cwd in it.
        let catch_all = agent_cwd.is_none() && ports.catch_all_project_path().is_some_and(|p| !p.is_empty() && p == resolved.path);
        let cwd = match agent_cwd.clone() {
            Some(cwd) => cwd,
            None => match catch_all.then(|| ports.catch_all_task_dir(task_id)).flatten() {
                Some(dir) => dir?,
                None => resolved.path.clone(),
            },
        };

        let title = task.get("text").and_then(Value::as_str).unwrap_or("");
        let (topic_id, session_key) = match &reuse {
            Some(topic) => (topic.clone(), format!("topic:{}", utf16_prefix(topic, 8))),
            None => {
                let language = self.lang_for(task.project_id());
                let mut opts = json!({
                    "name": utf16_prefix(title, 60),
                    "projectPath": cwd,
                    "systemPrompt": support::role_prompt(&*ports, Some(&language)),
                    "standalone": catch_all,
                });
                // `undefined` (a delegated policy without an effort) is not written.
                put(&mut opts, "effort", Some(effort.clone()).filter(|e| !e.is_empty()));
                put(&mut opts, "worktreeId", setup.worktree_id.clone());
                put(&mut opts, "model", model.clone());
                put(&mut opts, "provider", provider.clone());
                put(&mut opts, "topicsRouting", settings.get("topicsRouting").cloned());
                put(&mut opts, "mcpPolicy", (text(&settings, "mcp") != Some("inherit")).then_some("bridge-only"));
                let topic = ports.create_topic(opts)?;
                (topic.topic_id, topic.session_key)
            }
        };
        self.bind_run_session(task_id, run_id, &session_key);
        self.release_heat_card(task_id, &session_key);
        if delegated {
            deadline = self.begin_delegated(&task, "dispatch", Some(&session_key))?;
        }

        // The attempt is born here: topic, branch and model are known now.
        if has_attempts {
            if let Err(err) = self.open_attempt(task_id, &topic_id, model.as_deref(), setup) {
                self.log_error(&format!("storico: tentativo non registrato per {task_id}"), &err); // allow-italian: dispatcher log
            }
        }
        if let Some(reservation) = self.no_check_exemption(task_id) {
            let attempt = match (&setup.attempt_id, has_attempts) {
                (Some(id), _) => Some(id.clone()),
                (None, true) => ports.attempt_list(task_id)?.iter().find(|a| text(a, "state") == Some("running")).and_then(|a| text(a, "id").map(str::to_string)),
                (None, false) => None,
            };
            if has_attempts {
                if let Err(err) = ports.attempt_set_no_local_checks_reservation(task_id, reservation) {
                    self.log_error(&format!("prenotazione senza check non persistita per {task_id}"), &err); // allow-italian: dispatcher log
                }
            }
            if let Some(attempt) = attempt {
                self.note_no_check_exemption_start(task_id, &attempt, reservation);
            }
        }

        // Point the claim at the real topic; a new one restarts the attempt budget.
        ports.bind_topic(json!({ "taskId": task_id, "topicId": topic_id, "freshSession": reuse.is_none(), "ownChat": reuse.is_none() }))?;
        if let (Some(chosen), None) = (&model, &reuse) {
            let saved = match (&selection, &provider) {
                (Some(value), _) if concrete && !value.is_empty() => value.clone(),
                (_, Some(p)) => ports.task_model_value(p, chosen),
                _ => chosen.clone(),
            };
            let mut args = json!({ "taskId": task_id, "model": saved });
            put(&mut args, "effort", auto.then(|| effort.clone()));
            ports.set_model(args)?;
        }

        if let Some(note) = &conflict_note {
            let _ = ports.add_comment(json!({ "taskId": task_id, "author": "system", "content": note }));
        }
        if let Some(worktree) = setup.worktree_id.as_deref().filter(|_| reuse.is_none() && branch.is_none()) {
            self.note_new_worktree(task_id, worktree);
        }

        let working = ports.set_dispatch_state(json!({ "taskId": task_id, "state": CHIP_WORKING }))?;
        self.emit(&working);

        // `NaN` (a delegated policy without a duration) goes out as `null`, not as one minute.
        let minutes = |key: &str| settings.get(key).and_then(Value::as_f64).map_or(Value::Null, |m| num(m.max(1.0) * 60_000.0));
        let turn_opts = json!({ "timeoutMs": minutes("timeoutMin"), "idleMs": minutes("idleMin"), "contextMode": "full" });
        let t0 = self.clock();
        let usage0 = self.anchor_usage(task_id, &session_key, model.as_deref());
        self.start_live_turn(&task, &session_key, t0, usage0.clone(), model.as_deref(), false);
        // The kickoff is the one turn that needs the full context envelope.
        let turn = {
            let (ports, key) = (ports.clone(), session_key.clone());
            async move { ports.run_turn(&key, &kickoff, turn_opts).await }
        };
        let outcome: Result<Option<Value>, String> = {
            let policy = match self.delegated_policy(&task) {
                Delegation::Owner => DelegatedPolicy::NotDelegated,
                Delegation::Invalid => DelegatedPolicy::Invalid,
                Delegation::Policy(_) => DelegatedPolicy::Granted,
            };
            let host = Delegated { ports: ports.clone() };
            run_with_delegated_deadline(&host, policy, deadline, &session_key, async { turn.await.map_err(|e| e.message) }).await
        };
        let turn_end = match outcome {
            Ok(end) => end.filter(|e| !e.is_null()),
            Err(message) => {
                self.log_error(&format!("turn failed for task {task_id}"), &PortError::new(message.clone()));
                Some(ports.classify_turn_error(&message))
            }
        };
        // The tokens are booked before the ownership guard: they were spent anyway.
        self.book_usage_floor(task_id, &session_key, model.as_deref());
        // A buried run books no time and touches no worktree.
        if !self.owns_run(task_id, run_id) {
            return Ok(());
        }
        self.end_live_turn(task_id);
        // The stats come before on_turn_end, whose nudge is dropped while this run holds the slot.
        let mut stats = None;
        if let (Some(_), Some(worktree)) = (&setup.attempt_id, &setup.worktree_id) {
            if let Some(read) = has_attempts.then(|| ports.attempt_stats(worktree)).flatten() {
                stats = support::with_deadline(read, support::ATTEMPT_STATS_DEADLINE_MS).await.and_then(Result::ok).flatten();
            }
        }
        if !self.owns_run(task_id, run_id) {
            return Ok(());
        }
        let ran_ms = self.clock() - t0;
        self.on_turn_end(task_id, Some(ran_ms), turn_end.clone(), false);
        let ended = turn_end.as_ref().and_then(|e| e.get("end")).and_then(Value::as_str);
        if delegated {
            let after = ports.get(task_id, None)?.and_then(|f| f.get("task").map(|t| t.status().to_string()));
            match after.as_deref() {
                Some(status @ ("review" | "done")) => self.record_delegated(task_id, "completed", None, Some(status)),
                Some("backlog") => {
                    let cause = turn_end.as_ref().and_then(|e| e.get("cause")).and_then(Value::as_str);
                    self.record_delegated(task_id, "failed", None, Some(cause.or(ended).unwrap_or("stopped")));
                }
                _ => {}
            }
        }
        // How THIS turn ended, not how the disk is now.
        if let (Some(attempt), true) = (&setup.attempt_id, has_attempts) {
            let usage = self.session_usage(&session_key);
            let tokens = billable(usage.as_ref()).zip(billable(usage0.as_ref())).map_or(0.0, |(now, then)| (now - then).max(0.0));
            let delivered = turn_end.is_none() || ended == Some("end_turn");
            let error = turn_end
                .as_ref()
                .filter(|_| !delivered)
                .and_then(|e| text(e, "detail").or(ended))
                .map(str::to_string);
            let mut patch = json!({
                "state": if delivered { "delivered" } else { "failed" },
                "summary": self.last_agent_words(&session_key),
                "error": error,
                "agentMs": self.clock() - t0,
                "agentTokens": num(tokens),
            });
            add_stats(&mut patch, stats.as_ref());
            if let Err(err) = ports.attempt_finish(attempt, patch) {
                self.log_error(&format!("storico: esito del tentativo non salvato per {task_id}"), &err); // allow-italian: dispatcher log
            }
        }
        // Keep the worktree when the card advanced, delete it when the attempt was discarded.
        let after = ports.get(task_id, None)?.and_then(|f| f.get("task").map(|t| t.status().to_string()));
        if let (Some(worktree), Some("todo" | "backlog")) = (&setup.worktree_id, after.as_deref()) {
            self.cleanup_worktree(worktree, true).await;
        }
        Ok(())
    }

    /// One live attempt per card: a row left `running` is closed first.
    fn open_attempt(self: &Rc<Self>, task_id: &str, topic_id: &str, model: Option<&str>, setup: &mut Setup) -> PortResult<()> {
        let mut known = 0;
        if let Ok(previous) = self.ports.attempt_list(task_id) {
            known = previous.len();
            for stale in previous.iter().filter(|a| text(a, "state") == Some("running")) {
                let patch = json!({ "state": "failed", "error": "sostituito da un nuovo lancio sulla stessa card" }); // allow-italian: attempt error
                if self.ports.attempt_finish(text(stale, "id").unwrap_or(""), patch).is_err() {
                    break;
                }
            }
        }
        let row = self.ports.attempt_create(json!({ "taskId": task_id, "idx": known + 1, "model": model }))?;
        let id = text(&row, "id").unwrap_or("").to_string();
        setup.attempt_id = Some(id.clone());
        let branch = setup.worktree_id.as_deref().and_then(|w| self.ports.worktree_branch(w));
        self.ports.attempt_bind(&id, json!({ "topicId": topic_id, "worktreeId": setup.worktree_id, "branch": branch }))
    }

    /// The thread says which branch the new worktree is on, and the previous one.
    fn note_new_worktree(self: &Rc<Self>, task_id: &str, worktree: &str) {
        let name = |id: &str| self.ports.worktree_branch(id).unwrap_or_else(|| id.to_string());
        let mut note = format!("Nuovo worktree: `{}`", name(worktree)); // allow-italian: card thread text
        if let Some(setup) = self.ports.worktree_setup_result(worktree).filter(|s| !s.is_null()) {
            let status = text(&setup, "status").unwrap_or("");
            if status != "not-configured" {
                let label = match status {
                    "succeeded" => "riuscito",  // allow-italian: card thread text
                    "timed-out" => "scaduto",   // allow-italian: card thread text
                    _ => "fallito",             // allow-italian: card thread text
                };
                let exit = match setup.get("exitCode") {
                    Some(Value::Null) | None => String::new(),
                    Some(code) => format!(" (exit {code})"),
                };
                note.push_str(&format!("\nSetup {label}{exit}."));
                let output: Vec<&str> = setup.get("output").and_then(Value::as_array).map(|o| o.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
                if !output.is_empty() {
                    note.push_str(&format!("\n`{}`", output.join("\n").replace('`', "'")));
                }
            }
        }
        if self.ports.has_attempts() {
            if let Ok(rows) = self.ports.attempt_list(task_id) {
                // The last row is the attempt just opened; the one before is the previous.
                if let Some(previous) = rows.len().checked_sub(2).and_then(|i| rows.get(i)).and_then(|a| text(a, "worktreeId")) {
                    note.push_str(&format!(" (precedente: `{}`)", name(previous))); // allow-italian: card thread text
                }
            }
        }
        let _ = self.ports.add_comment(json!({ "taskId": task_id, "author": "system", "content": note }));
    }

    /// The `catch` of a launch: setup threw.
    async fn launch_failed(self: &Rc<Self>, task_id: &str, err: &PortError, setup: &Setup) -> PortResult<()> {
        self.log_error(&format!("launch failed for task {task_id}"), err);
        let worktree = setup.worktree_id.as_deref();
        if let Some(pending) = self.pending_provider_reason(err).filter(|p| !p.is_empty() && setup.attempt_id.is_none()) {
            self.defer_pending_provider(task_id, &pending)?;
            if let Some(worktree) = worktree {
                self.cleanup_worktree(worktree, true).await;
            }
            return Ok(());
        }
        if let Some(permanent) = self.permanent_setup_block(err).filter(|p| !p.is_empty() && setup.attempt_id.is_none()) {
            self.release_and_emit(json!({ "taskId": task_id, "requeue": false, "rollbackAttempt": true, "parkState": CHIP_BLOCKED, "reason": permanent }), true)?;
            if let Some(worktree) = worktree {
                self.cleanup_worktree(worktree, true).await;
            }
            return Ok(());
        }
        if setup.attempt_id.is_none() && is_creation_never_started(&err.message) {
            let reason = format!("La cartella di lavoro è rimasta in fila dietro una creazione bloccata: rimesso in coda, il tentativo non conta. Motivo: {}", start_error_text(&err.message)); // allow-italian: requeue reason
            self.release_and_emit(json!({ "taskId": task_id, "requeue": true, "rollbackAttempt": true, "reason": reason }), true)?;
            return Ok(());
        }
        if let Some(attempt) = setup.attempt_id.as_deref().filter(|_| self.ports.has_attempts()) {
            let _ = self.ports.attempt_finish(attempt, json!({ "state": "failed", "error": err.message }));
        }
        // Park when the attempts are spent, else requeue.
        if let Ok(found) = self.ports.get(task_id, None) {
            let task = found.and_then(|f| f.get("task").cloned()).filter(|t| !t.is_null());
            let cap = task.as_ref().map_or(support::DEFAULT_RETRY_CAP, |t| self.attempt_cap(t));
            let attempts = task.as_ref().and_then(|t| t.get("dispatchAttempts")).and_then(Value::as_f64).unwrap_or(f64::from(cap));
            let base_missing = is_base_branch_missing(&err.message);
            let exhausted = !base_missing && attempts >= f64::from(cap);
            let why = start_error_text(&err.message);
            if base_missing {
                let content = format!("Il ramo base non è su origin: la card resta in Todo e riparte quando il ramo è pubblicato. Motivo: {why}"); // allow-italian: card thread text
                let _ = self.ports.add_comment(json!({ "taskId": task_id, "author": "system", "content": content }));
            }
            let reason = if exhausted {
                format!("Avvio agent fallito ripetutamente. Parcheggiato in backlog. Motivo: {why}") // allow-italian: park reason
            } else {
                format!("Avvio agent fallito, rimesso in coda. Motivo: {why}") // allow-italian: requeue reason
            };
            let _ = self.release_and_emit(json!({ "taskId": task_id, "requeue": !exhausted, "parkState": CHIP_FAILED, "reason": reason }), true);
        }
        if let Some(worktree) = worktree {
            self.cleanup_worktree(worktree, true).await;
        }
        Ok(())
    }
}

pub(crate) fn billable(usage: Option<&Value>) -> Option<f64> {
    usage.and_then(|u| u.get("billableTokens")).and_then(Value::as_f64)
}

/// `commit`, `filesChanged`, `insertions`, `deletions` of an attempt, `null` when unread.
pub(crate) fn add_stats(patch: &mut Value, stats: Option<&Value>) {
    for key in ["commit", "filesChanged", "insertions", "deletions"] {
        put(patch, key, Some(stats.and_then(|s| s.get(key)).cloned().unwrap_or(Value::Null)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_start_error_is_one_line_cut_to_the_chip() {
        assert_eq!(start_error_text("  a\n\n b  "), "a b");
        assert_eq!(start_error_text(" \n "), "errore sconosciuto");
        let long = start_error_text(&"x".repeat(500));
        assert_eq!(long.encode_utf16().count(), 400);
        assert!(long.ends_with('…'));
        assert!(is_base_branch_missing("base branch 'dev' is not on origin"));
    }

    #[test]
    fn work_starts_before_the_future_is_polled() {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("runtime");
        tokio::task::LocalSet::new().block_on(&runtime, async {
            let seen = Rc::new(std::cell::Cell::new(0));
            let inner = seen.clone();
            let started = start(async move {
                inner.set(1);
                tokio::task::yield_now().await;
                inner.set(2);
            });
            assert_eq!(seen.get(), 1);
            started.await;
            assert_eq!(seen.get(), 2);
        });
    }
}

/// Crosses the queue and admission parts.
#[cfg(test)]
mod engine_tests {
    use serde_json::json;

    use crate::fake::{with_engine, Fake};
    use crate::ports::{ResolvedProject, TaskStore};

    fn settings() -> serde_json::Value {
        json!({ "useWorktree": true, "timeoutMin": 20, "idleMin": 10, "effort": "medium", "mcp": "full" })
    }

    fn project() -> ResolvedProject {
        ResolvedProject { path: "/repo".into(), project_store_id: Some("store".into()) }
    }

    #[test]
    fn a_claimed_card_gets_one_turn_and_one_attempt_and_the_slot_at_once() {
        with_engine(Fake::new(), |engine, fake| async move {
            fake.add_card("c1", "p", json!({}));
            fake.claim(json!({ "taskId": "c1", "cap": 3, "maxAttempts": 2 })).expect("claim");
            let launched = engine.launch("c1", settings(), project());
            // The slot is taken before the future is awaited.
            assert!(engine.core.in_flight.borrow().contains_key("c1"));
            let running = tokio::task::spawn_local(launched);
            for _ in 0..20 {
                tokio::task::yield_now().await;
            }
            assert_eq!(fake.state().turns.len(), 1);
            assert_eq!(fake.attempts().len(), 1);
            assert_eq!(fake.card("c1")["dispatchState"], "working");
            running.abort();
        });
    }

    #[test]
    fn a_second_live_attempt_never_starts() {
        with_engine(Fake::new(), |engine, fake| async move {
            fake.add_card("c1", "p", json!({ "status": "in_progress", "dispatchAttempts": 1 }));
            crate::ports_fanout::FanoutPorts::attempt_create(&*fake, json!({ "taskId": "c1", "topicId": "abcdefgh-1" })).expect("row");
            // No session is busy in the fake, so the stale row is closed and replaced.
            let running = tokio::task::spawn_local(engine.launch("c1", settings(), project()));
            for _ in 0..20 {
                tokio::task::yield_now().await;
            }
            assert_eq!(fake.attempts()[0]["state"], "failed");
            assert_eq!(fake.attempts()[1]["idx"], 2);
            running.abort();
        });
    }

    /// @covers WORKTREE-24
    #[test]
    fn a_creation_that_never_started_charges_no_attempt_and_parks_no_card() {
        let fake = Fake::new();
        fake.add_card("c1", "p", json!({}));
        let stuck = json!({ "message": "Worktree w never started: the line of creations is stuck" });
        fake.state().script = json!({ "createWorktree": [stuck.clone(), stuck.clone(), stuck] });
        with_engine(fake, |engine, fake| async move {
            for _ in 0..3 {
                fake.claim(json!({ "taskId": "c1", "cap": 3, "maxAttempts": 2 })).expect("claim");
                engine.launch("c1", settings(), project()).await;
                let card = fake.card("c1");
                assert_eq!((&card["status"], &card["dispatchAttempts"]), (&json!("todo"), &json!(0)), "{card}");
            }
        });
    }
}
