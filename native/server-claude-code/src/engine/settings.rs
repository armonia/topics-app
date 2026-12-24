//! Lifecycle, what the chat and the board ask about a session, and the
//! provider's row in the settings.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Map, Value};

use super::adapters::SessionMcpFiles;
use super::{aborted, now, ClaudeCodeProvider, Inner, State, TurnState};
use crate::api::{BackgroundState, Error, Task};
use crate::provider::claude_api::{ChatMessage, CompletionOptions, CompletionResult};
use crate::provider::cli_compat::check_claude_cli_compat;
use crate::provider::cli_launch::{resolve_cli_path, run_oneshot_completion, Resolved};
use crate::provider::models::{claude_model_generations, newest_of_family};
use crate::provider::subscription::ClaudeSubscription;
use crate::session::signal::has_claude_session_signal;
use crate::turn::background_work::{
    attention_background_of, describe_background_work, has_armed_cron, has_live_tasks, has_task_work, is_wake_queued,
    AttentionBackground, ClosedWork,
};
use crate::turn::persistent_process::KillCause;

impl Inner {
    pub(super) fn start(self: &Arc<Self>) {
        self.lock().started = true;
        // One look at the binary's version, never blocking the start.
        let inner = self.clone();
        self.runtime.spawn(async move {
            let probe = inner.deps.host.probe_binary(&resolve_cli_path()).await;
            let compat = check_claude_cli_compat(probe.version.as_deref());
            if let Some(reason) = &compat.reason {
                eprintln!("[claude-code] compatibilità CLI: {reason}");
            }
            inner.lock().cli_compat = Some(compat);
        });
        if self.use_bridge {
            // A dropped socket takes every attachment with it.
            let me = self.weak();
            let runtime = self.runtime.clone();
            let unsubscribe = self.deps.broker.on_reconnect(Box::new(move || {
                if let Some(inner) = me.upgrade() {
                    runtime.spawn(inner.resync_all());
                }
            }));
            let me = self.weak();
            let every = Duration::from_millis(self.timing.lag_probe_every_ms);
            let probe = self.runtime.spawn(async move {
                loop {
                    tokio::time::sleep(every).await;
                    let Some(inner) = me.upgrade() else { return };
                    // Not awaited: a slow round must not delay the clock.
                    let runtime = inner.runtime.clone();
                    runtime.spawn(async move { inner.probe_stream_lag().await });
                }
            });
            let mut st = self.lock();
            st.unsubscribe = Some(unsubscribe);
            st.lag_probe = Some(probe.abort_handle());
        }
        println!("[claude-code] Provider started");
    }

