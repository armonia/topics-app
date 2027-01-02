//! Rust turn host (card 735db2e7). With `--pool` it speaks the broker's pool
//! protocol (`runtime/bridges/ai-bridge-pool.mjs`, `detached-turn.ts`): tagged
//! stdin/stdout lines, `\x01kill`, `\x01exit <code>`, the journal. Without it,
//! one turn per process (a broker with no pool). Every native turn of the server
//! runs here (`turn-host-binary.ts`); its contract is `turn-host-contract.test.ts`.

mod outbound_client;
mod auth;
mod bash;
mod cache;
mod chat_procs;
#[cfg(unix)]
mod forced_stop;
mod command_text;
mod find_guard;
mod git_guard;
mod guards;
mod heavy;
#[cfg(test)]
mod guard_parity;
mod hooks;
mod images;
mod js_path;
mod js_text;
mod json_text;
mod live_checkout;
#[cfg(test)]
mod live_checkout_tests;
mod compaction;
mod deferral;
mod delegation;
mod engine;
mod estimate;
mod folder_guard;
mod keychain;
mod mcp;
mod moved_paths;
mod partial_args;
mod protected_path;
mod permit;
mod platform;
mod push_guard;
mod retry;
mod rm_effects;
mod rm_find;
mod rm_floor;
mod rm_guard;
mod rm_opaque;
mod rm_proof;
mod rm_shell;
mod rm_stdin;
mod rm_targets;
mod round;
mod search;
mod shell_compound;
mod shell_lexer;
mod shell_parser;
mod shell_scan;
mod shell_tokens;
mod shell_word;
mod sse;
mod thinking;
mod tools;
mod turn;
mod usage;
mod user_words;
mod web;
mod windows_shells;
mod worktree_add;
mod write_roots;

use futures_util::FutureExt;
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Write;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::mpsc;
use turn::Control;

const FRAME: char = '\u{1}';

/// One synchronous, flushed line: `end` must be out before `exit`.
fn write_line(id: &str, payload: &str) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{id}\t{payload}");
    let _ = out.flush();
}

fn log(msg: &str) {
    eprintln!("[turn-host {}] {msg}", std::process::id());
}

/// The journal of a turn whose spec cannot be read. No history in `end`: the server keeps its own.
fn unreadable_spec(e: &serde_json::Error) -> [Value; 2] {
    [serde_json::json!({"e":"error","msg":format!("turn host failed: unreadable spec: {e}")}), serde_json::json!({"e":"end"})]
}

/// The journal of a Stop that came with no turn under its id: its spec was lost
/// on the way. Taken for a spec, it opened a turn with no model on the API.
fn stopped_before_the_spec(cause: &str) -> [Value; 2] {
    [serde_json::json!({"e":"aborted","m":{"result":"","turnEnd":{"end":"cancelled","cause":cause}}}), serde_json::json!({"e":"end"})]
}

