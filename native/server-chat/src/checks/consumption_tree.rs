//! `server/lib/consumption-tree.ts`: THE MACHINE AS A TREE, the pure half. It
//! takes one computation of the consumption and nests it: machine, Topics and
//! the rest, project, session, sub-agent, command, process. Every level under
//! the root is the sum of its children; what no process accounts for is a row of
//! its own, never spread over the others.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use indexmap::{IndexMap, IndexSet};
use regex::Regex;
use topics_server_shared::server::secret_redaction::redact_command_line;
use topics_server_shared::shared::channel_origin::channel_kind_of_icon;

use super::session_attribution::{program_of, AttrRow, Owner};
use super::session_consumption::{ConsumptionReading, HeadKind};
use super::shared_consumption_tree::*;
use super::shared_session_consumption::SessionConsumption;
use super::util::round;

/// Longest list of processes under a command, and of programs outside Topics.
const MAX_PROCESSES: usize = 12;
const MAX_PROGRAMS: usize = 15;
const MAX_TITLE: usize = 140;
/// A process or command below this share of one core is waiting, not working.
const BUSY_CORE_PCT: f64 = 1.0;

static APP_BUNDLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"/Topics[^/]*\.app/Contents/").expect("a fixed pattern"));

#[derive(Debug, Clone, Copy)]
pub struct QueuedCommand {
    pub pid: i64,
    pub position: usize,
}

#[derive(Debug, Clone)]
pub struct QueuedCardRow {
    pub id: String,
    pub title: String,
    pub project: Option<String>,
    pub board_id: String,
    pub position: usize,
    /// `memory` or `node`.
    pub code: &'static str,
}

pub struct TreeInput<'a> {
    pub reading: &'a ConsumptionReading,
    /// The table the reading was computed on: `cpu` in % of one core.
    pub rows: &'a [AttrRow],
    pub cores: f64,
    /// CPU of ended processes by the live pid that reaped them, % of one core.
    pub reaped: &'a HashMap<i64, f64>,
    /// False when the table could not say what ended processes used.
    pub reaped_measured: bool,
    /// CPU of commands that have ended, % of one core, by the key that ran them.
    pub finished: &'a IndexMap<String, f64>,
    /// The project whose folder a pid runs in. Asked for detached processes only.
    pub project_of_pid: &'a dyn Fn(i64) -> Option<String>,
    /// Pids the system's service manager keeps running.
    pub supervised: &'a HashSet<i64>,
    /// The machine's own total: CPU % and used memory.
    pub total_cpu_pct: Option<f64>,
    pub total_mem_mb: Option<f64>,
    pub started_at: &'a dyn Fn(i64) -> Option<i64>,
    pub responsible_of: &'a dyn Fn(i64) -> Option<i64>,
    /// Chat points of the weekly quota over 24 h, by topic id.
    pub quota: &'a HashMap<String, f64>,
    pub queued_commands: &'a [QueuedCommand],
    pub queued_cards: &'a [QueuedCardRow],
    pub is_cloud: &'a dyn Fn(&str) -> bool,
}

fn sum(values: impl IntoIterator<Item = Option<f64>>) -> Option<f64> {
    values.into_iter().fold(None, |acc, v| match v {
        None => acc,
        Some(v) => Some(acc.unwrap_or(0.0) + v),
    })
}

/// `a.localeCompare(b)` for the ids of the rows: punctuation, digits, letters; lower case first.
fn locale_compare(a: &str, b: &str) -> Ordering {
    let weight = |c: char| {
        if c.is_alphabetic() {
            0x0100_0000 + u32::from(c.to_lowercase().next().unwrap_or(c))
        } else if c.is_ascii_digit() {
            0x1000 + u32::from(c)
        } else {
            const PUNCT: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
            PUNCT.find(c).map_or(u32::from(c) & 0xff, |at| 0x100 + at as u32)
        }
    };
    a.chars().map(weight).cmp(b.chars().map(weight)).then_with(|| a.chars().map(char::is_uppercase).cmp(b.chars().map(char::is_uppercase)))
}

