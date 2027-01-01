//! The pooled CLI child as the provider sees it: its record
//! ([`PersistentProcess`]), its stdin/signal/kill surface (direct pipes or
//! broker), why it was killed, and the read-only rules every clock asks before
//! touching it.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use indexmap::{IndexMap, IndexSet};
use serde_json::Value;
use tokio::io::AsyncWriteExt;
use tokio::process::{Child, ChildStderr, ChildStdout};
use tokio::sync::{mpsc, oneshot, watch, Notify};
use tokio::task::AbortHandle;

use super::background_work::{dated_by_last_write, is_background_work_alive, BackgroundWork};
use super::sidechain::SidechainTracker;
use crate::api::{AbortReason, Error, Sink, StreamEvent};
use crate::ports::turn::{ApiRetryMark, BrokerSink, ForkFrom, HumanHold, RowTurns, StopReasons, TurnDeadline};

/// Between SIGTERM and SIGKILL.
pub const KILL_GRACE_MS: u64 = 3_000;
/// Past the instant a queued wake stops counting, so the re-read finds it gone.
pub const WAKE_EXPIRY_SLACK_MS: i64 = 5;
/// How often a send parked behind the CLI's own turn looks again.
pub const CLI_TURN_RECHECK_MS: u64 = 250;
/// The longest recorded gap between a queued wake and its init, with margin.
const WAKE_START_GRACE_MS: i64 = 2_000;

/// The only child-coupled operations of a session.
pub trait SessionIo: Send + Sync {
    fn write_stdin(&self, data: &str, mark: Option<&str>);
    fn signal(&self, signal: &str);
    fn kill(&self);
    /// Direct mode only: `Some` waits for the exit, at most `cap`.
    fn exited(&self, _cap: Duration) -> Option<crate::api::Task<'_, ()>> {
        None
    }
}

/// Stands in until the record gets its child.
pub struct NoIo;

impl SessionIo for NoIo {
    fn write_stdin(&self, _: &str, _: Option<&str>) {}
    fn signal(&self, _: &str) {}
    fn kill(&self) {}
}

/// The broker-backed surface.
pub struct BrokerIo {
    pub client: Arc<dyn BrokerSink>,
    pub session_key: String,
}

impl SessionIo for BrokerIo {
    fn write_stdin(&self, data: &str, mark: Option<&str>) {
        self.client.write(&self.session_key, data, mark);
    }
    fn signal(&self, signal: &str) {
        self.client.signal(&self.session_key, signal);
    }
    fn kill(&self) {
        self.client.kill(&self.session_key);
    }
}

/// The surface over a child spawned by this process.
pub struct DirectIo {
    stdin: mpsc::UnboundedSender<String>,
    signals: mpsc::UnboundedSender<String>,
    /// `None` until the child exited; then its code (`None` for a signal).
    exit: watch::Receiver<Option<Option<i32>>>,
}

impl DirectIo {
    /// Takes the child over and hands back its output pipes. Needs a tokio runtime.
    pub fn new(mut child: Child) -> (Arc<Self>, Option<ChildStdout>, Option<ChildStderr>) {
        let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
        let (stdin, mut writes) = mpsc::unbounded_channel::<String>();
        if let Some(mut pipe) = child.stdin.take() {
            tokio::spawn(async move {
                while let Some(data) = writes.recv().await {
                    if pipe.write_all(data.as_bytes()).await.is_err() || pipe.flush().await.is_err() {
                        break;
                    }
                }
            });
        }
        let (signals, mut requested) = mpsc::unbounded_channel::<String>();
        let (done, exit) = watch::channel(None);
        // One task owns the child, so a signal never reaches a recycled pid.
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    status = child.wait() => {
                        let _ = done.send(Some(status.ok().and_then(|s| s.code())));
                        break;
                    }
                    Some(signal) = requested.recv() => send_signal(&mut child, &signal),
                }
            }
        });
        (Arc::new(Self { stdin, signals, exit }), stdout, stderr)
    }

    pub fn exit_status(&self) -> watch::Receiver<Option<Option<i32>>> {
        self.exit.clone()
    }
}

#[cfg(unix)]
fn send_signal(child: &mut Child, signal: &str) {
    let number = match signal {
        "SIGINT" => libc::SIGINT,
        "SIGKILL" => libc::SIGKILL,
        "SIGTERM" => libc::SIGTERM,
        "SIGHUP" => libc::SIGHUP,
        _ => return,
    };
    if let Some(pid) = child.id().and_then(|p| libc::pid_t::try_from(p).ok()) {
        // Safety: a plain syscall on a child not yet reaped.
        unsafe { libc::kill(pid, number) };
    }
}

