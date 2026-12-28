//! The detached daemon (`server/ai-bridge.mjs`): it owns the CLI children so a
//! turn outlives the server, and keeps each child's stdout in an append-only,
//! offset-addressed store a client replays from.
//!
//! All state lives in one loop on one thread, as in Bun: no frame of a child can
//! land between a replay and the attach that follows it.

mod pool;
mod process;
mod startup;

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::Engine;
use serde_json::{json, Map, Value};
use tokio::sync::mpsc::UnboundedSender;
use topics_server_core::js;

use super::platform::{self, SIGINT, SIGKILL, SIGTERM};
use super::wire;
use process::Proc;

pub use startup::run;

/// What this daemon's frames carry, see `PROTOCOL` in ai-bridge.mjs.
pub const PROTOCOL: u32 = 5;
const MAX_STORE_BYTES: u64 = 64 * 1024 * 1024;
const KILL_GRACE_MS: u64 = 3_000;
const RETENTION: Duration = Duration::from_secs(6 * 60 * 60);

struct Config {
    store_dir: PathBuf,
    replay_slice: u64,
    pool_idle: Duration,
}

pub(crate) enum Event {
    Connected(u64, UnboundedSender<Vec<u8>>),
    Line(u64, Vec<u8>),
    Disconnected(u64),
    Out(u64, Vec<u8>),
    Err(u64, Vec<u8>),
    Closed(u64, Option<i32>),
    KillTimeout(u64),
    HostOut(u64, Vec<u8>),
    HostErr(u64, Vec<u8>),
    HostClosed(u64, Option<i32>),
    HostIdle(u64, u64),
    HostKill(u64),
    Shutdown(&'static str),
    Sweep,
    Monitor,
    IdleCheck,
}

struct Session {
    /// As the client sent it; `None` when it sent none.
    id: Option<Value>,
    proc: Option<Proc>,
    /// Host and tag of a pooled session.
    pooled: Option<(u64, String)>,
    pid: Option<u32>,
    alive: bool,
    exit_code: Option<i32>,
    created_at: i64,
    store_path: PathBuf,
    /// `None` once closed: later output is dropped.
    store: Option<File>,
    end_offset: u64,
    /// Sockets wanting live frames, with what each already got.
    attached: Vec<(u64, u64)>,
    last_data_at: Option<i64>,
    mid_line: bool,
    pending_marks: Vec<Vec<u8>>,
    killing: bool,
}

struct Client {
    tx: UnboundedSender<Vec<u8>>,
    connected_at: i64,
    /// The pid its pings carry: who the orphan monitor may adopt.
    server_pid: Option<i64>,
}

struct Core {
    config: Config,
    events: UnboundedSender<Event>,
    /// Every session with something left to do, the dying ones included.
    sessions: HashMap<u64, Session>,
    /// Id key to session, in the order `list` answers.
    by_id: Vec<(String, u64)>,
    clients: HashMap<u64, Client>,
    hosts: Vec<pool::Host>,
    tag_seq: u64,
    seq: u64,
}

/// `{type, id, ...extra}`, without `id` when there is none.
fn frame(kind: &str, id: &Option<Value>, extra: Value) -> Value {
    let mut map = Map::new();
    map.insert("type".into(), kind.into());
    if let Some(id) = id {
        map.insert("id".into(), id.clone());
    }
    if let Value::Object(extra) = extra {
        map.extend(extra);
    }
    Value::Object(map)
}

fn id_key(id: Option<&Value>) -> String {
    id.map(js::stringify).unwrap_or_default()
}

/// `value | 0` of `msg.fromOffset || 0`.
fn to_int32(value: Option<&Value>) -> i32 {
    let n = match value {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.trim().parse().unwrap_or(0.0),
        Some(Value::Bool(true)) => 1.0,
        _ => 0.0,
    };
    if !n.is_finite() {
        return 0;
    }
    (n.trunc().rem_euclid(4_294_967_296.0) as u32) as i32
}

impl Core {
    fn next_id(&mut self) -> u64 {
        self.seq += 1;
        self.seq
    }

