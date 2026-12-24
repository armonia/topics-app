//! Drives the library from `parity.test.ts`: one `{"fn":"module.name","args":{..}}`
//! per line on stdin, one `{"ok":..}` or `{"err":".."}` per line on stdout. It
//! listens on nothing.
//!
//! A module adds its functions in ONE place: a file next to this one with
//! `pub async fn call(name, args) -> Answer`, and one arm in `route`.

use std::io::{BufRead, Write};

use serde_json::{json, Value};

mod flow;
mod helpers;
mod launch;
mod queue_claim;
mod resume;

/// `None` = no such function.
pub type Answer = Option<Result<Value, String>>;

async fn route(module: &str, name: &str, args: &Value) -> Answer {
    match module {
        "support" | "free" | "delegated" | "spend_cap" | "carryover" | "remote_node_empty" => helpers::call(module, name, args).await,
        "launch" => launch::call(name, args).await,
        "queue_claim" => queue_claim::call(name, args).await,
        "resume" => resume::call(name, args).await,
        "flow" => flow::call(name, args).await,
        _ => None,
    }
}

fn main() -> std::io::Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_time().build()?;
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let request: Value = serde_json::from_str(&line?).unwrap_or_default();
        let function = request["fn"].as_str().unwrap_or_default();
        let (module, name) = function.split_once('.').unwrap_or((function, ""));
        let reply = match runtime.block_on(route(module, name, &request["args"])) {
            Some(Ok(value)) => json!({ "ok": value }),
            Some(Err(error)) => json!({ "err": error }),
            None => json!({ "err": format!("unknown function: {function}") }),
        };
        writeln!(out, "{reply}")?;
        out.flush()?;
    }
    Ok(())
}