#[cfg(not(unix))]
fn send_signal(child: &mut Child, _signal: &str) {
    let _ = child.start_kill();
}

impl SessionIo for DirectIo {
    fn write_stdin(&self, data: &str, _mark: Option<&str>) {
        let _ = self.stdin.send(data.to_owned());
    }
    fn signal(&self, signal: &str) {
        let _ = self.signals.send(signal.to_owned());
    }
    fn kill(&self) {
        self.signal("SIGTERM");
        let signals = self.signals.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(KILL_GRACE_MS)).await;
            let _ = signals.send("SIGKILL".to_owned());
        });
    }
    fn exited(&self, cap: Duration) -> Option<crate::api::Task<'_, ()>> {
        let mut exit = self.exit.clone();
        Some(Box::pin(async move {
            let _ = tokio::time::timeout(cap, exit.wait_for(Option::is_some)).await;
        }))
    }
}

/// Who killed a child on purpose.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KillCause {
    Lifetime,
    Idle,
    Clear,
    Config,
    Watchdog,
    StoppedChild,
    Dead,
    Shutdown,
}

impl KillCause {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Lifetime => "lifetime",
            Self::Idle => "idle",
            Self::Clear => "clear",
            Self::Config => "config",
            Self::Watchdog => "watchdog",
            Self::StoppedChild => "stopped-child",
            Self::Dead => "dead",
            Self::Shutdown => "shutdown",
        }
    }

    /// `KILL_CAUSE_TEXT`.
    pub fn text(self) -> &'static str {
        match self {
            Self::Lifetime => "the 2 hour lifetime cap",
            Self::Idle => "the idle reaper",
            Self::Clear => "/clear",
            Self::Config => "a configuration change",
            Self::Watchdog => "the turn watchdog",
            Self::StoppedChild => "a stop that did not complete",
            Self::Dead => "the cleanup of a dead process",
            Self::Shutdown => "the server shutting down",
        }
    }
}

/// `ProcessKilledError`: what the send waiting on a killed child receives.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProcessKilled {
    pub cause: KillCause,
}

impl ProcessKilled {
    /// The marker `sendChat` switches on, like `ABORTED` or `TIMEOUT`.
    pub const MESSAGE: &'static str = "KILLED";

    pub fn notice(self) -> String {
        format!("Turn ended: the Claude Code process was stopped by {}.", self.cause.text())
    }
}

/// How a turn whose child was killed ends on its handler. `has_on_aborted`:
/// whether the handler implements `onAborted`.
pub fn killed_turn_event(has_on_aborted: bool, err: ProcessKilled, stop: &dyn StopReasons) -> StreamEvent {
    if !has_on_aborted {
        return StreamEvent { method: "onError", args: vec![err.notice().into()] };
    }
    let turn_end = match err.cause {
        KillCause::Clear => stop.cancelled("user", None),
        KillCause::Shutdown => stop.cancelled("server-shutdown", None),
        _ => stop.cancelled("watchdog", Some(&err.notice())),
    };
    let mut info = serde_json::Map::new();
    info.insert("turnEnd".into(), turn_end);
    StreamEvent { method: "onAborted", args: vec![info.into()] }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClosedWhy {
    Silent,
    StuckTurn,
    Deadline,
    Superseded,
}

impl ClosedWhy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Silent => "silent",
            Self::StuckTurn => "stuck-turn",
            Self::Deadline => "deadline",
            Self::Superseded => "superseded",
        }
    }
}

/// `(session_key, tasks, why, cron)`.
pub type BackgroundClosedObserver = Arc<dyn Fn(&str, &[String], ClosedWhy, bool) + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum OwedChange {
    Autonomy,
    Model,
    Effort,
}

/// The topic's choices a child was spawned with.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SpawnedWith {
    pub autonomy: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct SpawnMeta {
    pub claude_session_id: String,
    pub is_new_session: bool,
    pub fork_from: Option<ForkFrom>,
}

/// One held event of a spontaneous turn, with the store offset of its line.
#[derive(Debug, Clone, PartialEq)]
pub struct HeldEvent {
    pub event: Value,
    pub at: Option<u64>,
}

/// A send with no child to write to yet, or parked behind the CLI's own turn.
pub struct WaitingSend {
    pub handler: Sink,
    pub cancelled: bool,
    pub wake: Option<Arc<Notify>>,
    /// A Stop stops the CLI's turn too.
    pub behind_cli_turn: bool,
}

