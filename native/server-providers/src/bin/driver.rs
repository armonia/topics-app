//! Answers the parity tests: one `{"op","input"}` per line on stdin, one
//! `{"ok"}` or `{"err"}` per line on stdout. Not a server.

use std::io::{BufRead, Write};

use serde_json::{json, Value};
use topics_server_providers::{codex, core, muse, openai, registry};

#[tokio::main]
async fn main() {
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let request: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
        let op = request["op"].as_str().unwrap_or("").to_string();
        let input = request["input"].clone();
        let answer = match op.split('.').next().unwrap_or("") {
            "core" => core::drive(&op, input).await,
            "codex" => codex::drive(&op, input).await,
            "muse" => muse::drive(&op, input).await,
            "openai" => openai::drive(&op, input).await,
            "registry" => registry::drive(&op, input).await,
            _ => Err(format!("unknown op {op}")),
        };
        let reply = match answer {
            Ok(value) => json!({ "ok": value }),
            Err(error) => json!({ "err": error }),
        };
        if writeln!(stdout, "{}", topics_server_core::js::stringify(&reply)).and_then(|()| stdout.flush()).is_err() {
            break;
        }
    }
}
