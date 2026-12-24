//! Drives the crate from the parity tests: one JSON request per line on stdin,
//! `{"area","op","args"}`, one JSON answer per line on stdout, `{"ok":..}` or
//! `{"error":message}`. It is not a server and it listens on nothing.

use std::io::{BufRead, Write};

use serde_json::{json, Value};
use topics_server_prompt::{agents, context, jsx, memory_gate, thread};

fn main() {
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines().map_while(Result::ok) {
        let request: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
        let op = request["op"].as_str().unwrap_or_default();
        let args = &request["args"];
        let answer = match request["area"].as_str().unwrap_or_default() {
            "context" => context::drive(op, args),
            "thread" => thread::drive(op, args),
            "memory_gate" => memory_gate::drive(op, args),
            "agents" => agents::drive(op, args),
            other => Err(format!("unknown area {other}")),
        };
        let answer = match answer {
            Ok(value) => json!({ "ok": value }),
            Err(error) => json!({ "error": error }),
        };
        if writeln!(stdout, "{}", jsx::stringify(&answer)).and_then(|_| stdout.flush()).is_err() {
            break;
        }
    }
}