    fn send(&self, client: u64, msg: &Value) {
        if let Some(c) = self.clients.get(&client) {
            let _ = c.tx.send(wire::line(msg));
        }
    }

    /// A reply echoes the request's `rid` (protocol 4).
    fn reply(&self, client: u64, request: &Value, mut msg: Value) {
        if let (Some(rid), Value::Object(map)) = (request.get("rid").filter(|r| !r.is_null()), &mut msg) {
            map.insert("rid".into(), rid.clone());
        }
        self.send(client, &msg);
    }

    fn broadcast(&self, msg: &Value) {
        let line = wire::line(msg);
        for c in self.clients.values() {
            let _ = c.tx.send(line.clone());
        }
    }

    fn lookup(&self, id: Option<&Value>) -> Option<u64> {
        let key = id_key(id);
        self.by_id.iter().find(|(k, _)| *k == key).map(|(_, s)| *s)
    }

    fn insert(&mut self, key: u64, session: Session) {
        self.by_id.push((id_key(session.id.as_ref()), key));
        self.sessions.insert(key, session);
    }

    fn unlist(&mut self, key: u64) {
        self.by_id.retain(|(_, s)| *s != key);
    }

    fn store_path_for(&self, id: Option<&Value>) -> PathBuf {
        // One `_` per UTF-16 unit, as the regex of Bun counts them.
        let mut safe = String::new();
        for c in wire::js_string(id).chars() {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') {
                safe.push(c);
            } else {
                safe.extend(std::iter::repeat_n('_', c.len_utf16()));
            }
        }
        self.config.store_dir.join(format!("{safe}.ndjson"))
    }

    /// Into the store and out to every socket attached at its end.
    fn emit(&mut self, key: u64, bytes: &[u8]) {
        let Some(s) = self.sessions.get_mut(&key) else { return };
        let Some(store) = s.store.as_mut() else { return };
        let start = s.end_offset;
        if let Err(e) = store.write_all(bytes) {
            eprintln!("[AI Bridge] store write failed for {}: {e}", wire::js_string(s.id.as_ref()));
            return;
        }
        s.end_offset += bytes.len() as u64;
        s.last_data_at = Some(js::now_ms());
        s.mid_line = bytes.last() != Some(&b'\n');
        let too_big = (s.end_offset > MAX_STORE_BYTES)
            .then(|| frame("error", &s.id, json!({ "error": "store size cap exceeded" })));
        let data = frame(
            "data",
            &s.id,
            json!({ "offset": start, "chunk": base64::engine::general_purpose::STANDARD.encode(bytes) }),
        );
        let end = s.end_offset;
        let mut to = Vec::new();
        for (sock, delivered) in &mut s.attached {
            if *delivered <= start {
                to.push(*sock);
                *delivered = end;
            }
        }
        if let Some(too_big) = too_big {
            self.broadcast(&too_big);
        }
        for sock in to {
            self.send(sock, &data);
        }
    }

    /// The output, with the marks that waited for the end of the line it was
    /// printing: a mark inside a JSON line would break it for every reader.
    fn emit_output(&mut self, key: u64, bytes: &[u8]) {
        let waiting = self.sessions.get(&key).is_some_and(|s| !s.pending_marks.is_empty());
        let newline = if waiting { bytes.iter().position(|&b| b == b'\n') } else { None };
        let Some(nl) = newline else { return self.emit(key, bytes) };
        let (line, rest) = bytes.split_at(nl + 1);
        self.emit(key, line);
        let marks = self.sessions.get_mut(&key).map(|s| std::mem::take(&mut s.pending_marks)).unwrap_or_default();
        for mark in marks {
            self.emit(key, &mark);
        }
        if !rest.is_empty() {
            self.emit(key, rest);
        }
    }

    /// Streams `[from, end)` to a socket in slices and attaches it at the end.
    fn replay(&mut self, key: u64, client: u64, from: i64) {
        let Some(s) = self.sessions.get(&key) else { return };
        let end = s.end_offset;
        let from = u64::try_from(from).unwrap_or(0).min(end);
        if end > from {
            if let Err(e) = self.send_store(client, &s.id, &s.store_path, from, end) {
                eprintln!("[AI Bridge] replay read failed for {}: {e}", wire::js_string(s.id.as_ref()));
            }
        }
        let connected = self.clients.contains_key(&client);
        if let Some(s) = self.sessions.get_mut(&key) {
            match s.attached.iter_mut().find(|(c, _)| *c == client) {
                Some(entry) => entry.1 = end,
                None if connected => s.attached.push((client, end)),
                None => {}
            }
        }
    }

