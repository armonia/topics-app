//! The life of a pooled child: spawn or adopt, the bytes it sends, its end, the
//! clocks that may kill it.

use std::process::Stdio;
use std::sync::{Arc, Weak};
use std::task::{Context, Poll, Waker};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::watch;

use super::adapters::{DaemonIo, Starter};
use super::{aborted, emit, lines, now, Inner, Rec, State};
use crate::api::{Error, SessionHandlers, Sink, SpawnOpts, Task};
use crate::ports::engine::{Cursor, TailClose};
use crate::ports::turn::ForkFrom;
use crate::provider::args::{self, build_claude_args, SpawnArgs};
use crate::provider::cli_launch::{apply_ai_memory_opt_out, build_safe_env, resolve_cli_path};
use crate::turn::background_work::{closed_work, has_armed_cron, has_task_work, is_wake_queued, wake_queued_until};
use crate::turn::persistent_process::{
    background_alive, killed_turn_event, quiet_since, turn_in_flight, ClosedWhy, DirectIo, KillCause, NoIo, PersistentProcess,
    ProcessKilled, SpawnMeta, SpawnedWith, WAKE_EXPIRY_SLACK_MS,
};
use crate::turn::session;

/// The error the send waiting on a killed child receives.
pub(super) fn killed_error(cause: KillCause) -> Error {
    Error(format!("{}:{}", ProcessKilled::MESSAGE, cause.as_str()))
}

pub(super) fn killed_cause(err: &Error) -> Option<ProcessKilled> {
    let cause = err.0.strip_prefix(ProcessKilled::MESSAGE)?.strip_prefix(':')?;
    use KillCause::*;
    [Lifetime, Idle, Clear, Config, Watchdog, StoppedChild, Dead, Shutdown]
        .into_iter()
        .find(|c| c.as_str() == cause)
        .map(|cause| ProcessKilled { cause })
}

fn cursor_of(rec: &Rec) -> Cursor {
    let pp = &rec.pp;
    Cursor {
        session_key: pp.session_key.clone(),
        consumed_offset: pp.consumed_offset,
        alive: pp.alive,
        replay_mute: pp.replay_mute,
        rewind_from: pp.rewind_from,
        rewind_lost: rec.rewind_lost,
        aborting: pp.aborting,
        stopped: pp.stopped_exit.is_some(),
        attach_pending: pp.attach_pending,
        reattach_live: pp.reattach_live,
    }
}

fn keep_cursor(rec: &mut Rec, cursor: Cursor) {
    rec.pp.rewind_from = cursor.rewind_from;
    rec.pp.reattach_live = cursor.reattach_live;
    rec.rewind_lost = cursor.rewind_lost;
}

/// The frames the broker delivers for one record.
struct Frames {
    inner: Weak<Inner>,
    rec: u64,
}

impl SessionHandlers for Frames {
    fn on_data(&self, chunk: &[u8], offset: u64) {
        if let Some(inner) = self.inner.upgrade() {
            inner.with(self.rec, |st, rec| inner.on_data(st, rec, chunk, offset));
        }
    }

    fn on_stderr(&self, chunk: &[u8]) {
        if let Some(inner) = self.inner.upgrade() {
            inner.with(self.rec, |_, rec| inner.on_stderr(rec, chunk));
        }
    }

    fn on_exit(&self, code: Option<i32>, end_offset: Option<u64>) {
        if let Some(inner) = self.inner.upgrade() {
            inner.with(self.rec, |st, rec| inner.close_after_tail(st, rec, code, end_offset));
        }
    }
}

/// The last `units` UTF-16 units of `s` (`slice(-units)`).
fn tail_utf16(s: &str, units: usize) -> &str {
    let mut left = units;
    let mut start = s.len();
    for (at, c) in s.char_indices().rev() {
        let width = c.len_utf16();
        if width > left {
            break;
        }
        left -= width;
        start = at;
    }
    &s[start..]
}

impl Inner {
    // ------------------------------------------------------------ observers

    /// The CLI enters or leaves a turn; wakes a send parked behind it.
    pub(super) fn note_cli_turn(&self, st: &mut State, rec: &mut Rec, open: bool) {
        if !open {
            if let Some(wake) = rec.pp.cli_idle_wake.take() {
                wake.notify_one();
            }
        }
        if rec.pp.cli_turn_open == open {
            return;
        }
        rec.pp.cli_turn_open = open;
        // A replaced child's news is not the session's.
        if st.pool.get(&rec.pp.session_key).is_some_and(|id| *id != rec.id) {
            return;
        }
        self.deps.observers.cli_turn(&rec.pp.session_key, open);
    }

    /// The only way a turn's handler is cleared, so every end tells the observer.
    pub(super) fn release_handler(&self, pp: &mut PersistentProcess) {
        if pp.stream_handler.take().is_some() {
            self.deps.observers.turn_released(&pp.session_key);
        }
    }

