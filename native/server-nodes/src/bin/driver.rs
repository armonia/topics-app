//! Talks to `parity.test.ts`: one request per line on stdin, one answer per line
//! on stdout (`null` when the request is Bun's). Not a server.

use std::io::{BufRead, Write};
use std::path::PathBuf;

use base64::Engine;
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use topics_server_nodes::{handle, Body, Env, Identity, Request};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args_os().skip(1).map(PathBuf::from);
    let (Some(db), Some(state_dir)) = (args.next(), args.next()) else { return Err("usage: driver <db> <state dir>".into()) };
    let db = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(std::time::Duration::from_secs(10))?;
    let env = Env::from_process(state_dir);
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let asked: Value = serde_json::from_str(&line?)?;
        let text = |v: &Value| v.as_str().map(str::to_string);
        let identity = Identity {
            owner: asked["identity"]["owner"].as_bool().unwrap_or(false),
            device_id: text(&asked["identity"]["deviceId"]),
            delegated_authorization_id: text(&asked["identity"]["delegated"]),
        };
        let header = |name: &str| text(&asked["headers"][name]);
        let request = Request {
            method: asked["method"].as_str().unwrap_or(""),
            pathname: asked["pathname"].as_str().unwrap_or(""),
            query: asked["query"].as_str(),
            header: &header,
            identity: &identity,
        };
        let reply = match handle(&db, &env, &request) {
            None => Value::Null,
            Some(answer) => {
                let body = match answer.body {
                    Body::Json(value) => serde_json::to_vec(&value)?,
                    Body::File(path) => std::fs::read(path)?,
                    Body::Git(args) => std::process::Command::new("git").args(args).output()?.stdout,
                    Body::Text(text) => text.into_bytes(),
                };
                let headers: serde_json::Map<String, Value> = answer.headers.into_iter().map(|(k, v)| (k.into(), json!(v))).collect();
                json!({ "status": answer.status, "headers": headers, "body": base64::engine::general_purpose::STANDARD.encode(body) })
            }
        };
        writeln!(out, "{reply}")?;
        out.flush()?;
    }
    Ok(())
}
