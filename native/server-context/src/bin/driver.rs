//! Test driver: the routes on the database and folders of a running server, one
//! JSON request per line on stdin, one answer per line on stdout
//! (`{"forward":true}` when Bun is to answer). `parity.test.ts` speaks to it.

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use topics_server_context::{slice, Host, Paths, Request, State};

struct Driver {
    paths: Paths,
    db: PathBuf,
    frames: Mutex<Vec<Value>>,
    snapshot: Mutex<Value>,
}

impl Driver {
    fn open(&self, flags: OpenFlags) -> Option<Connection> {
        let db = Connection::open_with_flags(&self.db, flags).ok()?;
        db.busy_timeout(Duration::from_secs(5)).ok()?;
        Some(db)
    }
}

impl Host for Driver {
    fn paths(&self) -> &Paths {
        &self.paths
    }
    fn read<T>(&self, run: impl FnOnce(&Connection) -> T) -> Option<T> {
        Some(run(&self.open(OpenFlags::SQLITE_OPEN_READ_ONLY)?))
    }
    fn write<T>(&self, run: impl FnOnce(&mut Connection) -> T) -> Option<T> {
        Some(run(&mut self.open(OpenFlags::SQLITE_OPEN_READ_WRITE)?))
    }
    fn publish(&self, frame: Value) {
        self.frames.lock().unwrap_or_else(|e| e.into_inner()).push(frame);
    }
    fn declared_windows(&self) -> HashMap<String, u64> {
        slice::declared_windows(&self.snapshot.lock().unwrap_or_else(|e| e.into_inner()))
    }
}

fn main() {
    let env = |name: &str| std::env::var(name).ok();
    let home = PathBuf::from(env("HOME").or_else(|| env("USERPROFILE")).unwrap_or_default());
    let data_dir = PathBuf::from(env("DATA_DIR").unwrap_or_default());
    let driver = Driver {
        db: data_dir.join("topics.db"),
        paths: Paths::resolve(home, data_dir, env),
        frames: Mutex::new(Vec::new()),
        snapshot: Mutex::new(Value::Null),
    };
    let state = State::default();
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let Ok(mut input) = serde_json::from_str::<Value>(&line) else {
            break;
        };
        *driver.snapshot.lock().unwrap_or_else(|e| e.into_inner()) = input["snapshot"].take();
        let text = |key: &str| input[key].as_str().unwrap_or("").to_string();
        let req = Request {
            method: text("method"),
            path: text("path"),
            query: text("query"),
            body: text("body").into_bytes(),
            guest: input["guest"] == json!(true),
        };
        let answer = state.handle(&driver, &req);
        let frames = std::mem::take(&mut *driver.frames.lock().unwrap_or_else(|e| e.into_inner()));
        let line = match answer {
            // The body as text: the order of its keys is part of the answer.
            Some(reply) => json!({ "status": reply.status, "body": reply.body.to_string(), "frames": frames }),
            None => json!({ "forward": true }),
        };
        if writeln!(out, "{line}").and_then(|()| out.flush()).is_err() {
            break;
        }
    }
}
