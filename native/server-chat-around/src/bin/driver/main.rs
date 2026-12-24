//! Drives the library from the parity tests: one JSON request per line on stdin
//! (`{"g": group, "fn": name, "args": [..]}`), one answer per line on stdout
//! (`{"ok": value}` or `{"err": message}`). It listens on nothing.

use std::io::{BufRead, Write};

use serde_json::{json, Value};

mod context;
mod goals;
mod results;
mod routes;
mod runtime;

fn main() -> std::io::Result<()> {
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let request: Value = serde_json::from_str(&line?).unwrap_or(Value::Null);
        let name = request["fn"].as_str().unwrap_or_default();
        let args = request["args"].as_array().cloned().unwrap_or_default();
        let answer = match request["g"].as_str().unwrap_or_default() {
            "goals" => goals::call(name, &args),
            "results" => results::call(name, &args),
            "routes" => routes::call(name, &args),
            "runtime" => runtime::call(name, &args),
            "context" => context::call(name, &args),
            other => Err(format!("unknown group {other}")),
        };
        let reply = match answer {
            Ok(value) => json!({ "ok": value }),
            Err(message) => json!({ "err": message }),
        };
        writeln!(out, "{}", topics_server_core::js::stringify(&reply))?;
        out.flush()?;
    }
    Ok(())
}