    fn send_store(&self, client: u64, id: &Option<Value>, path: &Path, from: u64, end: u64) -> std::io::Result<()> {
        let mut file = File::open(path)?;
        file.seek(SeekFrom::Start(from))?;
        let mut buffer = vec![0; self.config.replay_slice.min(end - from).max(1) as usize];
        let mut pos = from;
        while pos < end {
            let want = (buffer.len() as u64).min(end - pos) as usize;
            let got = file.read(buffer.get_mut(..want).unwrap_or_default())?;
            if got == 0 {
                break;
            }
            let chunk = base64::engine::general_purpose::STANDARD.encode(buffer.get(..got).unwrap_or_default());
            self.send(client, &frame("data", id, json!({ "offset": pos, "chunk": chunk })));
            pos += got as u64;
        }
        Ok(())
    }

    fn line(&mut self, client: u64, bytes: &[u8]) {
        if !self.clients.contains_key(&client) {
            return;
        }
        match wire::parse(&String::from_utf8_lossy(bytes)) {
            Ok(msg) => self.handle(client, &msg),
            Err(error) => self.send(client, &json!({ "type": "error", "error": error })),
        }
    }

    fn handle(&mut self, client: u64, msg: &Value) {
        if msg.is_null() {
            return self.send(client, &json!({ "type": "error", "error": "null is not an object (evaluating 'msg.type')" }));
        }
        let id = msg.get("id").cloned();
        match msg.get("type").and_then(Value::as_str) {
            Some("spawn") => self.spawn(client, msg),
            Some("write") => self.write(client, msg),
            Some("attach") => {
                let Some(key) = self.lookup(id.as_ref()) else {
                    let missing = json!({ "endOffset": 0, "alive": false, "exitCode": null, "missing": true, "protocol": PROTOCOL });
                    return self.reply(client, msg, frame("attached", &id, missing));
                };
                self.replay(key, client, i64::from(to_int32(msg.get("fromOffset"))));
                let Some(s) = self.sessions.get(&key) else { return };
                let state = json!({
                    "endOffset": s.end_offset, "alive": s.alive, "exitCode": s.exit_code,
                    "lastDataAt": s.last_data_at, "protocol": PROTOCOL,
                });
                self.reply(client, msg, frame("attached", &id, state));
            }
            Some("detach") => {
                if let Some(s) = self.lookup(id.as_ref()).and_then(|k| self.sessions.get_mut(&k)) {
                    s.attached.retain(|(c, _)| *c != client);
                }
            }
            Some("signal") => self.signal(msg),
            Some("kill") => self.kill(msg),
            Some("list") => {
                let list: Vec<Value> = self
                    .by_id
                    .iter()
                    .filter_map(|(_, key)| self.sessions.get(key))
                    .map(|s| {
                        let mut row = Map::new();
                        if let Some(id) = &s.id {
                            row.insert("id".into(), id.clone());
                        }
                        if let Some(pid) = s.pid {
                            row.insert("pid".into(), pid.into());
                        }
                        row.insert("alive".into(), s.alive.into());
                        row.insert("exitCode".into(), s.exit_code.into());
                        row.insert("endOffset".into(), s.end_offset.into());
                        row.insert("createdAt".into(), s.created_at.into());
                        Value::Object(row)
                    })
                    .collect();
                self.reply(client, msg, json!({ "type": "list", "sessions": list, "protocol": PROTOCOL }));
            }
            Some("ping") => {
                let pid = msg.get("pid").and_then(Value::as_f64).filter(|p| p.fract() == 0.0 && *p > 0.0);
                if let (Some(pid), Some(c)) = (pid, self.clients.get_mut(&client)) {
                    c.server_pid = Some(pid as i64);
                }
                let live = self.sessions.values().filter(|s| s.alive && !s.killing).count();
                let pong = json!({ "type": "pong", "pid": std::process::id(), "session": platform::gui_session_name(), "live": live });
                self.reply(client, msg, pong);
            }
            _ => {
                let error = format!("unknown type: {}", wire::js_string(msg.get("type")));
                self.reply(client, msg, frame("error", &id, json!({ "error": error })));
            }
        }
    }

