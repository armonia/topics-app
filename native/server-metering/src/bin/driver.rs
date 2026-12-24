//! Answers the parity tests: one JSON request per line `{"op", "args"}`, one
//! JSON answer per line. Not a server.

use std::io::{BufRead, Write};

use serde_json::{json, Value};
use topics_server_metering as metering;

fn main() {
    let input = std::io::stdin().lock();
    let mut output = std::io::stdout().lock();
    for line in input.lines() {
        let Ok(line) = line else { break };
        let answer = match serde_json::from_str::<Value>(&line) {
            Ok(request) => {
                let op = request["op"].as_str().unwrap_or("");
                let args = &request["args"];
                metering::money::driver::call(op, args)
                    .or_else(|| metering::schedule::driver::call(op, args))
                    .or_else(|| metering::machine::driver::call(op, args))
                    .or_else(|| metering::review::driver::call(op, args))
                    .map_or_else(|| json!({ "unknown": op }), |value| json!({ "ok": value }))
            }
            Err(error) => json!({ "invalid": error.to_string() }),
        };
        let text = topics_server_core::js::stringify(&answer);
        if writeln!(output, "{text}").and_then(|()| output.flush()).is_err() {
            break;
        }
    }
}
