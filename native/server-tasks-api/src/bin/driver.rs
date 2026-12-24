//! The crate over pipes, for `parity.test.ts`. Not a server: one JSON message a
//! line, every neighbour answered by whoever is on the other end.

use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_core::Db;
use topics_server_tasks_api::{Forward, Identity, PortError, Request, TasksApi};

fn read_line() -> Option<Value> {
    let mut line = String::new();
    match std::io::stdin().lock().read_line(&mut line) {
        Ok(n) if n > 0 => serde_json::from_str(&line).ok(),
        _ => None,
    }
}

fn say(message: &Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{message}");
    let _ = out.flush();
}

fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_string()
}

fn pairs(value: &Value) -> Vec<(String, String)> {
    value.as_array().into_iter().flatten().map(|p| (text(&p[0]), text(&p[1]))).collect()
}

fn main() {
    let Some(setup) = read_line() else { return };
    let db = Db::new(Some(text(&setup["db"]).into()), []);
    // One question and its answer at a time.
    let turn = Arc::new(Mutex::new(()));
    let call = move |name: &str, args: Vec<Value>| {
        let _turn = turn.lock().unwrap_or_else(|p| p.into_inner());
        say(&json!({ "call": name, "args": args }));
        let Some(answer) = read_line() else { return Err(PortError::new("the pipe closed")) };
        match answer.get("err") {
            None => Ok(answer["ok"].clone()),
            Some(e) => Err(PortError {
                name: text(&e["name"]),
                message: text(&e["message"]),
                code: e["code"].as_str().map(String::from),
                status: e["status"].as_u64().map(|s| s as u16),
            }),
        }
    };
    let api = TasksApi::new(Arc::new(Forward { call, db }));
    while let Some(message) = read_line() {
        let r = &message["request"];
        let request = Request {
            method: text(&r["method"]),
            path: text(&r["path"]),
            query: pairs(&r["query"]),
            headers: pairs(&r["headers"]),
            body: text(&r["body"]).into_bytes(),
            identity: r["identity"].as_object().map(|i| Identity { role: text(&i["role"]), device_id: i["deviceId"].as_str().map(String::from) }),
        };
        match api.handle(&request) {
            None => say(&json!({ "reply": null })),
            Some(outcome) => {
                for job in outcome.after {
                    job();
                }
                let reply = outcome.reply;
                say(&json!({ "reply": { "status": reply.status, "headers": reply.headers, "body": String::from_utf8_lossy(&reply.body) } }));
            }
        }
    }
}
