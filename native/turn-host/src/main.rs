//! Rust turn host (card 735db2e7). Speaks the broker's pool protocol
//! (`server/ai-bridge-pool.mjs`, `detached-turn.ts`): tagged stdin/stdout lines,
//! `\x01kill`, `\x01exit <code>`, the journal. Runs turns for real (credential
//! and its OAuth renewal, streamed answer, tool rounds over the file tools,
//! compaction, retry, abort, kill, steer); what the loop does not port is
//! listed in `turn.rs`, and the server routes here only turns none of it can
//! touch.

mod auth;
mod bash;
mod cache;
mod guards;
#[cfg(test)]
mod guard_parity;
mod hooks;
mod images;
mod js_path;
mod js_text;
mod live_checkout;
mod compaction;
mod deferral;
mod delegation;
mod keychain;
mod mcp;
mod platform;
mod retry;
mod rm_floor;
mod rm_guard;
mod rm_opaque;
mod rm_proof;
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
mod web;
mod write_roots;

use serde_json::Value;
use std::collections::{HashMap, HashSet};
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

type Turns = Arc<Mutex<HashMap<String, mpsc::UnboundedSender<Control>>>>;

#[tokio::main(flavor = "current_thread")]
async fn main() {
    if !std::env::args().any(|a| a == "--pool") {
        eprintln!("[turn-host] only --pool is implemented");
        std::process::exit(2);
    }
    let client = reqwest::Client::builder().build().expect("http client");
    let turns: Turns = Arc::default();
    let killed: Arc<Mutex<HashSet<String>>> = Arc::default();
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
        let live = turns.lock().unwrap().get(id).cloned();
        if let Some(rest) = payload.strip_prefix(FRAME) {
            if rest == "kill" {
                if let Some(tx) = live {
                    killed.lock().unwrap().insert(id.to_string());
                    let _ = tx.send(Control::Abort("killed".into()));
                }
            }
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(payload) else {
            log(&format!("unparseable stdin line for {id}"));
            continue;
        };
        if let Some(tx) = live {
            match msg["t"].as_str() {
                Some("abort") => {
                    let cause = msg["cause"].as_str().unwrap_or("user").to_string();
                    let _ = tx.send(Control::Abort(cause));
                }
                Some("steer") if msg["item"]["id"].is_string() && msg["item"]["text"].is_string() => {
                    let _ = tx.send(Control::Steer(msg["item"].clone()));
                }
                Some("freeze") if msg["pid"].is_u64() => {
                    let _ = tx.send(Control::Freeze(msg["pid"].as_u64().unwrap_or(0)));
                }
                Some("thaw") if msg["pid"].is_u64() => {
                    let _ = tx.send(Control::Thaw(msg["pid"].as_u64().unwrap_or(0), msg["frozenMs"].as_f64().unwrap_or(0.0) as u64));
                }
                _ => {}
            }
            continue;
        }
        if killed.lock().unwrap().contains(id) {
            continue;
        }
        let (tx, rx) = mpsc::unbounded_channel();
        turns.lock().unwrap().insert(id.to_string(), tx);
        let (id, client, turns, killed) = (id.to_string(), client.clone(), turns.clone(), killed.clone());
        running.spawn(async move {
            let dropped = |id: &str| killed.lock().unwrap().contains(id);
            let mut emit = |ev: Value| {
                if !dropped(&id) {
                    write_line(&id, &ev.to_string());
                }
            };
            turn::run(&client, msg, rx, &mut emit).await;
            turns.lock().unwrap().remove(&id);
            if !dropped(&id) {
                write_line(&id, &format!("{FRAME}exit 0"));
            }
            killed.lock().unwrap().remove(&id);
        });
    }
    // The broker closed stdin: whatever still runs has no one to answer to.
    for tx in turns.lock().unwrap().values() {
        let _ = tx.send(Control::Abort("host-closed".into()));
    }
    let _ = tokio::time::timeout(std::time::Duration::from_secs(3), async { while running.join_next().await.is_some() {} }).await;
}