fn weight(n: &ConsumptionNode) -> f64 {
    n.cpu_pct.unwrap_or(0.0) * 1e9 + n.mem_mb.unwrap_or(0.0)
}

fn by_weight(a: &ConsumptionNode, b: &ConsumptionNode) -> Ordering {
    weight(b).partial_cmp(&weight(a)).unwrap_or(Ordering::Equal).then_with(|| locale_compare(&a.id, &b.id))
}

const STATE_RANK: [NodeState; 4] = [NodeState::Working, NodeState::Queued, NodeState::Waiting, NodeState::Idle];

/// A parent is its children: sums what runs here, and takes the earliest start
/// and the busiest state.
fn group(id: impl Into<String>, kind: &'static str, mut children: Vec<ConsumptionNode>) -> ConsumptionNode {
    let mut node = ConsumptionNode::new(id, kind);
    let here = || children.iter().filter(|c| c.elsewhere.is_none());
    node.cpu_pct = sum(here().map(|c| c.cpu_pct));
    node.mem_mb = sum(here().map(|c| c.mem_mb));
    node.started_at = children.iter().filter_map(|c| c.started_at).reduce(f64::min);
    node.state = STATE_RANK.into_iter().find(|s| children.iter().any(|c| c.state == Some(*s)));
    node.reason = (node.state == Some(NodeState::Queued)).then(|| children.iter().find_map(|c| c.reason)).flatten();
    children.sort_by(by_weight);
    node.children = children;
    node
}

/// Keeps the heaviest `max` rows and folds the others into one, so the parent's sum does not change.
fn fold(id: &str, mut rows: Vec<ConsumptionNode>, max: usize) -> Vec<ConsumptionNode> {
    rows.sort_by(by_weight);
    if rows.len() <= max + 1 {
        return rows;
    }
    let rest = rows.split_off(max);
    let mut more = ConsumptionNode::new(format!("{id}:more"), "more");
    more.cpu_pct = sum(rest.iter().map(|r| r.cpu_pct));
    more.mem_mb = sum(rest.iter().map(|r| r.mem_mb));
    more.count = Some(rest.iter().map(|r| r.count.unwrap_or(1)).sum());
    rows.push(more);
    rows
}

struct Builder<'a> {
    input: &'a TreeInput<'a>,
    by_pid: HashMap<i64, &'a AttrRow>,
    queued_under: HashMap<i64, QueueReason>,
    /// Which pids each registering key holds, per unit: the sub-agents are told apart here.
    pids_of_key: IndexMap<String, IndexMap<String, Vec<i64>>>,
    placed: HashSet<String>,
    children_of_key: HashMap<String, Vec<String>>,
}

impl<'a> Builder<'a> {
    fn share(&self, core_cpu: Option<f64>) -> Option<f64> {
        core_cpu.map(|v| v / self.input.cores)
    }

    fn state_of(&self, pid: i64, core_cpu: Option<f64>) -> (Option<NodeState>, Option<QueueReason>) {
        if let Some(reason) = self.queued_under.get(&pid) {
            return (Some(NodeState::Queued), Some(*reason));
        }
        (core_cpu.map(|v| if v >= BUSY_CORE_PCT { NodeState::Working } else { NodeState::Waiting }), None)
    }

    fn process_node(&self, r: &AttrRow) -> ConsumptionNode {
        let mut node = ConsumptionNode::new(format!("pid:{}", r.pid), "process");
        node.title = Some(program_of(&r.command));
        node.cpu_pct = self.share(r.cpu);
        node.mem_mb = Some(r.mem_kb / 1024.0);
        node.started_at = (self.input.started_at)(r.pid).map(|at| at as f64);
        (node.state, node.reason) = self.state_of(r.pid, r.cpu);
        node
    }

    fn ended_node(&self, id: &str, pids: &[i64]) -> Option<ConsumptionNode> {
        let cpu = sum(pids.iter().map(|pid| self.input.reaped.get(pid).copied())).filter(|c| *c != 0.0)?;
        let mut node = ConsumptionNode::new(format!("{id}:ended"), "ended");
        node.cpu_pct = Some(cpu / self.input.cores);
        Some(node)
    }

