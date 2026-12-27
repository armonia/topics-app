//! Line protocol for the parity tests: one `{"op", "args"}` per line in, one
//! `{"ok"}` or `{"error"}` per line out. Not a server.

use std::io::{BufRead, Write};

use serde_json::{json, Value};

fn main() -> std::io::Result<()> {
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let answer = match serde_json::from_str::<Value>(&line?) {
            Ok(message) => match topics_server_chat::driver::dispatch(message["op"].as_str().unwrap_or(""), &message["args"]) {
                Ok(value) => json!({ "ok": value }),
                Err(error) => json!({ "error": error }),
            },
            Err(error) => json!({ "error": error.to_string() }),
        };
        writeln!(out, "{}", topics_server_core::js::stringify(&answer))?;
        out.flush()?;
    }
    Ok(())
}
