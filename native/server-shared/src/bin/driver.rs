//! Drives the library from a parity test: one JSON request per line on stdin
//! (`{"fn": "module.function", "args": [..]}`), one JSON answer per line on
//! stdout (`{"ok": ..}` or `{"error": "message"}`). It listens on nothing.

use std::io::{BufRead, Write};

use serde_json::{json, Value};

fn main() -> std::io::Result<()> {
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let request: Value = serde_json::from_str(&line?)?;
        let name = request["fn"].as_str().unwrap_or_default();
        let args = request["args"].as_array().map(Vec::as_slice).unwrap_or_default();
        let answer = match topics_server_shared::driver::call(name, args) {
            Ok(value) => json!({ "ok": value }),
            Err(message) => json!({ "error": message }),
        };
        writeln!(out, "{}", topics_server_core::js::stringify(&answer))?;
        out.flush()?;
    }
    Ok(())
}