    fn command_node(&self, root_pid: i64, rows: &[&AttrRow]) -> ConsumptionNode {
        let id = format!("cmd:{root_pid}");
        let line = &self.by_pid[&root_pid].command;
        let title: Vec<u16> = redact_command_line(line).encode_utf16().take(MAX_TITLE).collect();
        let mut children = fold(&id, rows.iter().map(|r| self.process_node(r)).collect(), MAX_PROCESSES);
        let pids: Vec<i64> = rows.iter().map(|r| r.pid).collect();
        children.extend(self.ended_node(&id, &pids));
        let mut node = group(id, "command", children);
        node.title = Some(String::from_utf16_lossy(&title));
        node.line = Some(line.clone());
        (node.state, node.reason) = self.state_of(root_pid, sum(rows.iter().map(|r| r.cpu)));
        node
    }

    /// The processes one key registered, as commands; an agent's own process stays a row beside them.
    fn commands_of(&self, id_prefix: &str, pids: &[i64]) -> Vec<ConsumptionNode> {
        let mine: HashSet<i64> = pids.iter().copied().collect();
        let mut kids: HashMap<i64, Vec<i64>> = HashMap::new();
        let mut tops = Vec::new();
        for pid in pids {
            let ppid = self.by_pid[pid].ppid;
            if mine.contains(&ppid) {
                kids.entry(ppid).or_default().push(*pid);
            } else {
                tops.push(*pid);
            }
        }
        let with_descendants = |from: i64| -> Vec<&AttrRow> {
            let mut out = Vec::new();
            let mut stack = vec![from];
            let mut seen = HashSet::new();
            while let Some(pid) = stack.pop() {
                if seen.insert(pid) {
                    out.push(self.by_pid[&pid]);
                    stack.extend(kids.get(&pid).into_iter().flatten());
                }
            }
            out
        };
        let mut nodes = Vec::new();
        for top in tops {
            if !matches!(self.input.reading.heads.get(&top), Some((_, HeadKind::Agent))) {
                nodes.push(self.command_node(top, &with_descendants(top)));
                continue;
            }
            nodes.push(self.process_node(self.by_pid[&top]));
            nodes.extend(self.ended_node(&format!("{id_prefix}:agent:{top}"), &[top]));
            nodes.extend(kids.get(&top).into_iter().flatten().map(|c| self.command_node(*c, &with_descendants(*c))));
        }
        nodes
    }

    fn finished_node(&mut self, key: &str) -> Option<ConsumptionNode> {
        let cpu = *self.input.finished.get(key).filter(|c| **c != 0.0)?;
        self.placed.insert(key.to_string());
        let mut node = ConsumptionNode::new(format!("{key}:finished"), "ended");
        node.cpu_pct = Some(cpu / self.input.cores);
        Some(node)
    }

