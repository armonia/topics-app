//! Parity driver: one JSON request per line `{"op":"area.name","input":…}`, one
//! JSON answer per line `{"ok":…}` or `{"err":"…"}`. Not a server.

use std::io::{BufRead, Write};

use serde_json::{json, Value};
use topics_server_attention::{attention, inbox, notify, post};

fn main() {
    let stdout = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let request: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
        let op = request["op"].as_str().unwrap_or("");
        let (area, name) = op.split_once('.').unwrap_or((op, ""));
        let input = &request["input"];
        let answer = match area {
            "attention" => attention::drive(name, input),
            "notify" => notify::drive(name, input),
            "inbox" => inbox::drive(name, input),
            "post" => post::drive(name, input),
            _ => Err(format!("unknown area {area}")),
        };
        let answer = match answer {
            Ok(value) => json!({ "ok": value }),
            Err(message) => json!({ "err": message }),
        };
        let mut out = stdout.lock();
        if writeln!(out, "{}", topics_server_core::js::stringify(&answer)).and_then(|()| out.flush()).is_err() {
            break;
        }
    }
}