    /// Said before the child goes: the background work a clock closes with it.
    pub(super) fn say_background_closed(&self, pp: &mut PersistentProcess, why: ClosedWhy, by: &str) {
        if !pp.alive || pp.background_closed_said {
            return;
        }
        for closed in closed_work(pp.background.as_ref(), why.as_str()) {
            pp.background_closed_said = true;
            println!(
                "[claude-code] {}: {by} closes background work ({}): {}",
                pp.session_key,
                closed.why,
                closed.tasks.join("; ")
            );
            self.deps.observers.background_closed(&pp.session_key, &closed.tasks, why, closed.cron);
        }
    }

    /// A queued wake leaves by the clock alone: re-read at that instant.
    pub(super) fn arm_wake_expiry(&self, rec: &mut Rec) {
        let Some(until) = wake_queued_until(rec.pp.background.as_ref()) else { return };
        if rec.pp.wake_expiry_at == Some(until) {
            return;
        }
        if let Some(timer) = rec.pp.wake_expiry_timer.take() {
            timer.abort();
        }
        rec.pp.wake_expiry_at = Some(until);
        rec.wake_gen += 1;
        let (me, id, generation) = (self.weak(), rec.id, rec.wake_gen);
        let delay = (until - now()).max(0) + WAKE_EXPIRY_SLACK_MS;
        let task = self.runtime.spawn(async move {
            tokio::time::sleep(Duration::from_millis(delay as u64)).await;
            let Some(inner) = me.upgrade() else { return };
            inner.with(id, |st, rec| {
                if rec.wake_gen != generation {
                    return;
                }
                rec.pp.wake_expiry_timer = None;
                rec.pp.wake_expiry_at = None;
                if !st.is_pooled(rec) || !rec.pp.alive {
                    return;
                }
                if !is_wake_queued(rec.pp.background.as_ref(), now()) {
                    inner.deps.observers.background_changed(&rec.pp.session_key);
                }
            });
        });
        rec.pp.wake_expiry_timer = Some(task.abort_handle());
    }

    /// The owed config changes, said once, when the work that delays them appears.
    pub(super) fn say_config_owed(&self, pp: &mut PersistentProcess) {
        let work = pp.background.as_ref();
        let waits = work.is_some_and(|w| !w.tasks.is_empty()) || has_armed_cron(work, now());
        if pp.owed_changes.is_empty() || !pp.config_stale || !waits {
            return;
        }
        let changes: Vec<_> = pp.owed_changes.drain(..).collect();
        self.deps.observers.config_owed(&pp.session_key, &changes);
    }

    // ------------------------------------------------------------ records

    pub(super) fn new_record(&self, st: &mut State, key: &str, meta: SpawnMeta) -> Box<Rec> {
        st.next_id += 1;
        Box::new(Rec {
            id: st.next_id,
            pp: PersistentProcess::new(key, Arc::new(NoIo), meta, now()),
            holds: 0,
            folder: lines::LineFolder::default(),
            row_turns: None,
            rewind_lost: false,
            rewinding: None,
            deaf: false,
            inactivity_gen: 0,
            lifetime_gen: 0,
            heartbeat_gen: 0,
            wake_gen: 0,
            send_gen: 0,
            lifecycle: None,
        })
    }

    fn wire_broker(&self, rec: &mut Rec) {
        let key = rec.pp.session_key.clone();
        self.deps.broker.register_handlers(&key, Arc::new(Frames { inner: self.weak(), rec: rec.id }));
        rec.pp.io = Arc::new(DaemonIo { broker: self.deps.broker.clone(), session_key: key });
    }

    /// A record around a child already in the daemon (no spawn).
    pub(super) fn adopt_broker_process(&self, st: &mut State, key: &str) -> u64 {
        let claude_session_id = self.peek_session_id(key).unwrap_or_default();
        let meta = SpawnMeta { claude_session_id, is_new_session: false, fork_from: None };
        let mut rec = self.new_record(st, key, meta);
        self.wire_broker(&mut rec);
        self.arm_lifetime(&mut rec, self.timing.max_lifetime_ms, self.timing.lifetime_rearm_ms, self.timing.turn_watchdog_ms);
        let id = rec.id;
        st.recs.insert(id, rec);
        id
    }

    pub(super) fn peek_session_id(&self, key: &str) -> Option<String> {
        self.read_db(|c| session::peek_claude_session_id(c, key)).flatten()
    }

    pub(super) fn forget_session_id(&self, key: &str) {
        let owned = key.to_owned();
        if let Err(err) = self.write_db(move |c| session::forget_claude_session_id(c, &owned)) {
            if !matches!(err, topics_server_core::DbError::Unavailable) {
                eprintln!("[claude-code] could not forget the session of {key}: {err}");
            }
        }
    }

    pub(super) fn workspace_for(&self, key: &str) -> String {
        self.deps.host.agent_workspace(key, self.config.workspace.as_deref())
    }

    pub(super) fn topic_overrides(&self, key: &str) -> session::SpawnOverrides {
        let dispatch = self.deps.dispatch.clone();
        self.read_db(|c| session::get_topic_spawn_overrides_for_session(c, key, dispatch.as_ref())).unwrap_or_default()
    }