    fn spawn(&mut self, client: u64, msg: &Value) {
        let id = msg.get("id").cloned();
        if let Some(key) = self.lookup(id.as_ref()) {
            let Some(s) = self.sessions.get(&key) else { return };
            // Idempotent: the caller is attached from now on, never a second
            // child on the same transcript.
            if s.alive {
                let (end, pid) = (s.end_offset, s.pid);
                self.replay(key, client, end as i64);
                let mut extra = Map::new();
                if let Some(pid) = pid {
                    extra.insert("pid".into(), pid.into());
                }
                extra.insert("resumed".into(), true.into());
                return self.reply(client, msg, frame("spawned", &id, Value::Object(extra)));
            }
            // A dead one kept for a late attach: a fresh child is a fresh store.
            self.unlist(key);
            self.sessions.remove(&key);
        }
        let store_path = self.store_path_for(id.as_ref());
        let store = match File::create(&store_path) {
            Ok(f) => f,
            Err(e) => {
                return self.reply(client, msg, frame("error", &id, json!({ "error": format!("store open failed: {e}") })));
            }
        };
        let mut session = Session {
            id: id.clone(),
            proc: None,
            pooled: None,
            pid: None,
            alive: true,
            exit_code: None,
            created_at: js::now_ms(),
            store_path,
            store: Some(store),
            end_offset: 0,
            attached: Vec::new(),
            last_data_at: None,
            mid_line: false,
            pending_marks: Vec::new(),
            killing: false,
        };
        if msg.get("pool").is_some_and(|p| p.is_object() || p.is_array()) {
            return self.spawn_pooled(msg, client, session);
        }
        let key = self.next_id();
        let proc = match process::start(msg, &[], self.events.clone(), key, false) {
            Ok(proc) => proc,
            Err(e) => {
                return self.reply(client, msg, frame("error", &id, json!({ "error": format!("spawn failed: {e}") })));
            }
        };
        session.pid = proc.pid;
        session.proc = Some(proc);
        let pid = session.pid;
        self.insert(key, session);
        // The spawning client is attached from offset 0.
        self.replay(key, client, 0);
        let mut extra = Map::new();
        if let Some(pid) = pid {
            extra.insert("pid".into(), pid.into());
        }
        self.reply(client, msg, frame("spawned", &id, Value::Object(extra)));
    }

    fn write(&mut self, client: u64, msg: &Value) {
        let id = msg.get("id").cloned();
        let found = self.lookup(id.as_ref()).filter(|k| self.sessions.get(k).is_some_and(|s| s.alive));
        let Some(key) = found else {
            return self.reply(client, msg, frame("error", &id, json!({ "error": "no live session" })));
        };
        // Protocol 3: where this message reached the child, for the row it answers.
        if let Some(mark) = msg.get("mark").and_then(Value::as_str) {
            let mark = wire::line(&json!({ "type": "topics_delivered", "mark": mark }));
            match self.sessions.get_mut(&key) {
                Some(s) if s.mid_line => s.pending_marks.push(mark),
                _ => self.emit(key, &mark),
            }
        }
        let Some(s) = self.sessions.get(&key) else { return };
        if let Some((host, tag)) = s.pooled.clone() {
            return self.write_pooled(host, &tag, msg.get("data"));
        }
        match msg.get("data").and_then(Value::as_str) {
            Some(data) => {
                if let Some(proc) = &s.proc {
                    proc.write(data.as_bytes().to_vec());
                }
            }
            None => {
                let error = json!({ "error": "write() expects a string, ArrayBufferView, or ArrayBuffer" });
                self.reply(client, msg, frame("error", &id, error));
            }
        }
    }