    fn subagent(&self, key: &str) -> Option<&'a super::session_consumption::SubagentLink> {
        self.input.reading.subagents.iter().rev().find(|s| s.key == key)
    }

    /// The key a sub-agent hangs from inside a unit: itself or the topmost one that is not a sub-agent.
    fn root_key_of(&self, key: &str) -> String {
        let mut k = key.to_string();
        for _ in 0..8 {
            let Some(s) = self.subagent(&k) else { break };
            k = s.parent_key.clone();
        }
        k
    }

    fn subagent_node(&mut self, key: &str, keys: &IndexMap<String, Vec<i64>>, depth: u8) -> ConsumptionNode {
        let s = self.subagent(key).expect("asked only of a listed sub-agent");
        let id = format!("sub:{key}");
        let mut children = self.commands_of(&id, keys.get(key).map_or(&[], Vec::as_slice));
        children.extend(self.finished_node(key));
        if depth < 4 {
            for child in self.children_of_key.get(key).cloned().unwrap_or_default() {
                let node = self.subagent_node(&child, keys, depth + 1);
                children.push(node);
            }
        }
        let elsewhere = s.machine.as_deref().map(|m| if (self.input.is_cloud)(m) { "cloud" } else { "pc" });
        let mut built = group(id, "subagent", children);
        built.title = Some(s.name.clone());
        built.open = Some(NodeOpen { session_key: Some(key.to_string()), ..NodeOpen::default() });
        // Marked as away only when nothing of it runs here: what does is part of this machine's sums.
        if built.children.iter().all(|c| c.elsewhere.is_some()) {
            built.elsewhere = elsewhere;
        }
        built.state.get_or_insert(NodeState::Working);
        built.started_at = s.started_at.map(|at| at as f64).or(built.started_at);
        built
    }

    fn unit_nodes(&mut self, unit: &str) -> Vec<ConsumptionNode> {
        let keys = self.pids_of_key.get(unit).cloned().unwrap_or_default();
        let reading = self.input.reading;
        let ran = self.input.finished.keys().filter(|key| reading.ran_units.get(*key).is_some_and(|u| u == unit));
        let all: IndexSet<String> = keys.keys().chain(ran).cloned().collect();
        let mut own = Vec::new();
        for key in &all {
            if self.subagent(key).is_none() {
                own.extend(self.commands_of(unit, keys.get(key).map_or(&[], Vec::as_slice)));
                own.extend(self.finished_node(key));
            }
        }
        // Its sub-agents, with processes or without (a native one runs inside the server).
        let card_chat = reading.card_chats.get(unit).map_or(unit, String::as_str);
        let spawners: HashSet<String> = [unit, card_chat].into_iter().chain(keys.keys().map(String::as_str)).map(|k| self.root_key_of(k)).collect();
        for s in &reading.subagents {
            if self.subagent(&s.parent_key).is_none() && spawners.contains(&s.parent_key) {
                let node = self.subagent_node(&s.key, &keys, 0);
                own.push(node);
            }
        }
        own
    }
}

pub struct BuiltTree {
    pub root: ConsumptionNode,
    pub over_pct: Option<f64>,
}

