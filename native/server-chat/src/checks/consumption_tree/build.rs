//! `buildConsumptionTree`: who goes under whom, up to the sessions.

use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;

use super::super::session_attribution::{AttrRow, Owner};
use super::super::session_consumption::ConsumptionReading;
use super::super::shared_session_consumption::SessionConsumption;
use super::nodes::*;
use super::rest::{add_rest, finish};
use super::*;

pub struct TreeInput<'a> {
    pub reading: &'a ConsumptionReading,
    /// The table the reading was computed on: `cpu` in % of one core.
    pub rows: &'a [AttrRow],
    pub cores: f64,
    /// CPU of ended processes by the live pid that reaped them, % of one core.
    pub reaped: &'a HashMap<i64, f64>,
    /// False when the table could not say what ended processes used.
    pub reaped_measured: bool,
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
    pub queued_cards: &'a [QueuedCard],
    pub is_cloud: &'a dyn Fn(&str) -> bool,
    pub is_channel: &'a dyn Fn(Option<&str>) -> bool,
    pub redact: &'a dyn Fn(&str) -> String,
}

/// The rows of each project, in the order the projects were met; "" is no project.
pub(super) type Projects = IndexMap<String, Vec<Node>>;

pub(super) fn add_to_project(projects: &mut Projects, project: Option<&str>, n: Node) {
    projects.entry(project.unwrap_or_default().to_string()).or_default().push(n);
}

/// What every session row is built from.
struct Sessions<'a, 'b, 'c> {
    build: &'c Build<'a, 'b>,
    pids_of_key: PidsOfKey,
    engines: &'c HashMap<&'a str, &'a AttrRow>,
}

impl Sessions<'_, '_, '_> {
    fn share_nodes(&self, unit: &str) -> Vec<Node> {
        let attribution = self.build.input.reading.attribution.as_ref();
        let shares = attribution.and_then(|a| a.units.get(unit)).map(|u| u.shares.as_slice()).unwrap_or_default();
        shares
            .iter()
            .filter_map(|s| {
                let engine = self.engines.get(s.root.as_str())?;
                Some(Node {
                    title: Some(s.root.clone()),
                    cpu_pct: self.build.share(engine.cpu.map(|c| c / s.of as f64)),
                    mem_mb: Some(engine.mem_kb / s.of as f64 / 1024.0),
                    count: Some(s.of),
                    ..node(format!("{unit}:share:{}", s.root), "share")
                })
            })
            .collect()
    }

    fn live(&self, s: &SessionConsumption) -> Node {
        let input = self.build.input;
        let reading = input.reading;
        let topic_key = s.key.starts_with("topic:").then_some(s.key.as_str());
        let chat_key = topic_key.or_else(|| reading.card_chats.get(&s.key).map(String::as_str));
        let topic = chat_key.and_then(|k| reading.topics.get(k));
        let remote = s.remote.iter().enumerate().map(|(i, r)| Node {
            title: Some((input.redact)(&r.what).chars().take(MAX_TITLE).collect()),
            elsewhere: Some(if r.place.as_deref().is_some_and(|w| !w.is_empty() && (input.is_cloud)(w)) { "cloud" } else { "pc" }),
            started_at: r.since.map(|v| v as i64),
            cpu_pct: r.cpu_pct,
            mem_mb: r.mem_mb,
            state: Some("working"),
            ..node(format!("{}:remote:{i}", s.key), "command")
        });
        let kind = if s.kind == "chat" && (input.is_channel)(topic.and_then(|t| t.icon.as_deref())) { "channel" } else { s.kind };
        let mut children = unit_nodes(self.build, &self.pids_of_key, &s.key);
        children.extend(self.share_nodes(&s.key));
        children.extend(remote);
        let mut built = group(s.key.clone(), kind, children);
        built.title = Some(s.title.clone());
        built.quota_pct = topic.and_then(|t| input.quota.get(&t.id).copied());
        let card_id = s.card_id.clone().filter(|c| !c.is_empty());
        built.open = Some(NodeOpen {
            board_id: card_id.as_ref().and(s.board_id.clone()).filter(|b| !b.is_empty()),
            card_id,
            topic_id: topic.map(|t| t.id.clone()),
            session_key: chat_key.map(str::to_string),
            terminal_id: (s.kind == "terminal").then(|| s.key.get("terminal:".len()..).unwrap_or_default().to_string()),
        });
        // A session on another machine is marked; what it still holds here is in its children and counts.
        if let Some(machine) = &s.machine {
            if built.children.iter().all(|c| c.elsewhere.is_some()) {
                built.elsewhere = Some(if (input.is_cloud)(machine) { "cloud" } else { "pc" });
            }
        }
        built.started_at = s.started_at;
        let queued = built.children.iter().find(|c| c.state == Some("queued")).map(|c| c.reason.clone());
        built.state = Some(if s.state == "waiting" { "waiting" } else if queued.is_some() { "queued" } else { "working" });
        built.reason = queued.flatten().filter(|_| built.state == Some("queued"));
        built
    }

    fn idle(&self, i: &super::super::session_consumption::IdleRow) -> Node {
        let input = self.build.input;
        let topic = i.topic_key.as_deref().and_then(|k| input.reading.topics.get(k));
        let kind = if (input.is_channel)(topic.and_then(|t| t.icon.as_deref())) {
            "channel"
        } else if i.key.starts_with("terminal:") {
            "terminal"
        } else {
            "chat"
        };
        let mut children = unit_nodes(self.build, &self.pids_of_key, &i.key);
        children.extend(self.share_nodes(&i.key));
        let mut built = group(i.key.clone(), kind, children);
        built.title = Some(i.title.clone());
        built.quota_pct = topic.and_then(|t| input.quota.get(&t.id).copied());
        built.open = Some(NodeOpen { topic_id: topic.map(|t| t.id.clone()), session_key: i.topic_key.clone(), ..Default::default() });
        // No output and no turn, yet a command of its own may still be burning: the rows say which.
        built.state.get_or_insert("idle");
        if built.state == Some("waiting") {
            built.state = Some("idle");
        }
        built
    }
}