    fn signal(&mut self, msg: &Value) {
        let Some(s) = self.lookup(msg.get("id")).and_then(|k| self.sessions.get(&k)) else { return };
        let Some(proc) = s.proc.as_ref().filter(|_| s.alive && s.pooled.is_none()) else { return };
        let signal = match msg.get("signal") {
            v if !wire::truthy(v) => Some(SIGINT),
            Some(Value::String(name)) => platform::signal_number(name),
            Some(Value::Number(n)) => n.as_i64().and_then(|n| i32::try_from(n).ok()),
            _ => None,
        };
        if let Some(signal) = signal {
            proc.signal(signal);
        }
    }

    fn kill(&mut self, msg: &Value) {
        let id = msg.get("id").cloned();
        if let Some(key) = self.lookup(id.as_ref()) {
            // Out of the map at once: a spawn landing during the grace must
            // make a fresh child, not resume the dying one.
            self.unlist(key);
            let pooled = self.sessions.get(&key).is_some_and(|s| s.pooled.is_some());
            if pooled {
                self.kill_pooled(key);
            } else if self.sessions.get(&key).is_some_and(|s| !s.alive) {
                if let Some(s) = self.sessions.remove(&key) {
                    let path = s.store_path.clone();
                    drop(s);
                    let _ = std::fs::remove_file(path);
                }
            } else if let Some(s) = self.sessions.get_mut(&key) {
                s.killing = true;
                s.attached.clear();
                // Its store moves aside: the successor truncates the same path,
                // and this one's end would unlink it.
                let mut aside = s.store_path.clone().into_os_string();
                aside.push(format!(".dying-{}", s.pid.map_or_else(|| "undefined".into(), |p| p.to_string())));
                if std::fs::rename(&s.store_path, &aside).is_ok() {
                    s.store_path = aside.into();
                }
                if let Some(proc) = &s.proc {
                    proc.signal(SIGTERM);
                }
                process::after(Duration::from_millis(KILL_GRACE_MS), self.events.clone(), Event::KillTimeout(key));
            }
        }
        self.broadcast(&frame("killed", &id, Value::Null));
    }

    fn child_closed(&mut self, key: u64, code: Option<i32>) {
        let Some(s) = self.sessions.get_mut(&key) else { return };
        if !s.alive {
            return;
        }
        s.alive = false;
        s.exit_code = code;
        let killing = s.killing;
        let id = s.id.clone();
        let exit = frame("exit", &id, json!({ "exitCode": code, "endOffset": s.end_offset }));
        // A killed child already replaced says nothing: the frame only carries
        // the id, and it would end the new child's turn.
        let replaced = killing && self.lookup(id.as_ref()).is_some_and(|k| k != key);
        if !replaced {
            self.broadcast(&exit);
        }
        if killing {
            if let Some(s) = self.sessions.remove(&key) {
                let path = s.store_path.clone();
                drop(s);
                let _ = std::fs::remove_file(path);
            }
        }
        // Otherwise kept for a late attach; the sweep removes its file.
    }