pub fn build_consumption_tree(input: &TreeInput) -> BuiltTree {
    let reading = input.reading;
    let attribution = reading.attribution.as_ref();
    let by_pid: HashMap<i64, &AttrRow> = input.rows.iter().map(|r| (r.pid, r)).collect();
    let owner = |pid: i64| attribution.and_then(|a| a.owners.get(&pid));
    let cores = input.cores;

    let mut queued_under = HashMap::new();
    for q in input.queued_commands {
        // The waiter and everything above it up to its head: the command row and its session read as queued.
        let mut pid = q.pid;
        for _ in 0..64 {
            let Some(row) = by_pid.get(&pid) else { break };
            queued_under.insert(pid, QueueReason { code: "check-slot", position: Some(q.position) });
            pid = row.ppid;
        }
    }
    let mut pids_of_key: IndexMap<String, IndexMap<String, Vec<i64>>> = IndexMap::new();
    for (pid, o) in attribution.into_iter().flat_map(|a| &a.owners) {
        let Owner::Unit { unit, head } = o else { continue };
        let key = reading.heads.get(head).map_or(unit, |(key, _)| key);
        pids_of_key.entry(unit.clone()).or_default().entry(key.clone()).or_default().push(*pid);
    }
    let mut children_of_key: HashMap<String, Vec<String>> = HashMap::new();
    for s in &reading.subagents {
        children_of_key.entry(s.parent_key.clone()).or_default().push(s.key.clone());
    }
    let mut b = Builder { input, by_pid, queued_under, pids_of_key, placed: HashSet::new(), children_of_key };

    // A session's slice is of the ENGINE alone: what the engine runs is a command of its own, not part of it.
    let mut engines: HashMap<&str, &AttrRow> = HashMap::new();
    for r in input.rows {
        let Some(Owner::Root(id)) = owner(r.pid) else { continue };
        if !matches!(owner(r.ppid), Some(Owner::Root(above)) if above == id) {
            engines.insert(id.as_str(), r);
        }
    }
    let share_nodes = |unit: &str| -> Vec<ConsumptionNode> {
        let shares = attribution.and_then(|a| a.units.get(unit)).map_or(&[][..], |u| u.shares.as_slice());
        shares
            .iter()
            .filter_map(|s| {
                let engine = engines.get(s.root.as_str())?;
                let of = s.of as f64;
                let mut node = ConsumptionNode::new(format!("{unit}:share:{}", s.root), "share");
                node.title = Some(s.root.clone());
                node.cpu_pct = engine.cpu.map(|c| c / of / cores);
                node.mem_mb = Some(engine.mem_kb / of / 1024.0);
                node.count = Some(s.of);
                Some(node)
            })
            .collect()
    };

    let mut projects: IndexMap<String, Vec<ConsumptionNode>> = IndexMap::new();
    let mut add_to_project = |project: Option<&str>, node: ConsumptionNode| {
        projects.entry(project.unwrap_or("").to_string()).or_default().push(node);
    };

    for s in &reading.answer.sessions {
        let node = session_node(&mut b, s, share_nodes(&s.key));
        add_to_project(s.project.as_deref(), node);
    }
    for i in &reading.idle {
        let topic = i.topic_key.as_deref().and_then(|k| reading.topics.get(k));
        let kind = if channel_kind_of_icon(topic.and_then(|t| t.icon.as_deref())).is_some() {
            "channel"
        } else if i.key.starts_with("terminal:") {
            "terminal"
        } else {
            "chat"
        };
        let mut children = b.unit_nodes(&i.key);
        children.extend(share_nodes(&i.key));
        let mut built = group(i.key.clone(), kind, children);
        built.title = Some(i.title.clone());
        built.quota_pct = topic.and_then(|t| input.quota.get(&t.id).copied());
        built.open = Some(NodeOpen { topic_id: topic.map(|t| t.id.clone()), session_key: i.topic_key.clone(), ..NodeOpen::default() });
        // No output and no turn, yet a command of its own may still be burning: the rows say which.
        if matches!(built.state, None | Some(NodeState::Waiting)) {
            built.state = Some(NodeState::Idle);
        }
        add_to_project(i.project.as_deref(), built);
    }
    for c in input.queued_cards {
        let mut node = ConsumptionNode::new(format!("card:{}", c.id), "card");
        node.title = Some(c.title.clone());
        node.state = Some(NodeState::Queued);
        node.reason = Some(QueueReason { code: c.code, position: Some(c.position) });
        node.open = Some(NodeOpen { card_id: Some(c.id.clone()), board_id: Some(c.board_id.clone()), ..NodeOpen::default() });
        add_to_project(c.project.as_deref(), node);
    }

    // Topics' own processes no session carries: a shared root nobody uses, a project script of nobody.
    let shared_roots: HashSet<&str> = attribution.into_iter().flat_map(|a| a.units.values()).flat_map(|u| u.shares.iter().map(|s| s.root.as_str())).collect();
    let (mut service, mut server_pids, mut under_engine) = (Vec::new(), Vec::new(), Vec::new());
    let (mut outside, mut app): (Vec<&AttrRow>, Vec<&AttrRow>) = (Vec::new(), Vec::new());
    for r in input.rows {
        match owner(r.pid) {
            None => {
                let bundled = APP_BUNDLE.is_match(&r.command)
                    || (input.responsible_of)(r.pid).is_some_and(|p| APP_BUNDLE.is_match(b.by_pid.get(&p).map_or("", |r| r.command.as_str())));
                if bundled { &mut app } else { &mut outside }.push(r);
            }
            Some(Owner::Unowned) => service.push(r),
            Some(Owner::Root(id)) => {
                if engines.get(id.as_str()).map(|e| e.pid) != Some(r.pid) {
                    under_engine.push(r.pid);
                } else if shared_roots.contains(id.as_str()) {
                    // A shared engine is already in the sessions' slices; what it reaped is not.
                    server_pids.push(r.pid);
                } else {
                    service.push(r);
                }
            }
            Some(Owner::Unit { .. }) => {}
        }
    }

    // Left detached (parent gone, no chat names them): at least their project, from the folder.
    // A service the system keeps running looks the same and is nobody's leftover: it has its own row.
    let mut detached: IndexMap<String, Vec<i64>> = IndexMap::new();
    let mut supervised: IndexMap<String, Vec<i64>> = IndexMap::new();
    let mut loose: Vec<&AttrRow> = Vec::new();
    let outside_pids: HashSet<i64> = outside.iter().map(|r| r.pid).collect();
    let mut project_of_top: HashMap<i64, Option<String>> = HashMap::new();
    for r in &outside {
        let mut top = *r;
        for _ in 0..64 {
            if input.supervised.contains(&top.pid) || !outside_pids.contains(&top.ppid) || top.ppid <= 1 {
                break;
            }
            top = b.by_pid[&top.ppid];
        }
        let project = project_of_top
            .entry(top.pid)
            .or_insert_with(|| {
                let orphan = top.ppid == 1 && top.pid != 1;
                (orphan || input.supervised.contains(&top.pid)).then(|| (input.project_of_pid)(top.pid)).flatten()
            })
            .clone();
        match project {
            None => loose.push(r),
            Some(project) => {
                let into = if input.supervised.contains(&top.pid) { &mut supervised } else { &mut detached };
                into.entry(project).or_default().push(r.pid);
            }
        }
    }
    for (kind, by_project) in [("detached", &detached), ("service", &supervised)] {
        for (name, pids) in by_project {
            let id = format!("{kind}:{name}");
            let commands = b.commands_of(&id, pids);
            add_to_project(Some(name), group(id, kind, commands));
        }
    }

    let mut topics: Vec<ConsumptionNode> = projects
        .into_iter()
        .map(|(name, sessions)| {
            let mut node = group(format!("project:{name}"), "project", sessions);
            node.title = Some(name).filter(|n| !n.is_empty());
            node
        })
        .collect();
    // What an engine runs with no session registered for it: each tree is a command, never a slice.
    let engine_commands = b.commands_of("service", &under_engine);

    // What the server started for nobody's chat, running or just ended.
    let automation_keys: IndexSet<String> = b.pids_of_key.keys().chain(input.finished.keys()).filter(|k| k.starts_with("automation:")).cloned().collect();
    let mut automations = Vec::new();
    for key in &automation_keys {
        let pids: Vec<i64> = b.pids_of_key.get(key).into_iter().flat_map(|m| m.values().flatten().copied()).collect();
        let mut children = b.commands_of(key, &pids);
        children.extend(b.finished_node(key));
        let mut node = group(key.clone(), "command", children);
        node.title = key.strip_prefix("automation:").map(str::to_string);
        automations.push(node);
    }
    if !automations.is_empty() {
        topics.push(group("automations", "automations", automations));
    }

    // A command that ended for a session with no row (a card gone since): still Topics', on the service row.
    let orphaned = sum(input.finished.iter().map(|(key, cpu)| (!b.placed.contains(key)).then_some(*cpu))).filter(|c| *c != 0.0);
    let mut own_rows: Vec<ConsumptionNode> = service.iter().map(|r| b.process_node(r)).collect();
    own_rows.extend(engine_commands);
    let mut service_rows = fold("service", own_rows, MAX_PROCESSES);
    let ended_pids: Vec<i64> = service.iter().map(|r| r.pid).chain(server_pids).collect();
    service_rows.extend(b.ended_node("service", &ended_pids));
    if let Some(orphaned) = orphaned {
        let mut node = ConsumptionNode::new("service:finished", "ended");
        node.cpu_pct = Some(orphaned / cores);
        service_rows.push(node);
    }
    if !service_rows.is_empty() {
        let mut node = group("service", "service", service_rows);
        node.state = None;
        topics.push(node);
    }
    if !app.is_empty() {
        let mut rows = fold("app", app.iter().map(|r| b.process_node(r)).collect(), MAX_PROCESSES);
        let pids: Vec<i64> = app.iter().map(|r| r.pid).collect();
        rows.extend(b.ended_node("app", &pids));
        let mut node = group("app", "app", rows);
        node.state = None;
        topics.push(node);
    }

    // Outside Topics, by program. What init collected belongs to nobody we can name.
    let mut programs: IndexMap<String, Vec<&AttrRow>> = IndexMap::new();
    for r in loose {
        programs.entry(program_of(&r.command)).or_default().push(r);
    }
    let program_nodes: Vec<ConsumptionNode> = programs
        .into_iter()
        .map(|(name, rows)| {
            let reaped = sum(rows.iter().filter(|r| r.pid != 1).map(|r| input.reaped.get(&r.pid).copied()));
            let mut node = ConsumptionNode::new(format!("program:{name}"), "program");
            node.title = Some(name);
            node.count = Some(rows.len());
            node.mem_mb = Some(rows.iter().map(|r| r.mem_kb).sum::<f64>() / 1024.0);
            node.cpu_pct = b.share(sum(rows.iter().map(|r| r.cpu).chain([reaped])));
            node
        })
        .collect();
    let mut other = group("other", "other", fold("other", program_nodes, MAX_PROGRAMS));
    // Only the state is cleared: as in Bun, the reason the group took stays.
    (other.state, other.started_at) = (None, None);
    let mut measured = group("topics", "topics", topics);
    measured.state = None;

    // Rows and total are two instruments: whatever the cause, the rows never claim more than the machine did.
    let total = input.total_cpu_pct;
    let raw = sum([measured.cpu_pct, other.cpu_pct]);
    let excess = match (total, raw) {
        (Some(total), Some(raw)) => (raw - total).max(0.0),
        _ => 0.0,
    };
    let mut nodes = vec![measured, other];
    if let (true, Some(total), Some(raw)) = (excess > 0.0, total, raw) {
        nodes = within_total(nodes, raw, total);
    }

    let accounted_cpu = sum(nodes.iter().map(|n| n.cpu_pct));
    let accounted_mem = sum(nodes.iter().map(|n| n.mem_mb));
    let collected = b.share(input.reaped.get(&1).copied());
    let loose_cpu = total.zip(accounted_cpu).map(|(total, accounted)| (total - accounted).max(0.0));
    let collected_cpu = loose_cpu.zip(collected).map(|(loose, collected)| collected.min(loose));
    let mut unattributed = ConsumptionNode::new("unattributed", "unattributed");
    unattributed.cpu_pct = loose_cpu;
    unattributed.mem_mb = input.total_mem_mb.zip(accounted_mem).map(|(total, accounted)| (total - accounted).max(0.0));
    if let Some(loose_cpu) = loose_cpu.filter(|_| input.reaped_measured) {
        if let Some(cpu) = collected_cpu {
            let mut node = ConsumptionNode::new("unattributed:collected", "collected");
            node.cpu_pct = Some(cpu);
            unattributed.children.push(node);
        }
        let mut node = ConsumptionNode::new("unattributed:kernel", "kernel");
        node.cpu_pct = Some(loose_cpu - collected_cpu.unwrap_or(0.0));
        unattributed.children.push(node);
    }

    let mut root = ConsumptionNode::new("machine", "machine");
    root.cpu_pct = total;
    root.mem_mb = input.total_mem_mb;
    nodes.sort_by(by_weight);
    nodes.push(unattributed);
    root.children = nodes;
    rounded(&mut root);
    BuiltTree { root, over_pct: total.zip(raw).map(|_| round2(excess)) }
}

