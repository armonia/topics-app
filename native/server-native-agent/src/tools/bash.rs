//! `runCommand` and the `bash` arm of `executeTool` (`tools.ts`).
//!
//! Head plus tail of the output is kept while it arrives; its last part goes out
//! live. A timeout or a Stop kills the whole tree, and the answer goes out after
//! a grace even if no event arrives. It waits for the leader's exit, not for the
//! pipes to close: what the command leaves in the background holds them.

use crate::chat_procs;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde_json::{Map, Value};
use tokio::io::AsyncReadExt;
use tokio::sync::mpsc;
use tokio::time::Instant;
use topics_server_shared::server::freeze_cause::FreezeCause;

use super::bash_timeout::{resolve_bash_timeout_ms, BASH_TIMEOUT_HINT, DEFAULT_BASH_TIMEOUT_MS};
use super::{js, proc, ToolDeps};
use crate::api::{AbortSignal, OnOutput, ToolContext, ToolResult};
use crate::ports::NativeCommand;

const CANCELLED: &str = "[comando interrotto: il turno è stato annullato mentre girava]"; // allow-italian: text the model reads
const REFUSED: &str = "command refused: the signal guard is not wired, nothing was run";
pub const COMMAND_HEAD_CHARS: usize = 4_000;
pub const COMMAND_TAIL_CHARS: usize = 10_000;
const MAX_OUTPUT_CHARS: f64 = 30_000.0;
const LIVE_TAIL_BYTES: usize = 16 * 1024;
const LIVE_TAIL_EVERY: Duration = Duration::from_millis(250);
const DRAIN_AFTER_EXIT: Duration = Duration::from_millis(250);
const GRACE_AFTER_KILL: Duration = Duration::from_millis(2_000);

/// `createHeadTail`: the first and last part of a stream, counting what fell
/// out between them. UTF-16 units, as the lengths there.
pub struct HeadTail {
    head_chars: usize,
    tail_chars: usize,
    head: Vec<u16>,
    tail: Vec<u16>,
    dropped: usize,
}

impl Default for HeadTail {
    fn default() -> Self {
        Self::new(COMMAND_HEAD_CHARS, COMMAND_TAIL_CHARS)
    }
}

impl HeadTail {
    pub fn new(head_chars: usize, tail_chars: usize) -> Self {
        Self { head_chars, tail_chars, head: Vec::new(), tail: Vec::new(), dropped: 0 }
    }

    pub fn append(&mut self, s: &str) {
        let units: Vec<u16> = s.encode_utf16().collect();
        let mut rest = units.as_slice();
        if self.head.len() < self.head_chars {
            let part = js::head_units(rest, self.head_chars - self.head.len());
            self.head.extend_from_slice(part);
            rest = rest.get(part.len()..).unwrap_or_default();
        }
        self.tail.extend_from_slice(rest);
        if self.tail.len() > self.tail_chars * 2 {
            self.dropped += self.tail.len() - self.tail_chars;
            self.tail = js::tail_units(&self.tail, self.tail_chars).to_vec();
        }
    }

    pub fn text(&self) -> String {
        let mut tail = self.tail.as_slice();
        let mut gone = self.dropped;
        if tail.len() > self.tail_chars {
            gone += tail.len() - self.tail_chars;
            tail = js::tail_units(tail, self.tail_chars);
        }
        let head = String::from_utf16_lossy(&self.head);
        let tail = String::from_utf16_lossy(tail);
        if gone > 0 {
            format!("{head}\n\n[...troncato: {gone} caratteri nel mezzo, restano l'inizio e la fine]\n\n{tail}") // allow-italian: text the model reads
        } else {
            head + &tail
        }
    }
}

/// The last bytes of the output and when they are next due. Bytes, decoded only
/// when they go out, which also mends a character split across two reads.
struct LiveTail {
    bytes: Vec<u8>,
    sent_at: Instant,
    due: Option<Instant>,
}

