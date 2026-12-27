//! Drives the library from a test: one JSON request per line on stdin, one JSON
//! answer per line on stdout. It is not a server and it listens on nothing.
//!
//! Line: `{"env":{..},"home":..,"db":..|null,"method":..,"path":..,"query":..,"body":..}`,
//! or `{"script":[..]}`: steps of the heavy-slot broker on a machine the script describes.

use std::io::{BufRead, Write};
use std::path::PathBuf;

use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use topics_server_machine::heavy_slot::{Broker, Machine, Pressure};
use topics_server_machine::slice::{self, Body, Request, State};
use topics_server_machine::Env;

#[derive(Default)]
struct Scripted {
    now: i64,
    pressure: Pressure,
    dead: Vec<i64>,
}

impl Machine for Scripted {
    fn now(&self) -> i64 {
        self.now
    }
    fn pressure(&mut self) -> Pressure {
        self.pressure
    }
    fn alive(&self, pid: i64) -> bool {
        !self.dead.contains(&pid)
    }
}

/// Plays one script and answers every step.
fn play(steps: &[Value]) -> Value {
    // The machine is shared with the broker through the step it is on.
    let current = std::sync::Arc::new(std::sync::Mutex::new(Scripted::default()));
    struct Shared(std::sync::Arc<std::sync::Mutex<Scripted>>);
    impl Machine for Shared {
        fn now(&self) -> i64 {
            self.0.lock().map_or(0, |m| m.now())
        }
        fn pressure(&mut self) -> Pressure {
            self.0.lock().map_or_else(|_| Pressure::default(), |mut m| m.pressure())
        }
        fn alive(&self, pid: i64) -> bool {
            self.0.lock().is_ok_and(|m| m.alive(pid))
        }
    }
    let mut broker = Broker::new(Shared(current.clone()), 4);
    let answers = steps.iter().map(|step| {
        if let Ok(mut m) = current.lock() {
            m.now = step["now"].as_i64().unwrap_or(m.now);
            m.pressure = Pressure { available_mem_gb: step["mem"].as_f64(), cpu_pct: step["cpu"].as_f64(), load_per_core: step["load"].as_f64() };
            m.dead = step["dead"].as_array().into_iter().flatten().filter_map(Value::as_i64).collect();
        }
        let id = step["id"].as_str();
        match step["op"].as_str() {
            Some("request") => broker.request(step["label"].as_str().unwrap_or_default(), step["pid"].as_i64(), id).json(),
            Some("renew") => Value::from(broker.renew(id.unwrap_or_default())),
            Some("release") => Value::from(broker.release(id.unwrap_or_default())),
            _ => broker.status(),
        }
    });
    Value::Array(answers.collect())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let state = State::default();
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let line: Value = serde_json::from_str(&line?)?;
        if let Some(steps) = line["script"].as_array() {
            writeln!(out, "{}", play(steps))?;
            out.flush()?;
            continue;
        }
        let env = Env {
            vars: line["env"].as_object().into_iter().flatten().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_owned()))).collect(),
            user_home: PathBuf::from(line["home"].as_str().unwrap_or_default()),
        };
        let text = |k: &str| line[k].as_str().unwrap_or_default();
        let reply = slice::claim(text("method"), text("path")).map(|route| {
            let db = line["db"].as_str().and_then(|p| Connection::open_with_flags(p, OpenFlags::SQLITE_OPEN_READ_ONLY).ok());
            let request = Request { query: text("query"), body: text("body").as_bytes() };
            slice::answer(&state, &env, route, &request, &|run| {
                if let Some(db) = &db {
                    run(db)
                }
            })
        });
        let answer = reply.map_or(Value::Null, |r| {
            let (content_type, body) = match r.body {
                Body::Json(value) => ("application/json", value.to_string()),
                Body::Csv(text) => ("text/csv; charset=utf-8", text),
            };
            json!({ "status": r.status, "contentType": content_type, "body": body })
        });
        writeln!(out, "{answer}")?;
        out.flush()?;
    }
    Ok(())
}