fn session_node(b: &mut Builder, s: &SessionConsumption, shares: Vec<ConsumptionNode>) -> ConsumptionNode {
    let reading = b.input.reading;
    let topic_key = s.key.starts_with("topic:").then_some(&s.key);
    let chat_key = topic_key.or_else(|| reading.card_chats.get(&s.key));
    let topic = chat_key.and_then(|k| reading.topics.get(k));
    let is_cloud = b.input.is_cloud;
    let remote = s.remote.iter().enumerate().map(|(i, r)| {
        let mut node = ConsumptionNode::new(format!("{}:remote:{i}", s.key), "command");
        let title: Vec<u16> = redact_command_line(&r.what).encode_utf16().take(MAX_TITLE).collect();
        node.title = Some(String::from_utf16_lossy(&title));
        node.elsewhere = Some(if r.place.as_deref().is_some_and(|p| !p.is_empty() && is_cloud(p)) { "cloud" } else { "pc" });
        node.started_at = r.since;
        node.cpu_pct = r.cpu_pct;
        node.mem_mb = r.mem_mb;
        node.state = Some(NodeState::Working);
        node
    });
    let kind = if s.kind == "chat" && channel_kind_of_icon(topic.and_then(|t| t.icon.as_deref())).is_some() { "channel" } else { s.kind };
    let mut children = b.unit_nodes(&s.key);
    children.extend(shares);
    children.extend(remote);
    let mut built = group(s.key.clone(), kind, children);
    built.title = Some(s.title.clone());
    built.quota_pct = topic.and_then(|t| b.input.quota.get(&t.id).copied());
    built.open = Some(NodeOpen {
        card_id: s.card_id.clone(),
        board_id: s.card_id.as_ref().and(s.board_id.clone()),
        topic_id: topic.map(|t| t.id.clone()),
        session_key: chat_key.cloned(),
        terminal_id: (s.kind == "terminal").then(|| s.key.get("terminal:".len()..).unwrap_or("").to_string()),
    });
    // A session on another machine is marked; what it still holds here is in its children and counts.
    if let Some(machine) = s.machine.as_deref() {
        if built.children.iter().all(|c| c.elsewhere.is_some()) {
            built.elsewhere = Some(if is_cloud(machine) { "cloud" } else { "pc" });
        }
    }
    built.started_at = s.started_at.map(|at| at as f64);
    let queued = built.children.iter().find(|c| c.state == Some(NodeState::Queued));
    let state = if s.awaiting { NodeState::Waiting } else if queued.is_some() { NodeState::Queued } else { NodeState::Working };
    built.reason = (state == NodeState::Queued).then(|| queued.and_then(|q| q.reason)).flatten();
    built.state = Some(state);
    built
}

