//! Pooled hosts (`runtime/bridges/ai-bridge-pool.mjs`, protocol 5): several sessions
//! share one process, each line of its pipes tagged `<tag>\t<payload>`. A
//! payload starting with `\x01` is a frame of the pipe itself.

use std::time::Duration;

use base64::Engine;
use serde_json::{json, Value};

use super::process::{self, Proc};
use super::{Core, Event, Session, KILL_GRACE_MS};
use crate::bridge::platform::{self, SIGKILL, SIGTERM};
use crate::bridge::wire;

pub(super) struct Host {
    pub(super) id: u64,
    key: String,
    proc: Proc,
    alive: bool,
    ending: bool,
    served: u64,
    max: f64,
    lifetime: f64,
    /// Tag to session, in the order they arrived.
    tags: Vec<(String, u64)>,
    out: Vec<u8>,
    err: String,
    /// Timers of an earlier arming are told apart by this.
    idle_generation: u64,
}

impl Host {
    fn session(&self, tag: &str) -> Option<u64> {
        self.tags.iter().find(|(t, _)| t == tag).map(|(_, s)| *s)
    }
}

/// `Number(x) || fallback`, at least one.
fn limit(value: Option<&Value>, fallback: f64) -> f64 {
    let n = match value {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.trim().parse().unwrap_or(0.0),
        Some(Value::Bool(true)) => 1.0,
        _ => 0.0,
    };
    let n = if n == 0.0 || n.is_nan() { fallback } else { n };
    n.max(1.0)
}

impl Core {
    fn host_mut(&mut self, id: u64) -> Option<&mut Host> {
        self.hosts.iter_mut().find(|h| h.id == id)
    }

    /// Fill the fullest host that still takes a session: fewest processes.
    fn pick_host(&self, key: &str) -> Option<u64> {
        let mut best: Option<&Host> = None;
        for h in &self.hosts {
            if h.key != key || !h.alive || h.ending || h.served as f64 >= h.lifetime || h.tags.len() as f64 >= h.max {
                continue;
            }
            if best.is_none_or(|b| h.tags.len() > b.tags.len()) {
                best = Some(h);
            }
        }
        best.map(|h| h.id)
    }

    fn start_host(&mut self, msg: &Value, key: String) -> Result<u64, String> {
        let pool = &msg["pool"];
        let id = self.next_id();
        let proc = process::start(msg, &["--pool"], self.events.clone(), id, true)?;
        self.hosts.push(Host {
            id,
            key,
            proc,
            alive: true,
            ending: false,
            served: 0,
            max: limit(pool.get("max"), 5.0),
            lifetime: limit(pool.get("lifetime"), 40.0),
            tags: Vec::new(),
            out: Vec::new(),
            err: String::new(),
            idle_generation: 0,
        });
        Ok(id)
    }

    /// A pooled session: a slot on a host, a store of its own.
    pub(super) fn spawn_pooled(&mut self, msg: &Value, client: u64, mut session: Session) {
        let args = match msg.get("args") {
            Some(Value::Array(a)) => a.iter().map(|v| wire::js_string(Some(v))).collect::<Vec<_>>().join(" "),
            _ => String::new(),
        };
        let key = format!("{}|{}|{args}", wire::js_string(msg["pool"].get("key")), wire::js_string(msg.get("cliPath")));
        let host_id = match self.pick_host(&key) {
            Some(id) => id,
            None => match self.start_host(msg, key) {
                Ok(id) => id,
                Err(e) => {
                    let id = session.id.clone();
                    self.reply(client, msg, super::frame("error", &id, json!({ "error": format!("spawn failed: {e}") })));
                    return;
                }
            },
        };
        self.tag_seq += 1;
        let tag = format!("t{}", self.tag_seq);
        let session_key = self.next_id();
        let Some(host) = self.host_mut(host_id) else { return };
        host.idle_generation += 1;
        host.served += 1;
        host.tags.push((tag.clone(), session_key));
        session.pid = host.proc.pid;
        session.pooled = Some((host_id, tag));
        let id = session.id.clone();
        let pid = session.pid;
        self.insert(session_key, session);
        self.replay(session_key, client, 0);
        let mut extra = serde_json::Map::new();
        if let Some(pid) = pid {
            extra.insert("pid".into(), pid.into());
        }
        self.reply(client, msg, super::frame("spawned", &id, Value::Object(extra)));
    }

    pub(super) fn write_pooled(&mut self, host: u64, tag: &str, data: Option<&Value>) {
        let data = wire::js_string(data);
        let Some(host) = self.host_mut(host) else { return };
        for line in data.split('\n') {
            if !line.trim().is_empty() {
                host.proc.write(format!("{tag}\t{line}\n").into_bytes());
            }
        }
    }

    /// A pooled session killed while its turn runs: only that turn stops.
    pub(super) fn kill_pooled(&mut self, key: u64) {
        let Some(mut session) = self.sessions.remove(&key) else { return };
        let Some((host_id, tag)) = session.pooled.take() else { return };
        if session.alive {
            if let Some(host) = self.host_mut(host_id) {
                host.tags.retain(|(t, _)| *t != tag);
                host.proc.write(format!("{tag}\t\x01kill\n").into_bytes());
            }
        }
        session.store = None;
        let _ = std::fs::remove_file(&session.store_path);
        self.settle_host(host_id);
    }

