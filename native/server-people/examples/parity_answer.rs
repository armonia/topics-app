//! Test driver for `tests/parity`: reads one request per line, prints what
//! [`topics_server_people::handle`] answers. Usage: `parity_answer <db>`.

use std::io::{BufRead, Write};

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_people::{handle, Env, Outcome, Request};

fn main() {
    let path = std::env::args().nth(1).expect("database path");
    let db = Connection::open(path).expect("database");
    let out = std::io::stdout();
    let mut out = out.lock();
    for line in std::io::stdin().lock().lines() {
        let asked: Value = serde_json::from_str(&line.expect("line")).expect("json");
        let text = |key: &str| asked[key].as_str();
        let request = Request {
            method: text("method").expect("method"),
            path: text("path").expect("path"),
            query: text("query"),
            device_id: text("device"),
            loopback: asked["loopback"] == true,
            cookie: text("cookie"),
        };
        let env = Env { account_url: text("accountUrl").map(str::to_string), now_ms: asked["now"].as_i64().expect("now"), github: None };
        let answered = match handle(&db, &env, &request) {
            Outcome::Answer(reply) => json!({
                "status": reply.status,
                "body": String::from_utf8_lossy(&reply.bytes()),
                "cache": reply.cache_control,
            }),
            Outcome::Delegate => json!({ "delegate": true }),
            Outcome::RefreshGitHub => json!({ "refreshGitHub": true }),
            Outcome::Failed => json!({ "failed": true }),
        };
        writeln!(out, "{answered}").expect("stdout");
    }
}