fn ended_in(n: &ConsumptionNode) -> f64 {
    if n.elsewhere.is_some() {
        0.0
    } else if n.kind == "ended" {
        n.cpu_pct.unwrap_or(0.0)
    } else {
        n.children.iter().map(ended_in).sum()
    }
}

/// Brings the rows back within the measured total. The `ended` rows go first:
/// they are inferred from counters, the others were read on a live process.
/// Only past that is everything scaled alike. Work elsewhere is not touched.
fn within_total(mut nodes: Vec<ConsumptionNode>, raw: f64, total: f64) -> Vec<ConsumptionNode> {
    let ended: f64 = nodes.iter().map(ended_in).sum();
    let keep_ended = if ended > 0.0 { (ended - (raw - total)).max(0.0) / ended } else { 1.0 };
    let live = raw - ended;
    let keep_live = if live > total { total / live } else { 1.0 };
    fn fit(n: &mut ConsumptionNode, keep_ended: f64, keep_live: f64) {
        if n.elsewhere.is_some() {
            return;
        }
        if n.children.is_empty() {
            let keep = if n.kind == "ended" { keep_ended } else { keep_live };
            n.cpu_pct = n.cpu_pct.map(|c| c * keep);
            return;
        }
        n.children.iter_mut().for_each(|c| fit(c, keep_ended, keep_live));
        n.cpu_pct = sum(n.children.iter().filter(|c| c.elsewhere.is_none()).map(|c| c.cpu_pct));
    }
    nodes.iter_mut().for_each(|n| fit(n, keep_ended, keep_live));
    nodes
}

fn round2(n: f64) -> f64 {
    round(n * 100.0) / 100.0
}

fn rounded(n: &mut ConsumptionNode) {
    n.cpu_pct = n.cpu_pct.map(round2);
    n.mem_mb = n.mem_mb.map(round2);
    n.children.iter_mut().for_each(rounded);
}

/// One session's branch: its row by node id, or by the chat key it opens.
pub fn find_branch<'a>(root: &'a ConsumptionNode, key: &str) -> Option<&'a ConsumptionNode> {
    if root.id == key || root.open.as_ref().is_some_and(|o| o.session_key.as_deref() == Some(key)) {
        return Some(root);
    }
    root.children.iter().find_map(|c| find_branch(c, key))
}