    fn plan_start(&self, key: &str, workspace: &str) -> Result<session::SessionStart, Error> {
        let starter = Starter { host: self.deps.host.clone(), transcripts: self.deps.transcripts.clone(), db: self.deps.db.clone() };
        if self.deps.db.is_none() {
            return session::plan_claude_session_start(None, key, workspace, &starter).map_err(Error);
        }
        let (key, workspace) = (key.to_owned(), workspace.to_owned());
        self.write_db(move |c| Ok(session::plan_claude_session_start(Some(c), &key, &workspace, &starter)))
            .map_err(|e| Error(e.to_string()))?
            .map_err(Error)
    }

    fn permission_mode_config(&self) -> String {
        let set = self.config.extra.get("permissionMode").and_then(Value::as_str);
        set.unwrap_or("bypassPermissions").to_owned()
    }

    pub(super) fn chat_model(&self) -> Option<String> {
        self.deps.settings.claude_model().or_else(|| self.config.model.clone())
    }

    /// `spawnPersistentProcess`. The record is in the map, not yet in the pool.
    pub(super) fn spawn_process(&self, st: &mut State, key: &str) -> Result<u64, Error> {
        let host = &self.deps.host;
        if host.is_global_coordinator(key) {
            return Err(Error("Global coordinator is Codex-only".into()));
        }
        let overrides = self.topic_overrides(key);
        let policy = host.subagent_policy(key);
        let can_delegate = policy != Some(true);
        let model = overrides.model.clone().or_else(|| self.chat_model()).unwrap_or_else(|| self.catalog.default_chat_model());
        let permission_mode = match overrides.autonomy.as_deref().filter(|a| !a.is_empty()) {
            Some(autonomy) => host.permission_mode_for_autonomy(autonomy),
            None => self.permission_mode_config(),
        };
        let workspace = self.workspace_for(key);
        let start = self.plan_start(key, &workspace)?;
        let mcp = session::write_mcp_config_for_session(
            key,
            session::McpConfigOptions { mcp_policy: overrides.mcp_policy.as_deref(), global_orchestrator: false },
            self.deps.mcp.as_ref(),
            &self.deps.app_root,
        )
        .map_err(Error)?;
        let env_var = |name: &str| std::env::var(name).ok();
        let spawn_args = SpawnArgs {
            permission_mode,
            model,
            effort: host.claude_effort(overrides.effort.as_deref()),
            mcp_config_path: mcp.path.display().to_string(),
            mcp_strict: mcp.strict,
            permission_prompt_tool: host.permission_prompt_tool(),
            append_system_prompt: host.agent_system_prompt(overrides.dispatched, can_delegate),
            claude_session_id: start.claude_session_id.clone(),
            is_new_session: start.is_new_session,
            fork_from: start.fork_from.as_ref().map(|f: &ForkFrom| args::ForkFrom { session_id: f.session_id.clone(), at_uuid: f.at_uuid.clone() }),
            tool_search: match env_var("TOPICS_TOOL_SEARCH").as_deref() {
                Some("off") => None,
                set => Some(set.filter(|v| !v.is_empty()).unwrap_or("1").to_owned()),
            },
            auto_compact_window: args::autonomous_compact_window(
                overrides.dispatched || policy.is_some(),
                env_var("TOPICS_AUTONOMOUS_COMPACT").as_deref(),
            ),
            block_image_reads: overrides.dispatched,
            guard_live_checkout: overrides.dispatched,
            no_attribution: overrides.dispatched,
            hooks_script_path: host.hook_script_path(),
            worktree_hooks_script_path: host.session_worktree_hook_path(),
            delegation_hook_path: if env_var("TOPICS_DELEGATION_NUDGE").as_deref() == Some("off") || !can_delegate {
                None
            } else {
                host.delegation_hook_path()
            },
            slim_skill_listing: overrides.dispatched && env_var("TOPICS_SKILL_LISTING").as_deref() != Some("full"),
            tool_trim: args::resolve_tool_trim(overrides.dispatched, env_var("TOPICS_TOOL_TRIM").as_deref()),
            mcp_output_tokens: host.mcp_output_tokens(),
        };
        let argv = build_claude_args(&spawn_args, self.deps.hooks.as_ref());
        let kind = if start.is_new_session {
            "new".to_owned()
        } else if let Some(fork) = &start.fork_from {
            format!("forked (from {} at {})", fork.session_id, fork.at_uuid)
        } else {
            "resumed".to_owned()
        };
        println!("[claude-code] Spawning {kind} session for {key} (claude_session_id={})", start.claude_session_id);

        let mut env = build_safe_env(self.deps.agent_env.as_ref());
        apply_ai_memory_opt_out(&mut env, Some(&workspace));
        if let Some(card) = host.card_id_for_session(key).filter(|c| !c.is_empty()) {
            env.insert("TOPICS_CARD_ID".into(), card);
        }
        if let Some(quota) = host.apply_job_quota(key, &mut env) {
            println!("[claude-code] job quota for dispatched {key}: -j{quota} (rilettura viva attiva)");
        }
        if start.needs_history_replay {
            println!("[claude-code] Session for {key} respawned fresh but DB has prior turns — next message will include a recap prologue");
        }

        let meta = SpawnMeta {
            claude_session_id: start.claude_session_id,
            is_new_session: start.is_new_session,
            fork_from: start.fork_from,
        };
        let mut rec = self.new_record(st, key, meta);
        rec.pp.spawned_with =
            Some(SpawnedWith { autonomy: overrides.autonomy, model: overrides.model, effort: overrides.effort });
        rec.pp.needs_history_replay = start.needs_history_replay;
        let id = rec.id;
        let cli_path = resolve_cli_path();
        if self.use_bridge {
            // A parked scan of this key has lost its purpose.
            self.drop_parked_scan(st, key);
            self.wire_broker(&mut rec);
            self.spawn_in_daemon(&mut rec, SpawnOpts { cli_path, args: argv, cwd: workspace, env, pool: None });
        } else {
            self.spawn_direct(&mut rec, &cli_path, &argv, &workspace, env);
        }
        self.arm_lifetime(&mut rec, self.timing.max_lifetime_ms, self.timing.lifetime_rearm_ms, self.timing.turn_watchdog_ms);
        st.recs.insert(id, rec);
        Ok(id)
    }

