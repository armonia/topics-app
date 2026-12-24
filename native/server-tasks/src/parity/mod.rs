//! What the parity driver can call: `area.function` with JSON arguments. One
//! module per area, so each area adds its own names.

mod cards;
mod comments;
mod pure;
mod query;
mod runs;
mod status;
mod worktree;
mod write;

use std::collections::HashMap;
use std::sync::atomic::Ordering;

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use crate::api::{Result, TaskError, TaskService};
use crate::fake::FakePorts;

/// What an area answers: `None` when the name is not its own.
pub(crate) type Answer = Option<Result<Value>>;

pub(crate) fn to_value(value: impl serde::Serialize) -> Result<Value> {
    serde_json::to_value(value).map_err(|e| TaskError::new("driver", e.to_string()))
}

/// The connections and id counters of the databases asked about so far.
#[derive(Default)]
pub struct Session {
    open: HashMap<String, (Connection, usize)>,
}

impl Session {
    /// `{ db, fn, args, now?, answers? }` to `{ ok } | { err: { code, message } }`,
    /// plus `calls`.
    pub fn handle(&mut self, request: &Value) -> Value {
        let name = request["fn"].as_str().unwrap_or_default();
        let args = &request["args"];
        let ports = FakePorts { now: request["now"].as_str().unwrap_or_default().into(), answers: request["answers"].clone(), ..Default::default() };
        let answer = if let Some(rest) = name.strip_prefix("pure.") {
            pure::call(rest, args)
        } else {
            let path = request["db"].as_str().unwrap_or(":memory:").to_string();
            if !self.open.contains_key(&path) {
                let opened = Connection::open(&path).and_then(|db| {
                    db.pragma_update(None, "foreign_keys", true)?;
                    Ok(db)
                });
                match opened {
                    Ok(db) => {
                        self.open.insert(path.clone(), (db, 0));
                    }
                    Err(e) => return json!({ "err": { "code": "driver", "message": e.to_string() } }),
                }
            }
            let Some((db, ids)) = self.open.get_mut(&path) else {
                return json!({ "err": { "code": "driver", "message": "no database" } });
            };
            ports.ids.store(*ids, Ordering::SeqCst);
            let svc = TaskService::new(db, &ports);
            let (area, function) = name.split_once('.').unwrap_or((name, ""));
            let answer = match area {
                "query" => query::call(&svc, function, args),
                "comments" => comments::call(&svc, function, args),
                "write" => write::call(&svc, function, args),
                "status" => status::call(&svc, function, args),
                "worktree" => worktree::call(&svc, function, args),
                "cards" => cards::call(&svc, function, args),
                "runs" => runs::call(&svc, function, args),
                _ => None,
            };
            *ids = ports.ids.load(Ordering::SeqCst);
            answer
        };
        let calls = ports.calls.lock().unwrap_or_else(|p| p.into_inner()).clone();
        match answer {
            Some(Ok(value)) => json!({ "ok": value, "calls": calls }),
            Some(Err(e)) => json!({ "err": { "code": e.code, "message": e.message }, "calls": calls }),
            None => json!({ "err": { "code": "driver", "message": format!("unknown function {name}") } }),
        }
    }
}