/// A lock whose holder crashed is still good: what these guard is replaced whole, never half written.
pub fn lock<T: ?Sized>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// One turn to its `end` line, also when it crashes: `Err` is what closes its
/// journal then, the error and an `end` with no history, so the server keeps its own.
async fn guarded(turn: impl std::future::Future<Output = ()>) -> Result<(), [Value; 2]> {
    let crash = match std::panic::AssertUnwindSafe(turn).catch_unwind().await {
        Ok(()) => return Ok(()),
        Err(crash) => crash,
    };
    let why = crash.downcast_ref::<String>().cloned().or_else(|| crash.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_else(|| "unknown crash".into());
    Err([serde_json::json!({"e":"error","msg":format!("turn host failed: {why}")}), serde_json::json!({"e":"end"})])
}

/// A control line the server sends to a running turn; `None` for anything else.
fn control_of(msg: &Value) -> Option<Control> {
    let pid = || msg["pid"].as_u64();
    match msg["t"].as_str()? {
        "abort" => Some(Control::Abort(msg["cause"].as_str().unwrap_or("user").to_string())),
        "steer" if msg["item"]["id"].is_string() && msg["item"]["text"].is_string() => Some(Control::Steer(msg["item"].clone())),
        "freeze" => Some(Control::Freeze(pid()?)),
        "thaw" => Some(Control::Thaw(pid()?, msg["frozenMs"].as_f64().unwrap_or(0.0) as u64, msg["why"].as_str().unwrap_or_default().to_string())),
        _ => None,
    }
}

/// One turn in a process of its own, as a broker with no pool starts it: the
/// spec is the first stdin line, controls follow, the journal goes out
/// untagged, and the process exits when the turn is over. Stdin closing after
/// the spec leaves the turn running.
async fn run_single() -> ! {
    let print = |payload: &str| {
        let mut out = std::io::stdout().lock();
        let _ = writeln!(out, "{payload}");
        let _ = out.flush();
    };
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let spec = loop {
        let Ok(Some(line)) = lines.next_line().await else {
            print(&serde_json::json!({"e":"error","msg":"turn host failed: stdin closed before the spec"}).to_string());
            std::process::exit(1);
        };
        if line.trim().is_empty() {
            continue;
        }
        match json_text::parse(&line) {
            Ok(msg) if msg["t"].is_string() => {
                if let Some(Control::Abort(cause)) = control_of(&msg) {
                    stopped_before_the_spec(&cause).iter().for_each(|ev| print(&ev.to_string()));
                    std::process::exit(0);
                }
            }
            Ok(spec) => break spec,
            Err(e) => {
                unreadable_spec(&e).iter().for_each(|ev| print(&ev.to_string()));
                std::process::exit(1);
            }
        }
    };
    let client = reqwest::Client::builder().build().expect("http client");
    let (tx, rx) = mpsc::unbounded_channel();
    let journal: usage::Journal = Arc::new(move |ev| print(&ev.to_string()));
    let turn = guarded(turn::run(&client, spec, rx, journal));
    tokio::pin!(turn);
    let mut open = true;
    loop {
        tokio::select! {
            ended = &mut turn => {
                if let Err(closing) = ended {
                    closing.iter().for_each(|ev| print(&ev.to_string()));
                    std::process::exit(1);
                }
                break;
            }
            line = lines.next_line(), if open => match line {
                Ok(Some(line)) => {
                    if let Some(control) = json_text::parse(&line).ok().as_ref().and_then(control_of) {
                        let _ = tx.send(control);
                    }
                }
                _ => open = false,
            },
        }
    }
    // Exit here: the pending stdin read would otherwise hold the runtime open.
    std::process::exit(0);
}

type Turns = Arc<Mutex<HashMap<String, mpsc::UnboundedSender<Control>>>>;

/// Far more turns than one host is ever given (its lifetime is 40), so a resend always finds its tag.
const SERVED_TAGS_KEPT: usize = 1_000;

fn remember(served: &mut VecDeque<String>, id: &str) {
    if served.len() == SERVED_TAGS_KEPT {
        served.pop_front();
    }
    served.push_back(id.to_string());
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    // Not a turn: the two commands the server and the worktree hook run (src/worktree_add.rs).
    let argv: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
    match argv.first().and_then(|a| a.to_str()) {
        Some("--features") => {
            println!("worktree-add");
            return;
        }
        Some("--worktree-add") => std::process::exit(worktree_add::run(&argv[1..])),
        _ => {}
    }
    if !std::env::args().any(|a| a == "--pool") {
        run_single().await;
    }
    let client = reqwest::Client::builder().build().expect("http client");
    let turns: Turns = Arc::default();
    let killed: Arc<Mutex<HashSet<String>>> = Arc::default();
    // The broker never gives a tag twice: a spec under one already served is a resend
    // that crossed the turn's end, and running it would do the work again.
    let mut served: VecDeque<String> = VecDeque::new();
    let mut running = tokio::task::JoinSet::new();
    let mut lines = BufReader::new(tokio::io::stdin()).lines();

    while let Ok(Some(line)) = lines.next_line().await {
        if line.trim().is_empty() {
            continue;
        }
        let Some((id, payload)) = line.split_once('\t').filter(|(id, _)| !id.is_empty()) else {
            log("untagged stdin line in pool mode");
            continue;
        };
        let live = lock(&turns).get(id).cloned();
        if let Some(rest) = payload.strip_prefix(FRAME) {
            if rest == "kill" {
                if let Some(tx) = live {
                    lock(&killed).insert(id.to_string());
                    let _ = tx.send(Control::Abort("killed".into()));
                }
            }
            continue;
        }
        let msg = match json_text::parse(payload) {
            Ok(msg) => msg,
            Err(e) => {
                log(&format!("unparseable stdin line for {id}"));
                // With no turn under this id the line was a spec: without an answer its chat would wait for ever.
                if live.is_none() && !lock(&killed).contains(id) {
                    unreadable_spec(&e).iter().for_each(|ev| write_line(id, &ev.to_string()));
                    write_line(id, &format!("{FRAME}exit 0"));
                }
                continue;
            }
        };
        if let Some(tx) = live {
            if let Some(control) = control_of(&msg) {
                let _ = tx.send(control);
            }
            continue;
        }
        if served.iter().any(|tag| tag == id) || lock(&killed).contains(id) {
            continue;
        }
        // A control line is never a spec.
        if msg["t"].is_string() {
            if let Some(Control::Abort(cause)) = control_of(&msg) {
                remember(&mut served, id);
                stopped_before_the_spec(&cause).iter().for_each(|ev| write_line(id, &ev.to_string()));
                write_line(id, &format!("{FRAME}exit 0"));
            }
            continue;
        }
        remember(&mut served, id);
        let (tx, rx) = mpsc::unbounded_channel();
        lock(&turns).insert(id.to_string(), tx);
        let (id, client, turns, killed) = (id.to_string(), client.clone(), turns.clone(), killed.clone());
        running.spawn(async move {
            let journal: usage::Journal = {
                let (id, killed) = (id.clone(), killed.clone());
                Arc::new(move |ev| {
                    if !lock(&killed).contains(&id) {
                        write_line(&id, &ev.to_string());
                    }
                })
            };
            if let Err(closing) = guarded(turn::run(&client, msg, rx, journal.clone())).await {
                closing.iter().for_each(|ev| journal(ev));
            }
            lock(&turns).remove(&id);
            if !lock(&killed).contains(&id) {
                write_line(&id, &format!("{FRAME}exit 0"));
            }
            lock(&killed).remove(&id);
        });
    }
    // The broker closed stdin: whatever still runs has no one to answer to.
    for tx in lock(&turns).values() {
        let _ = tx.send(Control::Abort("host-closed".into()));
    }
    let _ = tokio::time::timeout(std::time::Duration::from_secs(3), async { while running.join_next().await.is_some() {} }).await;
}
