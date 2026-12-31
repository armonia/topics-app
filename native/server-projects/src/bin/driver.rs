//! Test driver of the library: one JSON request per line on stdin, one JSON
//! answer per line on stdout (`null` = the request is Bun's). Used by
//! `parity.test.ts`; the Rust server calls the library itself.

use std::io::{BufRead, Write};
use std::path::PathBuf;

use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use topics_server_projects::{handle, Env, Request};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [database, home, topics_home, state_dir] = args.as_slice() else {
        eprintln!("usage: driver <database> <home> <topics home> <state dir>");
        std::process::exit(2);
    };
    let env = Env {
        home: PathBuf::from(home),
        topics_home: PathBuf::from(topics_home),
        worktrees_dir: std::env::var("TOPICS_WORKTREES_DIR").ok(),
        state_dir: PathBuf::from(state_dir),
    };
    let stdout = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let asked: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
        let text = |key: &str| asked.get(key).and_then(Value::as_str).unwrap_or_default();
        let answer = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY).ok().and_then(|db| {
            let request = Request {
                method: text("method"),
                path: text("path"),
                query: text("query"),
                body: text("body").as_bytes(),
                device_id: asked.get("device_id").and_then(Value::as_str),
            };
            handle(&env, &db, &request)
        });
        let answer = answer.map_or(Value::Null, |r| json!({ "status": r.status, "body": r.body, "refusal": r.refusal }));
        let mut out = stdout.lock();
        if writeln!(out, "{answer}").and_then(|()| out.flush()).is_err() {
            break;
        }
    }
}
