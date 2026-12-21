//! Rust turn host: PROTOCOL SHELL (card 735db2e7, first slice).
//!
//! Speaks the pool protocol of `server/providers/native/turn-host.ts` (tagged
//! stdin/stdout lines, `\x01kill`, `\x01exit <code>`, journal `start`/`end`).
//! It does NOT run the agent loop yet: every turn ends as the Bun host does
//! with no credential. It exists so the contract test
//! (`turn-host-contract.test.ts`) has a second target and the per-process
//! footprint floor can be measured. Not wired behind any flag.

use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::time::{SystemTime, UNIX_EPOCH};

const FRAME: char = '\u{1}';

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn emit(out: &mut impl Write, id: &str, payload: &str) {
    // One write per line, flushed: `end` must be out before `exit`.
    let _ = writeln!(out, "{id}\t{payload}");
    let _ = out.flush();
}

fn run_turn(out: &mut impl Write, id: &str, spec: &Value) {
    let model = spec.get("model").cloned().unwrap_or(Value::Null);
    emit(out, id, &json!({"e":"start","v":1,"pid":std::process::id(),"at":now_ms(),"model":model}).to_string());
    emit(out, id, &json!({"e":"error","msg":"nessuna credenziale Claude: fai `claude` → /login una volta, poi riprova"}).to_string());
    let history = spec.get("history").cloned().unwrap_or_else(|| json!([]));
    emit(out, id, &json!({"e":"end","history":history,"warm":{"model":model,"effort":null,"tools":[]}}).to_string());
    emit(out, id, &format!("{FRAME}exit 0"));
}

fn main() {
    if !std::env::args().any(|a| a == "--pool") {
        eprintln!("[turn-host] only --pool is implemented");
        std::process::exit(2);
    }
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let Some((id, payload)) = line.split_once('\t').filter(|(id, _)| !id.is_empty()) else {
            eprintln!("[turn-host] untagged stdin line in pool mode");
            continue;
        };
        if payload.starts_with(FRAME) {
            continue; // kill of a turn this shell does not hold
        }
        match serde_json::from_str::<Value>(payload) {
            Ok(spec) => run_turn(&mut out, id, &spec),
            Err(_) => eprintln!("[turn-host] unparseable stdin line for {id}"),
        }
    }
}