    pub(super) fn stop(self: &Arc<Self>) -> Task<'_, ()> {
        let mut st = self.lock();
        let st = &mut *st;
        st.started = false;
        let mut exits = Vec::new();
        if let Some(unsubscribe) = st.unsubscribe.take() {
            unsubscribe();
        }
        if let Some(probe) = st.lag_probe.take() {
            probe.abort();
        }
        // A send waiting for a stopped child must not spawn on a stopped provider.
        for waiting in st.waiting.values() {
            if waiting.is_cancelled() {
                continue;
            }
            waiting.cancelled.store(true, std::sync::atomic::Ordering::SeqCst);
            waiting.wake.notify_one();
            aborted(&waiting.handler, self.cancelled("server-shutdown"));
        }
        let queued: Vec<String> = st.queued.keys().cloned().collect();
        for key in queued {
            self.drop_queued_sends(st, &key, &self.cancelled("server-shutdown"));
        }
        let pooled: Vec<(String, u64)> = st.pool.iter().map(|(k, id)| (k.clone(), *id)).collect();
        for (key, id) in pooled {
            let exit = self.with_locked(st, id, |st, rec| {
                if self.use_bridge && rec.pp.alive {
                    // The child survives in the daemon: drop only our attachment.
                    println!("[claude-code] Shutdown: detaching broker session for {key} (child stays alive)");
                    self.cleanup_timers(rec);
                    self.deps.broker.detach(&key);
                    return None;
                }
                println!("[claude-code] Shutdown: killing process for {key}");
                // Without a broker the child dies here: the chat must hear it.
                if rec.pp.alive {
                    if let Some(sink) = rec.pp.stream_handler.clone() {
                        self.release_handler(&mut rec.pp);
                        aborted(&sink, self.cancelled("server-shutdown"));
                        // The send settles as aborted, or the kill would end it twice.
                        if let Some(pending) = rec.pp.pending_send.take() {
                            let _ = pending.send(Err(Error("ABORTED".into())));
                        }
                    }
                }
                self.kill_process(st, rec, KillCause::Shutdown);
                rec.pp.proc.clone()
            });
            exits.extend(exit.flatten());
        }
        // Parked scans are not in the pool: nobody else would detach them.
        let parked: Vec<String> = st.parked.keys().cloned().collect();
        for key in parked {
            self.evict_parked_scan(st, &key);
        }
        let ids: Vec<u64> = st.pool.values().copied().collect();
        st.pool.clear();
        for id in ids {
            st.collect(id);
        }
        st.queues.clear();
        println!("[claude-code] Provider stopped");
        Box::pin(async move {
            let cap = Duration::from_millis(ClaudeCodeProvider::EXIT_WAIT_MS);
            for io in exits {
                let mut exit = io.exit_status();
                let _ = tokio::time::timeout(cap, exit.wait_for(Option::is_some)).await;
            }
        })
    }

    pub(super) fn observe_fast_mode(&self, st: &mut State, event: &Value) {
        let Some(seen) = self.deps.host.read_fast_mode(event) else { return };
        if self.deps.host.same_fast_mode(&seen, st.fast_mode.as_ref()) {
            return;
        }
        st.fast_mode = Some(seen);
        if let Some(info) = self.fast_mode_info(st) {
            self.deps.host.patch_fast_mode(info);
        }
    }

    /// The state with its price.
    fn fast_mode_info(&self, st: &State) -> Option<Value> {
        let status = st.fast_mode.as_ref()?;
        let mut info = status.as_object().cloned().unwrap_or_default();
        info.insert("costMultiplier".into(), self.deps.host.fast_mode_multiplier(&self.default_model()));
        Some(info.into())
    }

    /// The model a spawn would take now.
    pub(super) fn default_model(&self) -> String {
        self.chat_model().unwrap_or_else(|| self.catalog.default_chat_model())
    }

    pub(super) fn is_turn_process_alive(&self, key: &str) -> bool {
        // Alive and mid-turn, or about to know.
        self.lock().pooled(key).is_some_and(|r| {
            r.pp.exit_tail.is_some() || r.pp.readopting || (r.pp.alive && (r.pp.stream_handler.is_some() || r.pp.replay_mute))
        })
    }

    pub(super) fn background_state(&self, st: &State, key: &str) -> BackgroundState {
        let Some(pp) = st.pooled(key).map(|r| &r.pp).filter(|pp| pp.alive && pp.stopped_exit.is_none()) else {
            return BackgroundState::None;
        };
        let (work, at) = (pp.background.as_ref(), now());
        if has_live_tasks(work, at) || has_armed_cron(work, at) {
            BackgroundState::Running
        } else if is_wake_queued(work, at) {
            BackgroundState::WakeQueued
        } else {
            BackgroundState::None
        }
    }

    pub(super) fn background_work_detail(&self, key: &str) -> Option<Value> {
        let st = self.lock();
        if self.background_state(&st, key) == BackgroundState::None {
            return None;
        }
        let work = st.pooled(key).and_then(|r| r.pp.background.as_ref());
        serde_json::to_value(describe_background_work(work, now())).ok()
    }
}

impl ClaudeCodeProvider {
    /// A round of the lag probe.
    pub async fn probe_stream_lag(&self) {
        self.inner.probe_stream_lag().await;
    }

    pub async fn resync_stream(&self, session_key: &str, attempts: Option<u32>) -> bool {
        self.inner.resync_stream(session_key, attempts).await
    }

    pub async fn broker_turn_state(&self, session_key: &str, park: bool) -> TurnState {
        self.inner.broker_turn_state(session_key, park).await
    }

    /// What the last probe found past its two hours. Read once.
    pub fn take_silent_background(&self, session_key: &str) -> Vec<ClosedWork> {
        self.inner.lock().silent_at_probe.remove(session_key).unwrap_or_default()
    }

    /// The part of the background work that can speak inside a turn.
    pub fn has_task_work(&self, session_key: &str) -> bool {
        let st = self.inner.lock();
        self.inner.background_state(&st, session_key) != BackgroundState::None
            && has_task_work(st.pooled(session_key).and_then(|r| r.pp.background.as_ref()), now())
    }

    pub fn background_session_keys(&self) -> Vec<String> {
        let st = self.inner.lock();
        st.pool.keys().filter(|k| self.inner.background_state(&st, k) != BackgroundState::None).cloned().collect()
    }

    /// What the chat waits on, for the attention state.
    pub fn attention_background(&self, session_key: &str) -> AttentionBackground {
        let st = self.inner.lock();
        match st.pooled(session_key).map(|r| &r.pp).filter(|pp| pp.alive && pp.stopped_exit.is_none()) {
            Some(pp) => attention_background_of(pp.background.as_ref(), now()),
            None => AttentionBackground { tasks: Map::new(), count: 0, kinds: Vec::new() },
        }
    }

    pub fn owns_session(&self, session_key: &str) -> bool {
        self.inner.lock().pool.contains_key(session_key)
    }

    /// A send in flight or queued.
    pub fn has_pending_send(&self, session_key: &str) -> bool {
        let st = self.inner.lock();
        st.queues.get(session_key).is_some_and(|tail| tail.iter().any(|r| !*r.borrow() && r.has_changed().is_ok()))
    }