impl LiveTail {
    fn append(&mut self, chunk: &[u8]) {
        self.bytes.extend_from_slice(chunk);
        if self.bytes.len() > LIVE_TAIL_BYTES {
            self.bytes.drain(..self.bytes.len() - LIVE_TAIL_BYTES);
            // Cut after the first newline when a line follows it. One line longer
            // than the buffer is kept from a whole character, not emptied.
            let line_start = self.bytes.iter().position(|b| *b == b'\n').filter(|i| i + 1 < self.bytes.len());
            let from = line_start.map_or(0, |i| i + 1);
            let split = self.bytes.iter().skip(from).take_while(|b| **b & 0xc0 == 0x80).count();
            self.bytes.drain(..from + split);
        }
        self.due.get_or_insert(self.sent_at + LIVE_TAIL_EVERY);
    }
}

/// A wait in the heavy line shorter than this is not shown.
const QUEUE_SHOWN_AFTER: Duration = Duration::from_secs(1);

/// The last line of a running tail while Topics holds the command (`heldLine`,
/// `shared/held-command.ts`): the row turns it into words (CHAT-TOOL-16).
fn held_line(state: &str, since: i64) -> String {
    format!("[topics: {state} since {since}]")
}

/// The viewer's problem, never the command's.
fn show(on_output: &OnOutput, text: &str) {
    let _ = catch_unwind(AssertUnwindSafe(|| on_output(text)));
}

pub(super) struct Ran {
    pub out: String,
    pub code: Option<i32>,
    pub cancelled: bool,
}

impl Ran {
    fn without_running(out: String, cancelled: bool) -> Ran {
        Ran { out, code: None, cancelled }
    }
}

/// Who runs the command: what the swap freezer and the heavy line need.
pub(super) struct Owner<'a> {
    pub session_key: Option<&'a str>,
    pub command: Option<&'a str>,
    pub kill_note: Option<&'a str>,
}

/// `missingCwd`: why `cwd` cannot be a working directory.
pub fn missing_cwd(cwd: &Path) -> Option<String> {
    let shown = cwd.display();
    match std::fs::metadata(cwd) {
        Ok(m) if m.is_dir() => None,
        Ok(_) => Some(format!("working directory is not a directory: {shown}")),
        Err(_) => Some(format!("working directory does not exist: {shown} (the session's folder was removed or moved; nothing was run)")),
    }
}

async fn pump(mut pipe: impl tokio::io::AsyncRead + Unpin, tx: mpsc::UnboundedSender<Vec<u8>>) {
    let mut buf = vec![0u8; 64 * 1024];
    // Read to the end also past the answer: closed earlier, it would kill what
    // the command left in the background at its next line.
    while let Ok(n) = pipe.read(&mut buf).await {
        if n == 0 {
            break;
        }
        let _ = tx.send(buf.get(..n).unwrap_or_default().to_vec());
    }
}

enum Freeze {
    Freeze,
    Thaw(u64, FreezeCause),
}