/// The in-flight input of a tool, keyed by content-block index.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct StreamingToolInput {
    pub id: String,
    pub name: String,
    pub buf: String,
    pub last_emit_at: Option<i64>,
    pub emitted: Option<serde_json::Map<String, serde_json::Value>>,
}

/// A tool call waiting for the person's answer.
#[derive(Debug, Clone, PartialEq)]
pub struct PendingInput {
    pub session_key: String,
    /// `UserInputSchema`.
    pub schema: Value,
    pub awaiting_since: i64,
}

/// `pendingResolve` and `pendingReject` of the send waiting on the turn.
pub type PendingSend = oneshot::Sender<Result<String, Error>>;

/// Coalescing state of one sub-agent's updates.
#[derive(Debug, Default)]
pub struct SubAgentEmit {
    pub last_at: i64,
    pub timer: Option<AbortHandle>,
}

/// Resolved when a stopped child has exited.
pub struct StoppedExit {
    pub done: watch::Receiver<bool>,
    resolve: watch::Sender<bool>,
}

impl Default for StoppedExit {
    fn default() -> Self {
        let (resolve, done) = watch::channel(false);
        Self { done, resolve }
    }
}

impl StoppedExit {
    pub fn resolve(&self) {
        let _ = self.resolve.send(true);
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct CommandOutcome {
    pub ok: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Lag {
    pub from: u64,
    pub seen_at: i64,
    pub tried_at: Option<i64>,
}

/// The state of one pooled child. Every field of Bun's record except
/// `readline`: splitting stdout into lines is the reader's own business.
pub struct PersistentProcess {
    /// Direct mode only.
    pub proc: Option<Arc<DirectIo>>,
    pub io: Arc<dyn SessionIo>,
    /// `Some` once the child is up (or failed to). `None`: nothing to wait for.
    pub ready: Option<watch::Receiver<Option<Result<(), Error>>>>,
    /// The topics session key, also the broker's session id.
    pub session_key: String,
    /// Bytes consumed from the broker store.
    pub consumed_offset: u64,
    /// The re-attach in flight; a second caller joins it.
    pub resyncing: Option<watch::Receiver<Option<bool>>>,
    pub lag: Option<Lag>,
    /// `consumed_offset` is not yet our place in the store: no resync from it.
    pub attach_pending: bool,
    /// The one rewind below `consumed_offset` the reattach asked for.
    pub rewind_from: Option<u64>,
    /// Left by a scan cut short: the next resync is live unless a frame folds first.
    pub reattach_live: bool,
    /// The tail of a child that exited while detached, until folded.
    pub exit_tail: Option<watch::Receiver<bool>>,
    /// `reattach` is still driving this record.
    pub readopting: bool,
    /// Replaying on reattach: live-only side effects are suppressed.
    pub replay_silent: bool,
    /// The scan pass of a reattach: every emission is suppressed.
    pub replay_mute: bool,
    pub replay_tail_open: bool,
    pub replay_tail_init_only: bool,
    pub replay_last_result: Option<Value>,
    pub replay_after_last_result_offset: Option<u64>,
    pub replay_row_turns: Option<RowTurns>,
    /// Just past the last folded line.
    pub line_end_offset: Option<u64>,
    /// Where that line began: a wake's turn starts there.
    pub line_start_offset: Option<u64>,
    pub stderr_buf: String,
    pub spawn_meta: SpawnMeta,
    pub fork_consumed: bool,
    pub created_at: i64,
    pub last_activity: i64,
    pub alive: bool,
    /// Set before the SIGINT of a Stop, so the exit reads as a clean end.
    pub aborting: bool,
    pub stopped_exit: Option<StoppedExit>,
    pub abort_reason: Option<AbortReason>,
    /// A `--resume` found no session: the turn ends with a "resend" note.
    pub recovering: bool,
    pub stream_handler: Option<Sink>,
    /// Events of a turn the CLI opened by itself, waiting for a handler.
    pub woken_buffer: Option<Vec<HeldEvent>>,
    /// Which buffer `woken_buffer` is (`woken::WakeTicket`).
    pub woken_generation: u64,
    /// The spontaneous turn in flight was declined: dropped until its `result`.
    pub declined_turn: bool,
    /// The held turn already produced its `result`.
    pub buffered_turn_ended: bool,
    /// Where the held turn's first line starts in the broker store.
    pub woken_from: Option<u64>,
    pub pending_send: Option<PendingSend>,
    /// Text already sent from partials, not yet matched by its snapshot.
    pub streamed_text: Option<String>,
    pub full_text: String,
    /// The command this turn's message invokes.
    pub command_turn: Option<String>,
    pub synthetic_held: Option<String>,
    pub command_outcome: Option<CommandOutcome>,
    pub active_tool_calls: HashSet<String>,
    /// Results already emitted: the CLI repeats them on every snapshot.
    pub settled_tool_calls: HashSet<String>,
    /// `message.id` of the API calls already billed in this turn.
    pub billed_call_ids: HashSet<String>,
    pub streaming_tool_inputs: IndexMap<i64, StreamingToolInput>,
    /// Tools whose complete input was delivered.
    pub args_finalized: HashSet<String>,
    /// Content-block indexes of the reasoning blocks open now.
    pub streaming_thinking: HashSet<i64>,
    pub skill_tool_names: IndexMap<String, String>,
    /// `Skill` calls with a result, waiting for their body, in order.
    pub pending_skill_tool_ids: Vec<String>,
    /// Tool ids that already got their usage attribution.
    pub attributed_tool_calls: HashSet<String>,
    pub inactivity_timer: Option<AbortHandle>,
    /// The child's lifetime cap; stopped with `clear()`.
    pub lifetime_timer: Option<Box<dyn TurnDeadline>>,
    pub heartbeat_interval: Option<AbortHandle>,
    /// Per parent tool id.
    pub sub_agent_emit: IndexMap<String, SubAgentEmit>,
    pub last_event_at: i64,
    pub last_event_kind: Option<String>,
    pub last_api_retry: Option<ApiRetryMark>,
    pub daemon_pid: Option<i64>,
    /// A `task_notification` arrived and its turn has not ended.
    pub notification_turn_pending: bool,
    pub background: Option<BackgroundWork>,
    pub wake_expiry_timer: Option<AbortHandle>,
    pub wake_expiry_at: Option<i64>,
    /// A config change the child was too busy to take.
    pub config_stale: bool,
    pub background_closed_said: bool,
    pub owed_changes: IndexSet<OwedChange>,
    pub spawned_with: Option<SpawnedWith>,
    /// In a turn, from its init (or first line) to its `result` or exit.
    pub cli_turn_open: bool,
    /// Wakes the one send parked behind the CLI's own turn.
    pub cli_idle_wake: Option<Arc<Notify>>,
    /// Registered for a message not written yet: it owns no turn.
    pub pre_registered: Option<Sink>,
    /// The next send prepends a recap of the chat. Cleared after one use.
    pub needs_history_replay: bool,
    pub sidechain: SidechainTracker,
    /// By `tool_use.id`, oldest first.
    pub pending_inputs: IndexMap<String, PendingInput>,
}

impl PersistentProcess {
    /// A live record with nothing on it yet.
    pub fn new(session_key: impl Into<String>, io: Arc<dyn SessionIo>, spawn_meta: SpawnMeta, now: i64) -> Self {
        Self {
            proc: None,
            io,
            ready: None,
            session_key: session_key.into(),
            consumed_offset: 0,
            resyncing: None,
            lag: None,
            attach_pending: false,
            rewind_from: None,
            reattach_live: false,
            exit_tail: None,
            readopting: false,
            replay_silent: false,
            replay_mute: false,
            replay_tail_open: false,
            replay_tail_init_only: false,
            replay_last_result: None,
            replay_after_last_result_offset: None,
            replay_row_turns: None,
            line_end_offset: None,
            line_start_offset: None,
            stderr_buf: String::new(),
            spawn_meta,
            fork_consumed: false,
            created_at: now,
            last_activity: now,
            alive: true,
            aborting: false,
            stopped_exit: None,
            abort_reason: None,
            recovering: false,
            stream_handler: None,
            woken_buffer: None,
            woken_generation: 0,
            declined_turn: false,
            buffered_turn_ended: false,
            woken_from: None,
            pending_send: None,
            streamed_text: None,
            full_text: String::new(),
            command_turn: None,
            synthetic_held: None,
            command_outcome: None,
            active_tool_calls: HashSet::new(),
            settled_tool_calls: HashSet::new(),
            billed_call_ids: HashSet::new(),
            streaming_tool_inputs: IndexMap::new(),
            args_finalized: HashSet::new(),
            streaming_thinking: HashSet::new(),
            skill_tool_names: IndexMap::new(),
            pending_skill_tool_ids: Vec::new(),
            attributed_tool_calls: HashSet::new(),
            inactivity_timer: None,
            lifetime_timer: None,
            heartbeat_interval: None,
            sub_agent_emit: IndexMap::new(),
            last_event_at: now,
            last_event_kind: None,
            last_api_retry: None,
            daemon_pid: None,
            notification_turn_pending: false,
            background: None,
            wake_expiry_timer: None,
            wake_expiry_at: None,
            config_stale: false,
            background_closed_said: false,
            owed_changes: IndexSet::new(),
            spawned_with: None,
            cli_turn_open: false,
            cli_idle_wake: None,
            pre_registered: None,
            needs_history_replay: false,
            sidechain: SidechainTracker::new(),
            pending_inputs: IndexMap::new(),
        }
    }
}

/// A child in the middle of a turn: the rule of every clock that may kill it.
pub fn turn_in_flight(pp: &PersistentProcess) -> bool {
    pp.stream_handler.is_some() || pp.pending_send.is_some() || pp.woken_buffer.is_some() || pp.declined_turn
}

/// The CLI is busy with a turn that is not this send's.
pub fn cli_busy_for_send(pp: &PersistentProcess, handler: &Sink, now: i64) -> bool {
    if pp.stream_handler.as_ref().is_some_and(|h| Arc::ptr_eq(h, handler)) {
        return false;
    }
    cli_in_own_turn(pp) || wake_about_to_start(pp, now)
}

/// A turn nobody's send wrote: opened by itself, held, or declined and going.
pub fn cli_in_own_turn(pp: &PersistentProcess) -> bool {
    pp.cli_turn_open || pp.woken_buffer.is_some() || pp.declined_turn
}

/// The CLI has queued a turn whose init has not come yet.
fn wake_about_to_start(pp: &PersistentProcess, now: i64) -> bool {
    pp.background.as_ref().and_then(|b| b.wake_queued_at).is_some_and(|at| now - at < WAKE_START_GRACE_MS)
}

static OLD_DAEMON_DECLARED: AtomicBool = AtomicBool::new(false);

/// A replay's news, dated by the daemon's record of the child's last write.
pub fn date_replay(pp: &mut PersistentProcess, last_data_at: Option<i64>, protocol: Option<u32>) {
    if protocol.unwrap_or(2) < 2 && !OLD_DAEMON_DECLARED.swap(true, Ordering::Relaxed) {
        eprintln!(
            "[claude-code] the ai-bridge daemon speaks protocol {}, before lastDataAt: background work found at a reattach is dated from the reattach, not from its last output. Restart the daemon when it holds no live CLI to date it exactly.",
            protocol.unwrap_or(2)
        );
    }
    if let (Some(work), Some(at)) = (pp.background.as_mut(), last_data_at) {
        dated_by_last_write(work, at);
    }
}

/// Killing this child would kill what its last turn left running.
pub fn background_alive(pp: &PersistentProcess, now: i64) -> bool {
    is_background_work_alive(pp.background.as_ref(), now)
}

/// Since when the child counts as quiet: its last event, its last API retry, or
/// the moment a person last answered it.
pub fn quiet_since(pp: &PersistentProcess, session_key: &str, holds: &dyn HumanHold) -> i64 {
    pp.last_event_at
        .max(pp.last_api_retry.as_ref().map_or(0, |r| r.at))
        .max(holds.released_at(session_key).unwrap_or(0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn a_direct_child_is_written_to_stopped_and_awaited() {
        use std::process::Stdio;
        use tokio::io::AsyncReadExt;

        let child = tokio::process::Command::new("cat").stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        let (io, stdout, _) = DirectIo::new(child);
        io.write_stdin("hello\n", None);
        let mut echoed = [0u8; 6];
        stdout.unwrap().read_exact(&mut echoed).await.unwrap();
        assert_eq!(&echoed, b"hello\n");
        io.signal("SIGINT");
        io.exited(Duration::from_secs(5)).unwrap().await;
        // Ended by the signal: no exit code.
        assert_eq!(*io.exit_status().borrow(), Some(None));
        // Late calls on a gone child are ignored.
        io.kill();
        io.write_stdin("late", None);
    }

    #[test]
    fn a_replay_is_dated_by_the_last_write() {
        let mut pp = PersistentProcess::new("k", Arc::new(NoIo), SpawnMeta::default(), 0);
        let mut work = BackgroundWork::new();
        work.last_signal_at = 9_000;
        work.wake_queued_at = Some(9_000);
        pp.background = Some(work);
        date_replay(&mut pp, Some(1_000), Some(3));
        assert!(!background_alive(&pp, 62_000));
        assert_eq!(pp.background.unwrap().last_signal_at, 1_000);
    }
}
