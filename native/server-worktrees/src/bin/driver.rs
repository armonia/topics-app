//! One JSON request per line (`{"fn": …, "args": …}`), one answer per line.
//! Used by the parity tests against Bun. Not a server.

use std::io::{BufRead, Write};

use serde_json::{json, Value};
use topics_server_worktrees::{branches, cleanup, git, lifecycle};

fn main() {
    let stdout = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let request: Value = serde_json::from_str(&line).unwrap_or_default();
        let name = request["fn"].as_str().unwrap_or_default();
        let args = &request["args"];
        let answer = [git::driver::call, branches::driver::call, lifecycle::driver::call, cleanup::driver::call]
            .iter()
            .find_map(|call| call(name, args))
            .unwrap_or_else(|| json!({ "unknown": name }));
        let mut out = stdout.lock();
        if writeln!(out, "{answer}").and_then(|()| out.flush()).is_err() {
            break;
        }
    }
}