    fn sweep(&self) {
        let Ok(entries) = std::fs::read_dir(&self.config.store_dir) else { return };
        let live: Vec<_> = self.by_id.iter().filter_map(|(_, k)| self.sessions.get(k)?.store_path.file_name()).collect();
        for entry in entries.flatten() {
            let name = entry.file_name();
            if !is_store_name(&name.to_string_lossy()) || live.contains(&name.as_os_str()) {
                continue;
            }
            let age = entry.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
            if age.is_some_and(|a| a > RETENTION) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }

    fn shutdown_children(&mut self, signal: &str) {
        eprintln!("[AI Bridge] {signal} — shutting down, killing {} session(s).", self.by_id.len());
        for s in self.sessions.values_mut() {
            if let Some(proc) = &s.proc {
                if s.alive {
                    proc.signal(SIGTERM);
                }
            }
            s.store = None;
        }
        self.shutdown_hosts();
    }

    /// One event; `Some(reason)` asks the daemon to shut down.
    fn apply(&mut self, event: Event) {
        match event {
            Event::Connected(id, tx) => {
                self.clients.insert(id, Client { tx, connected_at: js::now_ms(), server_pid: None });
            }
            Event::Line(id, bytes) => self.line(id, &bytes),
            Event::Disconnected(id) => {
                self.clients.remove(&id);
                for s in self.sessions.values_mut() {
                    s.attached.retain(|(c, _)| *c != id);
                }
            }
            Event::Out(key, bytes) => self.emit_output(key, &bytes),
            Event::Err(key, bytes) => {
                if let Some(s) = self.sessions.get(&key) {
                    let chunk = base64::engine::general_purpose::STANDARD.encode(bytes);
                    let msg = frame("stderr", &s.id, json!({ "chunk": chunk }));
                    for (sock, _) in &s.attached {
                        self.send(*sock, &msg);
                    }
                }
            }
            Event::Closed(key, code) => self.child_closed(key, code),
            Event::KillTimeout(key) => {
                if let Some(proc) = self.sessions.get(&key).filter(|s| s.alive).and_then(|s| s.proc.as_ref()) {
                    proc.signal(SIGKILL);
                }
            }
            Event::HostOut(id, bytes) => self.host_stdout(id, &bytes),
            Event::HostErr(id, bytes) => self.host_stderr(id, &bytes),
            Event::HostClosed(id, code) => self.host_closed(id, code),
            Event::HostIdle(id, generation) => self.host_idle(id, generation),
            Event::HostKill(id) => self.host_kill(id),
            Event::Sweep => self.sweep(),
            // Handled by the loop, which owns the timers' state.
            Event::Shutdown(_) | Event::Monitor | Event::IdleCheck => {}
        }
    }
}

/// `*.ndjson` or `*.ndjson.dying-<pid>`.
fn is_store_name(name: &str) -> bool {
    if name.ends_with(".ndjson") {
        return true;
    }
    name.rsplit_once(".ndjson.dying-").is_some_and(|(_, pid)| !pid.is_empty() && pid.bytes().all(|b| b.is_ascii_digit()))
}

#[cfg(test)]
mod housekeeping_tests {
    use super::*;

    fn core(store_dir: PathBuf) -> Core {
        let (events, _inbox) = tokio::sync::mpsc::unbounded_channel();
        Core {
            config: Config { store_dir, replay_slice: 1024, pool_idle: Duration::from_secs(60) },
            events,
            sessions: HashMap::new(),
            by_id: Vec::new(),
            clients: HashMap::new(),
            hosts: Vec::new(),
            tag_seq: 0,
            seq: 0,
        }
    }

    #[test]
    fn the_sweep_removes_old_stores_and_nothing_else() {
        let dir = std::env::temp_dir().join(format!("aib-sweep-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let old = std::time::SystemTime::now() - RETENTION - Duration::from_secs(60);
        for (name, aged) in [("gone.ndjson", true), ("fresh.ndjson", false), ("notes.txt", true)] {
            let file = File::create(dir.join(name)).unwrap();
            if aged {
                file.set_modified(old).unwrap();
            }
        }
        core(dir.clone()).sweep();
        assert!(!dir.join("gone.ndjson").exists(), "a store past its retention goes");
        assert!(dir.join("fresh.ndjson").exists() && dir.join("notes.txt").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_orphan_waits_the_grace_and_adopts_a_server_that_stayed() {
        let dead = i64::from(i32::MAX - 1);
        let mut core = core(std::env::temp_dir());
        let mut orphan = startup::Orphan { guardian: Some(dead), deadline: None, extended: false, grace: 0, real_client: 0 };
        assert!(!orphan.tick(&core), "the first look only starts the grace");
        assert!(orphan.tick(&core), "nobody came back: the daemon leaves");

        // A server attached long enough, saying its pid, is the one to outlive now.
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        core.clients.insert(1, Client { tx, connected_at: 0, server_pid: Some(i64::from(std::process::id())) });
        let mut orphan = startup::Orphan { guardian: Some(dead), deadline: Some(0), extended: false, grace: 0, real_client: 0 };
        assert!(!orphan.tick(&core));
        assert_eq!((orphan.guardian, orphan.deadline), (Some(i64::from(std::process::id())), None));
    }
}
