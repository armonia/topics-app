//! Reads one JSON request per line, answers one JSON line each (`parity/harness.ts`).

use std::io::{BufRead, Write};

use topics_server_core::js;

fn main() -> std::io::Result<()> {
    let mut session = topics_server_tasks::parity::Session::default();
    let out = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let request = serde_json::from_str(&line?).unwrap_or_default();
        let mut out = out.lock();
        writeln!(out, "{}", js::stringify(&session.handle(&request)))?;
        out.flush()?;
    }
    Ok(())
}
