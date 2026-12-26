//! The rows under one session: processes, commands, sub-agents.

use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;

use super::super::session_attribution::{program_of, AttrRow};
use super::build::TreeInput;
use super::*;

/// Longest list of processes under a command.
pub(super) const MAX_PROCESSES: usize = 12;
pub(super) const MAX_TITLE: usize = 140;
/// A process or command below this share of one core is waiting, not working.
const BUSY_CORE_PCT: f64 = 1.0;

pub(super) struct Build<'a, 'b> {
    pub input: &'b TreeInput<'a>,
    pub by_pid: HashMap<i64, &'a AttrRow>,
    /// The pids waiting for a slot, with their place in the line.
    pub queued_under: HashMap<i64, usize>,
}

impl<'a> Build<'a, '_> {
    pub(super) fn share(&self, core_cpu: Option<f64>) -> Option<f64> {
        core_cpu.map(|c| c / self.input.cores)
    }

    fn state_of(&self, pid: i64, core_cpu: Option<f64>, n: &mut Node) {
        if let Some(&position) = self.queued_under.get(&pid) {
            n.state = Some("queued");
            n.reason = Some(QueueReason { code: "check-slot", position });
        } else {
            n.state = core_cpu.map(|c| if c >= BUSY_CORE_PCT { "working" } else { "waiting" });
            n.reason = None;
        }
    }

    pub(super) fn process_node(&self, r: &AttrRow) -> Node {
        let mut n = Node {
            title: Some(program_of(&r.command)),
            cpu_pct: self.share(r.cpu),
            mem_mb: Some(r.mem_kb / 1024.0),
            started_at: (self.input.started_at)(r.pid),
            ..node(format!("pid:{}", r.pid), "process")
        };
        self.state_of(r.pid, r.cpu, &mut n);
        n
    }

    pub(super) fn ended_node(&self, id: &str, pids: impl IntoIterator<Item = i64>) -> Option<Node> {
        let cpu = sum(pids.into_iter().map(|pid| self.input.reaped.get(&pid).copied()))?;
        (cpu != 0.0).then(|| Node { cpu_pct: Some(cpu / self.input.cores), ..node(format!("{id}:ended"), "ended") })
    }

    fn command_node(&self, root_pid: i64, rows: &[&AttrRow]) -> Node {
        let id = format!("cmd:{root_pid}");
        let top = self.by_pid[&root_pid];
        let title: String = (self.input.redact)(&top.command).chars().take(MAX_TITLE).collect();
        let mut children = fold(&id, rows.iter().map(|r| self.process_node(r)).collect(), MAX_PROCESSES);
        children.extend(self.ended_node(&id, rows.iter().map(|r| r.pid)));
        let mut n = group(id, "command", children);
        n.title = Some(title);
        self.state_of(root_pid, sum(rows.iter().map(|r| r.cpu)), &mut n);
        n
    }

    /// The processes one key registered, as commands; an agent's own process stays a row beside them.
    pub(super) fn commands_of(&self, id_prefix: &str, pids: &[i64]) -> Vec<Node> {
        let mine: HashSet<i64> = pids.iter().copied().collect();
        let mut kids: HashMap<i64, Vec<i64>> = HashMap::new();
        let mut tops = Vec::new();
        for &pid in pids {
            let ppid = self.by_pid[&pid].ppid;
            if mine.contains(&ppid) {
                kids.entry(ppid).or_default().push(pid);
            } else {
                tops.push(pid);
            }
        }
        let with_descendants = |from: i64| -> Vec<&AttrRow> {
            let (mut out, mut stack, mut seen) = (Vec::new(), vec![from], HashSet::new());
            while let Some(pid) = stack.pop() {
                if !seen.insert(pid) {
                    continue;
                }
                out.push(self.by_pid[&pid]);
                stack.extend(kids.get(&pid).into_iter().flatten().copied());
            }
            out
        };
        let mut out = Vec::new();
        for top in tops {
            if !self.input.reading.heads.get(&top).is_some_and(|h| h.agent) {
                out.push(self.command_node(top, &with_descendants(top)));
                continue;
            }
            out.push(self.process_node(self.by_pid[&top]));
            out.extend(self.ended_node(&format!("{id_prefix}:agent:{top}"), [top]));
            for &kid in kids.get(&top).into_iter().flatten() {
                out.push(self.command_node(kid, &with_descendants(kid)));
            }
        }
        out
    }
}

/// Which pids each registering key holds, per unit: the sub-agents are told apart here.
pub(super) type PidsOfKey = IndexMap<String, IndexMap<String, Vec<i64>>>;

fn subagent_node(build: &Build, key: &str, keys: Option<&IndexMap<String, Vec<i64>>>, depth: u8) -> Node {
    let reading = build.input.reading;
    // Only keys of the list are asked for.
    let s = reading.subagents.iter().find(|s| s.key == key);
    let id = format!("sub:{key}");
    let mut children = build.commands_of(&id, keys.and_then(|k| k.get(key)).map_or(&[][..], Vec::as_slice));
    if depth < 4 {
        children.extend(reading.subagents.iter().filter(|c| c.parent_key == key).map(|c| subagent_node(build, &c.key, keys, depth + 1)));
    }
    let mut built = group(id, "subagent", children);
    built.title = s.map(|s| s.name.clone());
    built.open = Some(NodeOpen { session_key: Some(key.to_string()), ..Default::default() });
    // Marked as away only when nothing of it runs here: what does is part of this machine's sums.
    if built.children.iter().all(|c| c.elsewhere.is_some()) {
        built.elsewhere = s.and_then(|s| s.machine.as_deref()).map(|m| if (build.input.is_cloud)(m) { "cloud" } else { "pc" });
    }
    built.state.get_or_insert("working");
    built.started_at = s.and_then(|s| s.started_at).or(built.started_at);
    built
}

pub(super) fn unit_nodes(build: &Build, pids_of_key: &PidsOfKey, unit: &str) -> Vec<Node> {
    let reading = build.input.reading;
    let keys = pids_of_key.get(unit);
    let subagent = |key: &str| reading.subagents.iter().find(|s| s.key == key);
    let mut out = Vec::new();
    for (key, pids) in keys.into_iter().flatten() {
        if subagent(key).is_none() {
            out.extend(build.commands_of(unit, pids));
        }
    }
    // The key a sub-agent hangs from inside a unit: itself or the topmost one that is not a sub-agent.
    let root_key_of = |key: &str| {
        let mut k = key.to_string();
        for _ in 0..8 {
            let Some(s) = subagent(&k) else { break };
            k = s.parent_key.clone();
        }
        k
    };
    // Its sub-agents, with processes or without (a native one runs inside the server).
    let chat = reading.card_chats.get(unit).map_or(unit, String::as_str);
    let spawners: HashSet<String> = [unit, chat].into_iter().chain(keys.into_iter().flat_map(|k| k.keys().map(String::as_str))).map(root_key_of).collect();
    for s in &reading.subagents {
        if subagent(&s.parent_key).is_none() && spawners.contains(&s.parent_key) {
            out.push(subagent_node(build, &s.key, keys, 0));
        }
    }
    out
}
