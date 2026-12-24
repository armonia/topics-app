//! `lib/command-services.ts`: a command that serves a port is a server, not work
//! the chat waits for.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::jsish;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ListenAddress {
    pub host: String,
    pub port: u16,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ServiceRow {
    pub process_id: String,
    pub script_name: String,
    pub command: String,
    pub started_at: String,
    pub status: String,
    pub pid: Option<i64>,
    pub completed_at: Option<String>,
    pub exit_code: Option<i64>,
    pub cmd: Option<ServiceCommand>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ServiceCommand {
    pub session_key: String,
    pub topic_id: Option<String>,
    pub wake: bool,
    pub stopped: bool,
}

pub const SERVICE_END_SHOWN_MS: i64 = 8_000;
pub const SERVICE_WATCH_MIN_MS: u64 = 2_000;
pub const SERVICE_WATCH_MAX_MS: u64 = 30_000;
pub const SERVICE_WATCH_BINDING_MAX_MS: u64 = 5_000;
pub const SERVICE_BIND_WINDOW_MS: i64 = 120_000;

pub fn next_watch_delay(delay: u64, news: bool, binding: bool) -> u64 {
    if news {
        return SERVICE_WATCH_MIN_MS;
    }
    (delay.saturating_mul(2)).min(if binding { SERVICE_WATCH_BINDING_MAX_MS } else { SERVICE_WATCH_MAX_MS })
}

/// `wake` is `None` for a row with no command of a chat.
pub fn is_service_row(wake: Option<bool>, listen: Option<&[ListenAddress]>) -> bool {
    wake == Some(false) && listen.is_some_and(|l| !l.is_empty())
}

pub fn is_service_candidate(row: &ServiceRow) -> bool {
    row.cmd.as_ref().is_some_and(|c| !c.wake) && row.status == "running" && row.pid.is_some_and(|p| p != 0)
}

/// `localeCompare` over the characters a host is written with: punctuation
/// before digits before letters, in the collation's own order.
fn collation_key(host: &str) -> Vec<(u8, u32)> {
    const PUNCTUATION: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    host.chars()
        .map(|c| match PUNCTUATION.find(c) {
            Some(rank) => (0, rank as u32),
            None if c.is_ascii_digit() => (1, c as u32),
            None => (2, c.to_ascii_lowercase() as u32),
        })
        .collect()
}

fn by_port(list: &[ListenAddress]) -> Vec<ListenAddress> {
    let mut out = list.to_vec();
    out.sort_by(|a, b| a.port.cmp(&b.port).then_with(|| collation_key(&a.host).cmp(&collation_key(&b.host))));
    out
}

fn same_listen(a: Option<&Vec<ListenAddress>>, b: &[ListenAddress]) -> bool {
    a.is_some_and(|a| a.len() == b.len() && by_port(a) == b)
}

const PAGE_PORTS: [u16; 8] = [5173, 5174, 5175, 4173, 4200, 4321, 3000, 8080];

/// The addresses in the order the row reads them: the first is the one Open opens.
pub fn open_first(listen: &[ListenAddress], pages: &HashSet<u16>) -> Vec<ListenAddress> {
    let mut sorted = by_port(listen);
    let rank = |a: &ListenAddress| {
        let known = PAGE_PORTS.iter().position(|p| *p == a.port).unwrap_or(PAGE_PORTS.len()) as i64;
        if pages.contains(&a.port) {
            known - PAGE_PORTS.len() as i64 - 1
        } else {
            known
        }
    };
    let mut best = 0;
    for i in 1..sorted.len() {
        if rank(&sorted[i]) < rank(&sorted[best]) {
            best = i;
        }
    }
    if best > 0 {
        let first = sorted.remove(best);
        sorted.insert(0, first);
    }
    sorted
}

pub fn command_short(command: &str) -> String {
    let line = command.split('\n').find(|l| !jsish::trim(l).is_empty()).unwrap_or(command);
    let first = jsish::trim(&jsish::collapse_spaces(line)).to_string();
    if jsish::len16(&first) > 60 {
        format!("{}…", jsish::head16(&first, 59))
    } else {
        first
    }
}

fn summary(row: &ServiceRow, listen: &[ListenAddress]) -> Value {
    let mut out = json!({ "processId": row.process_id, "description": row.script_name, "command": command_short(&row.command), "listen": listen });
    if let Some(at) = jsish::parse_date(&row.started_at) {
        out["startedAt"] = json!(at);
    }
    out
}

/// The servers of every chat, for `GET /api/topics/streaming`.
pub fn services_over(running: &[ServiceRow], recent: &[ServiceRow], listen_of: &dyn Fn(&str) -> Option<Vec<ListenAddress>>, now: i64) -> Vec<Value> {
    let mut topics: Vec<(String, String, Vec<Value>)> = Vec::new();
    let mut add = |row: &ServiceRow, service: Value| {
        let Some(cmd) = &row.cmd else { return };
        let Some(topic) = cmd.topic_id.as_ref().filter(|t| !t.is_empty()) else { return };
        match topics.iter_mut().find(|(t, _, _)| t == topic) {
            Some(entry) => entry.2.push(service),
            None => topics.push((topic.clone(), cmd.session_key.clone(), vec![service])),
        }
    };
    for row in running {
        let listen = listen_of(&row.process_id);
        if row.status == "running" && is_service_row(row.cmd.as_ref().map(|c| c.wake), listen.as_deref()) {
            add(row, summary(row, &listen.unwrap_or_default()));
        }
    }
    for row in recent {
        let Some(listen) = listen_of(&row.process_id).filter(|l| !l.is_empty()) else { continue };
        let Some(cmd) = &row.cmd else { continue };
        if row.status == "running" {
            continue;
        }
        let Some(at) = row.completed_at.as_deref().and_then(jsish::parse_date) else { continue };
        if now - at > SERVICE_END_SHOWN_MS {
            continue;
        }
        let mut service = summary(row, &listen);
        let exit_code = if cmd.stopped { None } else { row.exit_code };
        service["ended"] = json!({ "at": at, "exitCode": exit_code, "stopped": cmd.stopped });
        add(row, service);
    }
    topics
        .into_iter()
        .map(|(topic_id, session_key, mut services)| {
            services.sort_by_key(|s| s["startedAt"].as_i64().unwrap_or(0));
            json!({ "topicId": topic_id, "sessionKey": session_key, "services": services })
        })
        .collect()
}

/// What the watcher asks of the machine.
pub trait ServiceProbes {
    /// The addresses the process tree of each pid listens on; `None` when the probe failed.
    fn listeners_of(&mut self, pids: &[i64]) -> Option<HashMap<i64, Vec<ListenAddress>>>;
    /// A live process (a zombie is not).
    fn alive(&mut self, pid: i64) -> bool;
    fn on_change(&mut self, row: &ServiceRow);
    /// Does the address answer `/` with a web page.
    fn serves_html(&mut self, address: &ListenAddress) -> bool;
}

/// The watcher over the running rows. The timer is the caller's: `kick` and
/// `on_timer` say how long to wait before the next pass.
#[derive(Default)]
pub struct ServiceWatch {
    listen: HashMap<String, Vec<ListenAddress>>,
    delay: u64,
    kicked: bool,
}

impl ServiceWatch {
    pub fn new() -> Self {
        ServiceWatch { delay: SERVICE_WATCH_MIN_MS, ..Default::default() }
    }

    pub fn listen_of(&self, process_id: &str) -> Option<&Vec<ListenAddress>> {
        self.listen.get(process_id)
    }

    pub fn forget(&mut self, process_id: &str) {
        self.listen.remove(process_id);
    }

    /// A command started or was re-adopted: the fast cadence again.
    pub fn kick(&mut self) -> u64 {
        self.delay = SERVICE_WATCH_MIN_MS;
        self.kicked = true;
        self.delay
    }

    /// One pass; true when an address changed.
    pub fn tick(&mut self, rows: &[ServiceRow], probes: &mut dyn ServiceProbes) -> bool {
        let candidates: Vec<&ServiceRow> = rows.iter().filter(|r| is_service_candidate(r)).collect();
        if candidates.is_empty() {
            return false;
        }
        let pids: Vec<i64> = candidates.iter().filter_map(|r| r.pid).collect();
        let Some(by_pid) = probes.listeners_of(&pids) else { return false };
        let mut changed = false;
        for row in candidates {
            let (Some(pid), Some(cmd)) = (row.pid, row.cmd.as_ref()) else { continue };
            let next = by_port(by_pid.get(&pid).map(Vec::as_slice).unwrap_or(&[]));
            let previous = self.listen.get(&row.process_id);
            if next.is_empty() && previous.is_none() {
                continue;
            }
            // No port because the server is going: it stays one until its row closes.
            if next.is_empty() && (cmd.stopped || !probes.alive(pid)) {
                continue;
            }
            if same_listen(previous, &next) {
                continue;
            }
            if next.is_empty() {
                self.listen.remove(&row.process_id);
            } else {
                let pages: HashSet<u16> =
                    if next.len() < 2 { HashSet::new() } else { next.iter().filter(|a| probes.serves_html(a)).map(|a| a.port).collect() };
                self.listen.insert(row.process_id.clone(), open_first(&next, &pages));
            }
            changed = true;
            probes.on_change(row);
        }
        changed
    }

    /// The timer fired. `None` stops it until the next `kick`.
    pub fn on_timer(&mut self, rows: &[ServiceRow], probes: &mut dyn ServiceProbes, now: i64) -> Option<u64> {
        self.kicked = false;
        let changed = self.tick(rows, probes);
        let candidates: Vec<&ServiceRow> = rows.iter().filter(|r| is_service_candidate(r)).collect();
        if candidates.is_empty() {
            self.delay = SERVICE_WATCH_MIN_MS;
            return None;
        }
        let binding = candidates.iter().any(|r| {
            !self.listen.contains_key(&r.process_id) && jsish::parse_date(&r.started_at).is_some_and(|at| now - at < SERVICE_BIND_WINDOW_MS)
        });
        self.delay = next_watch_delay(self.delay, changed || self.kicked, binding);
        Some(self.delay)
    }
}

/// A chat's `run_command` processes with the ports they listen on: the first
/// rows of `GET /api/processes`.
pub fn command_processes_of(rows: &[ServiceRow], topic_id: &str, listen_of: &dyn Fn(&str) -> Option<Vec<ListenAddress>>) -> Vec<Value> {
    rows.iter()
        .filter_map(|r| {
            let cmd = r.cmd.as_ref().filter(|c| c.topic_id.as_deref() == Some(topic_id))?;
            let running = r.status == "running";
            let ports: Vec<u16> = listen_of(&r.process_id).unwrap_or_default().iter().map(|a| a.port).collect();
            let mut out = json!({
                "kind": "command", "processId": r.process_id, "sessionKey": cmd.session_key, "label": r.script_name,
                "status": if running { "running" } else { "done" }, "startedAt": r.started_at, "ports": ports,
            });
            if let Some(at) = r.completed_at.as_deref().filter(|a| !running && !a.is_empty()) {
                out["completedAt"] = json!(at);
            }
            Some(out)
        })
        .collect()
}