fn queued_card(c: &QueuedCard) -> Node {
    let code = if c.code == "memory" { "memory" } else { "node" };
    Node {
        title: Some(c.title.clone()),
        state: Some("queued"),
        reason: Some(QueueReason { code, position: c.position }),
        open: Some(NodeOpen { card_id: Some(c.id.clone()), board_id: Some(c.board_id.clone()), ..Default::default() }),
        ..node(format!("card:{}", c.id), "card")
    }
}

/// The root and, when both totals were measured, how far the rows were over the machine's.
pub fn build_consumption_tree(input: &TreeInput) -> (Node, Option<f64>) {
    let reading = input.reading;
    let by_pid: HashMap<i64, &AttrRow> = input.rows.iter().map(|r| (r.pid, r)).collect();
    let no_owners = IndexMap::new();
    let owners = reading.attribution.as_ref().map_or(&no_owners, |a| &a.owners);

    let mut queued_under = HashMap::new();
    for q in input.queued_commands {
        // The waiter and everything above it up to its head: command row and session read as queued.
        let mut pid = Some(q.pid);
        for _ in 0..64 {
            let Some(row) = pid.and_then(|p| by_pid.get(&p)) else { break };
            queued_under.insert(row.pid, q.position);
            pid = Some(row.ppid);
        }
    }
    let build = Build { input, by_pid, queued_under };

    let mut pids_of_key: PidsOfKey = IndexMap::new();
    for (&pid, owner) in owners {
        let Owner::Unit { unit, head } = owner else { continue };
        let key = reading.heads.get(head).map_or_else(|| unit.clone(), |h| h.key.clone());
        pids_of_key.entry(unit.clone()).or_default().entry(key).or_default().push(pid);
    }

    // A session's slice is of the engine alone: what the engine runs is a command of its own.
    let mut engines: HashMap<&str, &AttrRow> = HashMap::new();
    for r in input.rows {
        let Some(Owner::Root(id)) = owners.get(&r.pid) else { continue };
        if !matches!(owners.get(&r.ppid), Some(Owner::Root(above)) if above == id) {
            engines.insert(id, r);
        }
    }

    let mut projects = Projects::new();
    let sessions = Sessions { build: &build, pids_of_key, engines: &engines };
    for s in &reading.answer.sessions {
        add_to_project(&mut projects, s.project.as_deref(), sessions.live(s));
    }
    for i in &reading.idle {
        add_to_project(&mut projects, i.project.as_deref(), sessions.idle(i));
    }
    for c in input.queued_cards {
        add_to_project(&mut projects, c.project.as_deref(), queued_card(c));
    }
    let rest = add_rest(&build, owners, &engines, projects);
    finish(&build, rest)
}