    fn spawn_in_daemon(&self, rec: &mut Rec, opts: SpawnOpts) {
        let (done, ready) = watch::channel(None);
        rec.pp.ready = Some(ready);
        rec.pp.attach_pending = true;
        rec.holds += 1;
        let Some(inner) = self.arc() else { return };
        let (id, key, workspace) = (rec.id, rec.pp.session_key.clone(), opts.cwd.clone());
        // Polled once here: the client marks the spawn in flight on the first
        // poll, and the replaced child's `exit` must already find that mark.
        let broker = self.deps.broker.clone();
        let spawn_key = key.clone();
        let mut spawning: Task<'static, _> = Box::pin(async move { broker.spawn_child(&spawn_key, opts).await });
        let _runtime = self.runtime.enter();
        let early = match spawning.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(spawned) => Some(spawned),
            Poll::Pending => None,
        };
        self.runtime.spawn(async move {
            let broker = inner.deps.broker.clone();
            let outcome = async {
                let spawned = match early {
                    Some(spawned) => spawned,
                    None => spawning.await,
                }?;
                inner.with(id, |_, rec| rec.pp.daemon_pid = broker.daemon_pid());
                match spawned.pid {
                    Some(pid) => {
                        inner.deps.host.set_session_cli_pid(&key, pid);
                        inner.deps.host.demote_agent_cli(&key, &workspace, pid);
                    }
                    None => inner.deps.host.clear_session_cli_pid(&key),
                }
                if spawned.resumed {
                    let pid = spawned.pid.map_or_else(|| "undefined".to_owned(), |p| p.to_string());
                    println!("[claude-code] Adopted live broker child for {key} (pid {pid}) — attaching to its stream");
                    let (_, from) = broker.attach_live(&key, None).await?;
                    // Never backwards: what the attach replayed is already folded.
                    inner.with(id, |_, rec| rec.pp.consumed_offset = rec.pp.consumed_offset.max(from));
                }
                Ok::<(), Error>(())
            }
            .await;
            inner.with(id, |st, rec| {
                if let Err(err) = outcome {
                    inner.on_session_errored(st, rec, &err.0);
                }
                rec.pp.attach_pending = false;
                rec.holds -= 1;
            });
            let _ = done.send(Some(Ok(())));
        });
    }

    fn spawn_direct(&self, rec: &mut Rec, cli_path: &str, argv: &[String], workspace: &str, env: std::collections::BTreeMap<String, String>) {
        let mut command = tokio::process::Command::new(cli_path);
        command.args(argv).current_dir(workspace).env_clear().envs(&env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let Some(inner) = self.arc() else { return };
        let id = rec.id;
        let _guard = self.runtime.enter();
        let child = match command.spawn() {
            Ok(child) => child,
            Err(err) => {
                // Node reports it on a later tick, as an `error` event: the
                // send that asked for the child is waiting on it by then.
                // Bun's wording of the errno.
                let what = match err.kind() {
                    std::io::ErrorKind::NotFound => "ENOENT: no such file or directory".to_owned(),
                    std::io::ErrorKind::PermissionDenied => "EACCES: permission denied".to_owned(),
                    _ => err.to_string(),
                };
                let message = format!("{what}, posix_spawn '{cli_path}'");
                rec.holds += 1;
                self.runtime.spawn(async move {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                    inner.with(id, |st, rec| {
                        inner.on_session_errored(st, rec, &message);
                        rec.holds -= 1;
                    });
                });
                return;
            }
        };
        if let Some(pid) = child.id() {
            self.deps.host.set_session_cli_pid(&rec.pp.session_key, i64::from(pid));
            self.deps.host.demote_agent_cli(&rec.pp.session_key, workspace, i64::from(pid));
        }
        let (io, stdout, stderr) = DirectIo::new(child);
        let mut exit = io.exit_status();
        rec.pp.proc = Some(io.clone());
        rec.pp.io = io;
        rec.holds += 1;
        self.runtime.spawn(async move {
            let out = async {
                if let Some(pipe) = stdout {
                    let mut folder = lines::LineFolder::default();
                    read_pipe(pipe, |chunk| {
                        for line in folder.push(chunk) {
                            inner.with(id, |st, rec| {
                                if !rec.deaf {
                                    inner.on_line(st, rec, line.text.strip_suffix('\r').unwrap_or(&line.text));
                                }
                            });
                        }
                    })
                    .await;
                }
            };
            let err = async {
                if let Some(pipe) = stderr {
                    read_pipe(pipe, |chunk| {
                        inner.with(id, |_, rec| inner.on_stderr(rec, chunk));
                    })
                    .await;
                }
            };
            tokio::join!(out, err);
            let code = exit.wait_for(Option::is_some).await.ok().and_then(|v| *v).flatten();
            inner.with(id, |st, rec| {
                let was_alive = rec.pp.alive;
                inner.on_session_closed(st, rec, code, was_alive);
                rec.holds -= 1;
            });
        });
    }

    // ------------------------------------------------------------ bytes

    pub(super) fn on_line(&self, st: &mut State, rec: &mut Rec, line: &str) {
        // Not JSON: ignored.
        if let Ok(event) = serde_json::from_str::<Value>(line) {
            self.handle_stream_event(st, rec, &event);
        }
    }

    fn on_data(&self, st: &mut State, rec: &mut Rec, chunk: &[u8], offset: u64) {
        let mut cursor = cursor_of(rec);
        let admitted = self.deps.cursor.admit_frame(&mut cursor, chunk, offset);
        keep_cursor(rec, cursor);
        let Some((skip, offset)) = admitted else { return };
        let chunk = chunk.get(skip..).unwrap_or_default();
        // Half a line held back belongs to another region of the store.
        if offset != rec.pp.consumed_offset {
            rec.folder.reset(offset);
        }
        for line in rec.folder.push(chunk) {
            rec.pp.line_end_offset = Some(line.end);
            rec.pp.line_start_offset = Some(line.start);
            self.on_line(st, rec, &line.text);
        }
        rec.pp.consumed_offset = offset + chunk.len() as u64;
    }

    /// Rate limit and lost session, read off the accumulated tail.
    pub(super) fn on_stderr(&self, rec: &mut Rec, chunk: &[u8]) {
        rec.pp.stderr_buf.push_str(&String::from_utf8_lossy(chunk));
        let keep = tail_utf16(&rec.pp.stderr_buf, 2048).len();
        let cut = rec.pp.stderr_buf.len() - keep;
        rec.pp.stderr_buf.drain(..cut);
        if session::looks_like_failed_start(&rec.pp.spawn_meta, &rec.pp.stderr_buf) {
            self.mark_missing_session(rec);
        }
        let buf = &rec.pp.stderr_buf;
        let limited = buf.contains("rate_limit") || buf.contains("429") || buf.to_ascii_lowercase().contains("overloaded");
        if !limited || rec.pp.pending_send.is_none() {
            return;
        }
        // The grace is for the send waiting now, not for a later one.
        let turn = rec.send_gen;
        let (me, id) = (self.weak(), rec.id);
        let (host, key) = (self.deps.host.clone(), rec.pp.session_key.clone());
        let grace = self.timing.rate_limit_grace_ms;
        let deadline = self.deps.deadlines.arm(
            grace,
            grace,
            Box::new(move || host.is_human_hold(&key)),
            Box::new(move || {
                let Some(inner) = me.upgrade() else { return };
                inner.with(id, |_, rec| {
                    if rec.send_gen != turn {
                        return;
                    }
                    let Some(pending) = rec.pp.pending_send.take() else { return };
                    inner.release_handler(&mut rec.pp);
                    let _ = pending.send(Err(Error("RATE_LIMIT".into())));
                });
            }),
        );
        // Dropping the handle does not stop it (see the port).
        drop(deadline);
    }

    /// A lost `--resume`: forget the id, so the next spawn starts fresh.
    pub(super) fn mark_missing_session(&self, rec: &mut Rec) {
        if rec.pp.recovering || rec.pp.spawn_meta.is_new_session {
            return;
        }
        eprintln!(
            "[claude-code] Resume failed for {} (claude_session_id={}); forgetting and will respawn fresh",
            rec.pp.session_key, rec.pp.spawn_meta.claude_session_id
        );
        self.forget_session_id(&rec.pp.session_key);
        rec.pp.recovering = true;
    }

    // ------------------------------------------------------------ the end

    /// The child exited: fold what it wrote past our cursor, then close.
    pub(super) fn close_after_tail(&self, st: &mut State, rec: &mut Rec, code: Option<i32>, end_offset: Option<u64>) {
        let Some(inner) = self.arc() else { return };
        let id = rec.id;
        // A rewind in flight drops every frame below its start: it folds first.
        if let Some(mut rewinding) = rec.rewinding.clone() {
            let (done, tail) = watch::channel(false);
            rec.pp.exit_tail = Some(tail);
            rec.holds += 1;
            self.runtime.spawn(async move {
                let _ = rewinding.wait_for(|done| *done).await;
                inner.with(id, |st, rec| {
                    rec.pp.exit_tail = None;
                    inner.close_after_tail(st, rec, code, end_offset);
                    rec.holds -= 1;
                });
                let _ = done.send(true);
            });
            return;
        }
        let cursor = cursor_of(rec);
        let (from, gap) = match self.deps.cursor.close_after_tail(&cursor, end_offset) {
            TailClose::Now => {
                let alive = rec.pp.alive;
                return self.on_session_closed(st, rec, code, alive);
            }
            TailClose::Skip { gap, why } => {
                eprintln!("[claude-code] {} exited {gap} byte(s) past what we folded, not fetched: {why}", cursor.session_key);
                let alive = rec.pp.alive;
                return self.on_session_closed(st, rec, code, alive);
            }
            TailClose::Fetch { from, gap } => (from, gap),
        };
        let was_alive = rec.pp.alive;
        rec.pp.alive = false;
        eprintln!(
            "[claude-code] {} exited while detached: {gap} byte(s) past offset {from} never reached us, fetching them before closing",
            cursor.session_key
        );
        let (done, tail) = watch::channel(false);
        rec.pp.exit_tail = Some(tail);
        rec.holds += 1;
        let key = cursor.session_key;
        self.runtime.spawn(async move {
            match inner.deps.broker.attach_whole(&key, from, Some(1)).await {
                Ok(res) if res.missing => {
                    eprintln!("[claude-code] {key}: its tail is lost, the daemon dropped its store (the child was killed)")
                }
                Ok(_) => {}
                Err(err) => eprintln!("[claude-code] {key}: could not fetch its tail ({err}), closing without it"),
            }
            // A rewind sent meanwhile folds the tail itself: wait for it too.
            let rewinding = inner.with(id, |_, rec| rec.rewinding.clone()).flatten();
            if let Some(mut rewinding) = rewinding {
                let _ = rewinding.wait_for(|done| *done).await;
            }
            inner.with(id, |st, rec| {
                rec.pp.exit_tail = None;
                inner.on_session_closed(st, rec, code, was_alive);
                rec.holds -= 1;
            });
            let _ = done.send(true);
        });
    }

    pub(super) fn on_session_closed(&self, st: &mut State, rec: &mut Rec, code: Option<i32>, was_alive: bool) {
        if was_alive {
            let by_person = rec.pp.aborting || code == Some(0);
            self.deps.observers.process_ended(&rec.pp.session_key, "cli-exit", by_person);
        }
        rec.pp.alive = false;
        self.note_cli_turn(st, rec, false);
        if rec.pp.background.as_ref().is_some_and(|b| !b.tasks.is_empty()) {
            self.deps.observers.background_changed(&rec.pp.session_key);
        }
        rec.pp.background = None;
        if let Some(stopped) = &rec.pp.stopped_exit {
            stopped.resolve();
        }
        self.deps.host.clear_session_cli_pid(&rec.pp.session_key);
        let graceful = rec.pp.aborting || code == Some(0);
        let kind = if rec.pp.recovering {
            " (session reset)".to_owned()
        } else if rec.pp.aborting {
            format!(" ({} stop)", rec.pp.abort_reason.map_or("user", |r| r.as_str()))
        } else {
            String::new()
        };
        let shown = code.map_or_else(|| "null".to_owned(), |c| c.to_string());
        println!("[claude-code] Process exited with code {shown}{kind}");
        if let Some(pending) = rec.pp.pending_send.take() {
            let message = if rec.pp.recovering {
                "SESSION_RESET".to_owned()
            } else if graceful {
                "ABORTED".to_owned()
            } else {
                format!("PROCESS_DIED_{shown}")
            };
            let _ = pending.send(Err(Error(message)));
        }
        if let Some(sink) = rec.pp.stream_handler.clone() {
            // A recoverable reset says nothing: the retry takes this handler.
            if !rec.pp.recovering {
                if graceful {
                    let turn_end = if rec.pp.aborting {
                        self.cancelled(rec.pp.abort_reason.map_or("user", |r| r.as_str()))
                    } else {
                        json!({ "end": "cancelled" })
                    };
                    aborted(&sink, turn_end);
                } else {
                    emit(&sink, "onError", vec![format!("Process exited with code {shown}").into()]);
                }
            }
            self.release_handler(&mut rec.pp);
        }
        self.cleanup_timers(rec);
    }

    /// The child failed to spawn or errored.
    pub(super) fn on_session_errored(&self, st: &mut State, rec: &mut Rec, message: &str) {
        rec.pp.alive = false;
        self.note_cli_turn(st, rec, false);
        eprintln!("[claude-code] Process error: {message}");
        if let Some(pending) = rec.pp.pending_send.take() {
            let _ = pending.send(Err(Error(message.to_owned())));
        }
        if let Some(sink) = rec.pp.stream_handler.clone() {
            emit(&sink, "onError", vec![message.into()]);
            self.release_handler(&mut rec.pp);
        }
        self.cleanup_timers(rec);
    }

    /// How a turn whose child was killed ends on its handler.
    pub(super) fn end_killed_turn(&self, sink: &Sink, killed: ProcessKilled) {
        let event = killed_turn_event(sink.handles("onAborted"), killed, self.deps.stops.as_ref());
        emit(sink, event.method, event.args);
    }

    pub(super) fn kill_process(&self, st: &mut State, rec: &mut Rec, cause: KillCause) {
        if matches!(cause, KillCause::Idle | KillCause::Lifetime | KillCause::Config) {
            self.say_background_closed(&mut rec.pp, ClosedWhy::Silent, cause.text());
        }
        if cause != KillCause::Shutdown && rec.pp.alive {
            let why = match cause {
                KillCause::Idle => "reaper",
                KillCause::Lifetime => "lifetime-cap",
                _ => "cli-exit",
            };
            let by_person = matches!(cause, KillCause::Clear | KillCause::StoppedChild);
            self.deps.observers.process_ended(&rec.pp.session_key, why, by_person);
        }
        if cause == KillCause::Watchdog {
            self.say_background_closed(&mut rec.pp, ClosedWhy::StuckTurn, cause.text());
        }
        let was_alive = rec.pp.alive;
        rec.pp.alive = false;
        let mut rejected = false;
        self.note_cli_turn(st, rec, false);
        // No exit frame reaches anyone after a broker kill: the waits end here.
        if let Some(stopped) = &rec.pp.stopped_exit {
            stopped.resolve();
        }
        if let Some(pending) = rec.pp.pending_send.take() {
            let _ = pending.send(Err(killed_error(cause)));
            rejected = true;
        } else if was_alive {
            // A turn nobody's send waits on (adopted): it ends here.
            if let Some(sink) = rec.pp.stream_handler.clone() {
                self.release_handler(&mut rec.pp);
                self.end_killed_turn(&sink, ProcessKilled { cause });
            }
        }
        self.cleanup_timers(rec);
        rec.deaf = true;
        rec.pp.io.kill();
        // Bun's rejected send releases the handler before any event is read.
        // Ours runs later: release now, or the child's exit would end the turn.
        // A re-adoption's waiter releases nothing until it is awaited.
        if rejected && !rec.pp.readopting {
            self.release_handler(&mut rec.pp);
        }
        if st.is_pooled(rec) {
            session::cleanup_mcp_config_for_session(&rec.pp.session_key);
        }
    }

    /// Kills the record pooled under `key` and takes it out.
    pub(super) fn kill_pooled(&self, st: &mut State, key: &str, cause: KillCause) {
        let Some(id) = st.pool.get(key).copied() else { return };
        self.with_locked(st, id, |st, rec| self.kill_process(st, rec, cause));
        st.pool.shift_remove(key);
        st.collect(id);
    }

    /// `processes.delete(key)`.
    pub(super) fn unpool(&self, st: &mut State, key: &str) {
        if let Some(id) = st.pool.shift_remove(key) {
            st.collect(id);
        }
    }

    pub(super) fn get_or_create(&self, st: &mut State, key: &str) -> Result<u64, Error> {
        let existing = st.pooled(key).map(|r| {
            let stale = r.pp.alive && r.pp.config_stale && !turn_in_flight(&r.pp) && !background_alive(&r.pp, now());
            (r.id, r.pp.alive, stale)
        });
        match existing {
            Some((_, _, true)) => {
                println!("[claude-code] {key}: respawning to apply the config change it was too busy to take");
                self.kill_pooled(st, key, KillCause::Config);
            }
            Some((id, true, false)) => return Ok(id),
            Some(_) => self.kill_pooled(st, key, KillCause::Dead),
            None => {}
        }
        let id = self.spawn_process(st, key)?;
        st.pool.insert(key.to_owned(), id);
        Ok(id)
    }

    // ------------------------------------------------------------ clocks

    /// The child's lifetime cap, which does not count the person's time.
    pub(super) fn arm_lifetime(&self, rec: &mut Rec, ms: u64, rearm_ms: u64, wedged_ms: u64) {
        rec.lifetime_gen += 1;
        let (me, id, generation) = (self.weak(), rec.id, rec.lifetime_gen);
        let (host, key) = (self.deps.host.clone(), rec.pp.session_key.clone());
        let deadline = self.deps.deadlines.arm(
            ms,
            rearm_ms,
            Box::new(move || host.is_human_hold(&key)),
            Box::new(move || {
                let Some(inner) = me.upgrade() else { return };
                inner.with(id, |st, rec| {
                    if rec.lifetime_gen == generation {
                        inner.lifetime_expired(st, rec, rearm_ms, wedged_ms);
                    }
                });
            }),
        );
        rec.pp.lifetime_timer = Some(deadline);
    }

    fn lifetime_expired(&self, st: &mut State, rec: &mut Rec, rearm_ms: u64, wedged_ms: u64) {
        // Identity first: in broker mode a kill goes by key.
        if !st.is_pooled(rec) {
            rec.pp.lifetime_timer = None;
            return;
        }
        let at = now();
        let waits = if turn_in_flight(&rec.pp) {
            let quiet = at - quiet_since(&rec.pp, &rec.pp.session_key, self.deps.holds.as_ref());
            quiet < (wedged_ms + rearm_ms) as i64 || has_task_work(rec.pp.background.as_ref(), at)
        } else {
            background_alive(&rec.pp, at)
        };
        if waits {
            self.arm_lifetime(rec, rearm_ms, rearm_ms, wedged_ms);
            return;
        }
        println!("[claude-code] Max lifetime reached for {}, killing process", rec.pp.session_key);
        self.kill_process(st, rec, KillCause::Lifetime);
        st.pool.shift_remove(&rec.pp.session_key);
    }

    pub(super) fn cleanup_timers(&self, rec: &mut Rec) {
        self.clear_inactivity(rec);
        if let Some(timer) = rec.pp.lifetime_timer.take() {
            timer.clear();
        }
        rec.lifetime_gen += 1;
        self.stop_heartbeat(rec);
    }

    pub(super) fn clear_inactivity(&self, rec: &mut Rec) {
        if let Some(timer) = rec.pp.inactivity_timer.take() {
            timer.abort();
        }
        rec.inactivity_gen += 1;
    }

    /// The between-turns reaper.
    pub(super) fn reset_inactivity(&self, rec: &mut Rec) {
        self.clear_inactivity(rec);
        let (me, id, generation) = (self.weak(), rec.id, rec.inactivity_gen);
        let delay = Duration::from_millis(self.timing.inactivity_ms);
        let task = self.runtime.spawn(async move {
            tokio::time::sleep(delay).await;
            let Some(inner) = me.upgrade() else { return };
            inner.with(id, |st, rec| {
                if rec.inactivity_gen != generation {
                    return;
                }
                if !st.is_pooled(rec) {
                    rec.pp.inactivity_timer = None;
                    return;
                }
                // Waiting on a person, streaming, or with work left running: not idle.
                if inner.deps.host.is_human_hold(&rec.pp.session_key) || turn_in_flight(&rec.pp) || background_alive(&rec.pp, now()) {
                    inner.reset_inactivity(rec);
                    return;
                }
                println!("[claude-code] Inactivity timeout for {}", rec.pp.session_key);
                inner.kill_process(st, rec, KillCause::Idle);
                st.pool.shift_remove(&rec.pp.session_key);
            });
        });
        rec.pp.inactivity_timer = Some(task.abort_handle());
    }

    /// Keep-alives for pending sub-agents while the CLI is quiet.
    pub(super) fn start_heartbeat(&self, rec: &mut Rec) {
        self.stop_heartbeat(rec);
        rec.pp.last_event_at = now();
        let (me, id, generation) = (self.weak(), rec.id, rec.heartbeat_gen);
        let every = Duration::from_millis(self.timing.heartbeat_tick_ms.max(1));
        let quiet = self.timing.heartbeat_quiet_ms as i64;
        let task = self.runtime.spawn(async move {
            loop {
                tokio::time::sleep(every).await;
                let Some(inner) = me.upgrade() else { return };
                let current = inner.with(id, |_, rec| {
                    if rec.heartbeat_gen != generation {
                        return false;
                    }
                    let pp = &rec.pp;
                    let Some(sink) = &pp.stream_handler else { return true };
                    if now() - pp.last_event_at < quiet {
                        return true;
                    }
                    for parent in pp.sidechain.list_pending_parents() {
                        if let Some(snap) = pp.sidechain.snapshot(&parent) {
                            super::stream::emit_sub_agent_snapshot(sink, &parent, &snap);
                        }
                    }
                    true
                });
                if current != Some(true) {
                    return;
                }
            }
        });
        rec.pp.heartbeat_interval = Some(task.abort_handle());
    }

    /// Also drops the queued sub-agent updates: none may outlive the stream.
    pub(super) fn stop_heartbeat(&self, rec: &mut Rec) {
        if let Some(timer) = rec.pp.heartbeat_interval.take() {
            timer.abort();
        }
        rec.heartbeat_gen += 1;
        for slot in rec.pp.sub_agent_emit.values_mut() {
            if let Some(timer) = slot.timer.take() {
                timer.abort();
            }
        }
        rec.pp.sub_agent_emit.clear();
    }
}

async fn read_pipe(mut pipe: impl AsyncRead + Unpin, mut deliver: impl FnMut(&[u8])) {
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        match pipe.read(&mut chunk).await {
            Ok(0) | Err(_) => return,
            Ok(n) => deliver(&chunk[..n]),
        }
    }
}