async fn sleep_until(at: Option<Instant>) {
    match at {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

async fn aborted(signal: Option<&AbortSignal>) {
    match signal {
        Some(signal) => signal.cancelled().await,
        None => std::future::pending().await,
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn run_command(
    deps: &ToolDeps,
    argv: Vec<String>,
    cwd: &Path,
    timeout_ms: u64,
    signal: Option<&AbortSignal>,
    owner: Owner<'_>,
    on_output: Option<&OnOutput>,
) -> Ran {
    let is_aborted = || signal.is_some_and(AbortSignal::aborted);
    if is_aborted() {
        return Ran::without_running(CANCELLED.into(), true);
    }
    // A missing cwd is named, not left to the spawn.
    if let Some(missing) = missing_cwd(cwd) {
        return Ran::without_running(missing, false);
    }
    // A heavy command stands in the machine-wide line first; dropped with the answer.
    let place = match owner.command.filter(|c| !c.is_empty()) {
        Some(command) => {
            let asked_at = topics_server_core::js::now_ms();
            let place = deps.heavy.acquire(command, signal.cloned());
            tokio::pin!(place);
            tokio::select! {
                got = &mut place => got,
                // The row reads «running» already: it says the command stands in line, until it starts.
                () = tokio::time::sleep(QUEUE_SHOWN_AFTER), if on_output.is_some() => {
                    if let Some(on_output) = on_output {
                        show(on_output, &held_line("queued", asked_at));
                    }
                    let got = place.await;
                    if let Some(on_output) = on_output {
                        show(on_output, "");
                    }
                    got
                }
            }
        }
        None => None,
    };
    if is_aborted() {
        return Ran::without_running(CANCELLED.into(), true);
    }
    let argv = proc::low_priority_argv(argv);
    let Some((program, args)) = argv.split_first() else { return Ran::without_running("empty command".into(), false) };
    let session = owner.session_key.filter(|s| !s.is_empty());
    let mut env = proc::agent_base_env();
    if let Some(session) = session {
        env.push(("TOPICS_SESSION_KEY".into(), session.to_string()));
        env.extend(deps.commands.build_env(session));
    }
    // A chat's command is marked, so what it leaves running is recorded as the chat's.
    let chat = session.filter(|_| owner.command.is_some()).map(|session| (session.to_string(), chat_procs::new_mark()));
    if let Some((session, mark)) = &chat {
        env.push((chat_procs::MARK_ENV.into(), mark.clone()));
        env.push(("TOPICS_SIGNAL_GUARD_OWNED".into(), deps.commands.owned_processes(session).join(" ")));
        env.push(("TOPICS_SIGNAL_GUARD_PROTECT".into(), std::process::id().to_string()));
    }
    let mut command = tokio::process::Command::new(program);
    command.args(args).current_dir(cwd).env_clear().envs(env);
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    proc::isolate(&mut command);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(e) => return Ran::without_running(e.to_string(), false),
    };
    // Windows has no argv to wrap: the shell is demoted once it is born.
    #[cfg(windows)]
    if let Some(pid) = child.id() {
        use topics_server_shared::server::low_priority;
        low_priority::lower_priority(i64::from(pid), low_priority::platform(), low_priority::knobs());
    }
    let tree = proc::Tree::of(&child);
    // Read now: the tree is given away before what stayed in its group is asked.
    let shell = tree.pid();

    // Both pipes feed one channel, so the output keeps its arrival order.
    let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();
    if let Some(out) = child.stdout.take() {
        tokio::spawn(pump(out, tx.clone()));
    }
    if let Some(err) = child.stderr.take() {
        tokio::spawn(pump(err, tx.clone()));
    }
    drop(tx);

    let (freeze_tx, mut freeze_rx) = mpsc::unbounded_channel::<Freeze>();
    let forget = session.map(|session| {
        let thaw_tx = freeze_tx.clone();
        let freeze_tx = freeze_tx.clone();
        deps.commands.register(NativeCommand {
            session_key: session.to_string(),
            pid: tree.pid(),
            command: owner.command.map_or_else(|| argv.join(" "), str::to_string),
            started_at: topics_server_core::js::now_ms(),
            on_freeze: Box::new(move || {
                let _ = freeze_tx.send(Freeze::Freeze);
            }),
            on_thaw: Box::new(move |frozen_ms, cause| {
                let _ = thaw_tx.send(Freeze::Thaw(frozen_ms, cause));
            }),
        })
    });

    let mut collected = HeadTail::default();
    let mut tail = LiveTail { bytes: Vec::new(), sent_at: Instant::now(), due: None };
    let mut held: Option<String> = None;
    let mut cancelled = false;
    let mut code = None;
    let mut exited = false;
    let mut streams_open = true;
    // The command's own deadline; paused while the swap freezer holds the tree.
    let mut left = Duration::from_millis(timeout_ms);
    let mut deadline = Some(Instant::now() + left);
    // Set once the command is dead or asked to die: the answer goes out at it.
    let mut finish_at = None;

    loop {
        tokio::select! {
            _ = sleep_until(tail.due), if on_output.is_some() => {
                tail.due = None;
                tail.sent_at = Instant::now();
                if let Some(on_output) = on_output {
                    let mut text = String::from_utf8_lossy(&tail.bytes).into_owned();
                    if let Some(line) = &held {
                        if !text.is_empty() && !text.ends_with('\n') {
                            text.push('\n');
                        }
                        text.push_str(line);
                    }
                    show(on_output, &text);
                }
            },
            chunk = rx.recv(), if streams_open => match chunk {
                Some(bytes) => {
                    collected.append(&String::from_utf8_lossy(&bytes));
                    if on_output.is_some() {
                        tail.append(&bytes);
                    }
                }
                None => {
                    streams_open = false;
                    if exited {
                        break;
                    }
                }
            },
            status = child.wait(), if !exited => {
                exited = true;
                code = status.ok().and_then(|s| s.code());
                if !streams_open {
                    break;
                }
                finish_at = Some(Instant::now() + DRAIN_AFTER_EXIT);
            },
            _ = sleep_until(deadline) => {
                deadline = None;
                tree.stop(deps.processes.as_ref());
                let note = owner.kill_note.map(|note| format!("\n{note}")).unwrap_or_default();
                collected.append(&format!("\n[comando ucciso dopo {timeout_ms}ms]{note}")); // allow-italian: text the model reads
                finish_at = Some(Instant::now() + GRACE_AFTER_KILL);
            },
            _ = aborted(signal), if !cancelled => {
                cancelled = true;
                deadline = None;
                tree.stop(deps.processes.as_ref());
                collected.append(&format!("\n{CANCELLED}"));
                finish_at = Some(Instant::now() + GRACE_AFTER_KILL);
            },
            Some(message) = freeze_rx.recv() => match message {
                Freeze::Freeze => {
                    held = Some(held_line("frozen", topics_server_core::js::now_ms()));
                    tail.due = Some(Instant::now());
                    if let Some(at) = deadline.take() {
                        left = at.saturating_duration_since(Instant::now());
                    }
                }
                Freeze::Thaw(frozen_ms, cause) => {
                    let seconds = (frozen_ms as f64 / 1000.0).round();
                    collected.append(&format!("\n[fermo {seconds} s: Topics lo ha congelato {}, poi e' ripreso]", cause.why())); // allow-italian: text the model reads
                    if finish_at.is_none() {
                        deadline = Some(Instant::now() + left);
                    }
                    held = None;
                    tail.due = Some(Instant::now());
                }
            },
            _ = sleep_until(finish_at), if finish_at.is_some() => break,
        }
    }
    if let Some(forget) = forget {
        forget();
    }
    tree.release();
    if !exited {
        // The signals under way end it; this reaps it.
        tokio::spawn(async move {
            let _ = child.wait().await;
        });
    }
    // How long it stood in line, and why, is part of what it answers.
    let out = match place.as_deref().and_then(|p| p.note()) {
        Some(note) => format!("{note}\n{}", collected.text()),
        None => collected.text(),
    };
    if let Some((session, mark)) = chat {
        let server = std::process::id();
        let declared = owner.command.is_some_and(|command| command.contains("TOPICS_KEEP=1"));
        let left = tokio::task::spawn_blocking(move || chat_procs::left_behind(&mark, server, shell, declared)).await.unwrap_or_default();
        if !left.is_empty() {
            deps.commands.record_processes(&session, &left);
        }
    }
    Ran { out, code, cancelled }
}

pub(super) async fn bash(deps: &ToolDeps, input: &Map<String, Value>, ctx: &ToolContext) -> Result<ToolResult, String> {
    let workspace = topics_server_core::paths::resolve(&ctx.workspace);
    let cwd = if js::truthy(input.get("cwd")) {
        super::safe_path(&ctx.workspace, &js::string(input.get("cwd")))?
    } else {
        workspace.clone()
    };
    let command = js::string(input.get("command"));
    let Some(guarded) = deps.guards.guarded_command(&command, &workspace) else { return Ok(ToolResult::error(REFUSED)) };
    let argv = vec![proc::bash_program().to_string_lossy().into_owned(), "-lc".into(), guarded];
    let timeout = resolve_bash_timeout_ms(input.get("timeout"), ctx.bash_timeout_ms.unwrap_or(DEFAULT_BASH_TIMEOUT_MS));
    let owner = Owner { session_key: ctx.session_key.as_deref(), command: Some(&command), kill_note: Some(BASH_TIMEOUT_HINT) };
    let ran = run_command(deps, argv, &cwd, timeout, ctx.signal.as_ref(), owner, ctx.on_output.as_ref()).await;
    let trimmed = js::trim(&ran.out);
    let body = js::truncate(if trimmed.is_empty() { "(nessun output)" } else { trimmed }, MAX_OUTPUT_CHARS); // allow-italian: text the model reads
    // Cancelled is not failed: `[exit null]` would send the model after a fault that never was.
    Ok(if ran.cancelled {
        ToolResult::error(body)
    } else {
        match ran.code {
            Some(0) => ToolResult::ok(body),
            Some(n) => ToolResult::error(format!("[exit {n}]\n{body}")),
            None => ToolResult::error(format!("[exit null]\n{body}")),
        }
    })
}