    /// Where a fork of this chat starts: `(ref, at, text)`.
    pub fn fork_point(&self, session_key: &str, at_text: Option<&str>) -> Option<(String, String, String)> {
        let inner = &self.inner;
        let session_id = inner.peek_session_id(session_key).filter(|s| !s.is_empty())?;
        let workspace = inner.workspace_for(session_key);
        // A transcript the CLI swept is put back first.
        inner.deps.host.restore_swept_transcript(&workspace, &session_id, &format!("fork {session_key}"));
        let file = inner.deps.transcripts.find_claude_transcript(&workspace, &session_id)?;
        let jsonl = std::fs::read(file).ok()?;
        let (uuid, text) = inner.deps.host.main_assistant(&String::from_utf8_lossy(&jsonl), at_text.filter(|t| !t.is_empty()))?;
        Some((session_id, uuid, text))
    }

    fn completion_model(&self, options: &CompletionOptions) -> String {
        let inner = &self.inner;
        options.model.clone().or_else(|| inner.chat_model()).unwrap_or_else(|| {
            let cached = inner.catalog.cached().unwrap_or_default();
            newest_of_family("sonnet", &cached, false).unwrap_or_else(|| inner.deps.host.newest_sonnet_id())
        })
    }

    /// A one-shot `--print` completion.
    pub async fn complete(&self, messages: &[ChatMessage], options: &CompletionOptions) -> Result<CompletionResult, Error> {
        let inner = &self.inner;
        let set = inner.config.extra.get("permissionMode").and_then(Value::as_str);
        let workspace = inner.config.workspace.clone().filter(|w| !w.is_empty());
        let home = std::env::var("HOME").ok().filter(|h| !h.is_empty());
        let resolved = Resolved {
            model: self.completion_model(options),
            permission_mode: set.unwrap_or("bypassPermissions").to_owned(),
            workspace: workspace.or(home).unwrap_or_else(|| "/tmp".into()),
        };
        run_oneshot_completion(messages, options, &resolved, inner.deps.agent_env.as_ref(), &SessionMcpFiles).await
    }

    /// `diagnose()`: the `ProviderDiagnostic`, keys as in Bun.
    pub async fn diagnose(&self) -> Value {
        let inner = &self.inner;
        let probe = inner.deps.host.probe_binary(&resolve_cli_path()).await;
        let requirement = |key: &str, label: &str, present: bool, hint: &str| {
            let mut r = json!({ "key": key, "label": label, "present": present });
            if !present {
                r["hint"] = hint.into();
            }
            r
        };
        let env: BTreeMap<String, String> = std::env::vars().collect();
        let has_session = has_claude_session_signal(&env, |p| std::path::Path::new(p).exists(), || std::env::var("HOME").unwrap_or_default());
        let mut requirements = vec![
            requirement(
                "claude-cli",
                "Claude Code CLI installed",
                probe.available,
                "Install from https://docs.claude.com/claude-code or run: npm i -g @anthropic-ai/claude-code",
            ),
            requirement("claude-session", "Active Claude Code session", has_session, "Run in terminal: claude login"),
        ];
        let compat = check_claude_cli_compat(probe.version.as_deref());
        let reason = compat.reason.clone();
        inner.lock().cli_compat = Some(compat);
        // A diagnosis, not a gate: counted before its own row.
        let all_ok = probe.available && has_session;
        if let Some(reason) = reason.as_deref().filter(|r| !r.is_empty()) {
            requirements.push(requirement("claude-cli-flags", "Flag della CLI compatibili", false, reason));
        }
        let mut out = json!({ "name": Self::NAME, "status": if all_ok { "ready" } else { "unavailable" } });
        if let Some(path) = probe.path {
            out["binaryPath"] = path.into();
        }
        if let Some(version) = probe.version {
            out["version"] = version.into();
        }
        out["requirements"] = requirements.into();
        if let Some(reason) = reason {
            out["lastError"] = reason.into();
        }
        out
    }

    pub fn model_info(&self, models: &[String]) -> Map<String, Value> {
        claude_model_generations(models)
    }

    /// The models the installed CLI accepts, the configured one first.
    pub async fn list_models(&self) -> Vec<String> {
        let inner = &self.inner;
        let live = inner.deps.host.live_model_ids().await;
        let path_env = std::env::var("PATH").unwrap_or_default();
        let all = inner.catalog.discover(&resolve_cli_path(), &path_env, &live).await;
        match inner.config.model.clone().filter(|m| !m.is_empty()) {
            Some(preferred) => {
                let rest: Vec<String> = all.into_iter().filter(|m| *m != preferred).collect();
                [vec![preferred], rest].concat()
            }
            None => all,
        }
    }

    pub fn context_windows(&self) -> BTreeMap<String, u64> {
        self.inner.deps.host.declared_windows(&self.inner.catalog.cached().unwrap_or_default())
    }

    pub fn default_model(&self) -> String {
        self.inner.default_model()
    }

    pub fn effort_tier(&self) -> Option<String> {
        self.inner.deps.host.claude_effort(None)
    }

    pub fn subscription(&self) -> Option<ClaudeSubscription> {
        self.inner.subscription.read(self.inner.deps.credentials.as_ref())
    }

    pub async fn refresh_subscription(&self) {
        self.inner.subscription.refresh(self.inner.deps.credentials.as_ref()).await;
    }

    /// The last fast-mode state the CLI declared, with its price.
    pub fn fast_mode(&self) -> Option<Value> {
        let st = self.inner.lock();
        self.inner.fast_mode_info(&st)
    }

}