    fn finish_pooled(&mut self, key: u64, code: Option<i32>) {
        let Some(session) = self.sessions.get_mut(&key) else { return };
        if !session.alive {
            return;
        }
        session.alive = false;
        session.exit_code = code;
        let exit = super::frame("exit", &session.id, json!({ "exitCode": code, "endOffset": session.end_offset }));
        let Some((host_id, tag)) = session.pooled.clone() else { return };
        if let Some(host) = self.host_mut(host_id) {
            host.tags.retain(|(t, _)| *t != tag);
        }
        self.broadcast(&exit);
        self.settle_host(host_id);
    }

    fn end_host(&mut self, id: u64) {
        let events = self.events.clone();
        let Some(host) = self.host_mut(id) else { return };
        if host.ending {
            return;
        }
        host.ending = true;
        host.idle_generation += 1;
        host.proc.close_stdin();
        process::after(Duration::from_millis(KILL_GRACE_MS + 3_000), events, Event::HostKill(id));
    }

    /// An empty host is kept briefly for the next turn; one that served its
    /// lifetime is ended at once, which bounds what a leak can grow to.
    fn settle_host(&mut self, id: u64) {
        let idle = self.config.pool_idle;
        let events = self.events.clone();
        let Some(host) = self.host_mut(id) else { return };
        if !host.alive || host.ending || !host.tags.is_empty() {
            return;
        }
        host.idle_generation += 1;
        if host.served as f64 >= host.lifetime {
            self.end_host(id);
            return;
        }
        process::after(idle, events, Event::HostIdle(id, host.idle_generation));
    }

    pub(super) fn host_idle(&mut self, id: u64, generation: u64) {
        if self.host_mut(id).is_some_and(|h| h.idle_generation == generation && h.tags.is_empty()) {
            self.end_host(id);
        }
    }

    pub(super) fn host_kill(&mut self, id: u64) {
        if let Some(host) = self.host_mut(id) {
            host.proc.signal(SIGKILL);
        }
    }

    pub(super) fn host_stdout(&mut self, id: u64, bytes: &[u8]) {
        let Some(host) = self.host_mut(id) else { return };
        host.out.extend_from_slice(bytes);
        let Some(end) = host.out.iter().rposition(|&b| b == b'\n') else { return };
        let whole: Vec<u8> = host.out.drain(..=end).collect();
        for line in whole.split_inclusive(|&b| b == b'\n') {
            self.route_line(id, line);
        }
    }

    fn route_line(&mut self, host_id: u64, line: &[u8]) {
        let Some(host) = self.host_mut(host_id) else { return };
        let Some(tab) = line.iter().position(|&b| b == b'\t').filter(|&t| t > 0) else {
            eprintln!("[AI Bridge] untagged line from a pooled host {}", host.proc.pid.map_or_else(|| "undefined".into(), |p| p.to_string()));
            return;
        };
        let (tag, payload) = line.split_at(tab);
        let payload = payload.get(1..).unwrap_or_default();
        // Latin-1, as Bun reads the tag.
        let tag: String = tag.iter().map(|&b| char::from(b)).collect();
        // Killed or finished: its late output has no reader.
        let Some(key) = host.session(&tag) else { return };
        if payload.first() == Some(&1) {
            let frame = String::from_utf8_lossy(payload);
            if let Some(rest) = frame.trim().strip_prefix("\x01exit") {
                self.finish_pooled(key, Some(rest.trim().parse::<f64>().ok().filter(|n| n.is_finite()).map_or(0, |n| n as i32)));
            }
            return;
        }
        self.emit(key, payload);
    }

    pub(super) fn host_stderr(&mut self, id: u64, bytes: &[u8]) {
        let base64 = base64::engine::general_purpose::STANDARD;
        let mut frames = Vec::new();
        {
            let sessions = &self.sessions;
            let Some(host) = self.hosts.iter_mut().find(|h| h.id == id) else { return };
            host.err.push_str(&String::from_utf8_lossy(bytes));
            while let Some(nl) = host.err.find('\n') {
                let line: String = host.err.drain(..=nl).collect();
                let split = line.split_once('\t').filter(|(tag, _)| !tag.is_empty());
                let owner = split.and_then(|(tag, rest)| Some((host.session(tag)?, rest)));
                let (targets, text): (Vec<u64>, &str) = match owner {
                    Some((key, rest)) => (vec![key], rest),
                    None => (host.tags.iter().map(|(_, s)| *s).collect(), &line),
                };
                let chunk = base64.encode(text.as_bytes());
                for key in targets {
                    if let Some(s) = sessions.get(&key) {
                        let frame = super::frame("stderr", &s.id, json!({ "chunk": chunk }));
                        frames.extend(s.attached.iter().map(|(sock, _)| (*sock, frame.clone())));
                    }
                }
            }
        }
        for (sock, frame) in frames {
            self.send(sock, &frame);
        }
    }

    pub(super) fn host_closed(&mut self, id: u64, code: Option<i32>) {
        let Some(at) = self.hosts.iter().position(|h| h.id == id) else { return };
        if let Some(host) = self.hosts.get_mut(at) {
            host.alive = false;
        }
        let sessions: Vec<u64> = self.hosts.get(at).map(|h| h.tags.iter().map(|(_, s)| *s).collect()).unwrap_or_default();
        for key in sessions {
            self.finish_pooled(key, code);
        }
        self.hosts.retain(|h| h.id != id);
    }

    pub(super) fn shutdown_hosts(&mut self) {
        for host in &mut self.hosts {
            if let Some(pid) = host.proc.pid {
                platform::signal_pid(pid, SIGTERM);
            }
        }
    }
}
