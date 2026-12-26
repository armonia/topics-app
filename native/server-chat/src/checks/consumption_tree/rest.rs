//! What no session carries (Topics' own, the app, detached work, the other
//! programs) and the reconciliation with the machine's totals.

use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;

use super::super::session_attribution::{program_of, AttrRow, Owner};
use super::build::{add_to_project, Projects};
use super::nodes::*;
use super::*;

/// Longest list of programs outside Topics.
const MAX_PROGRAMS: usize = 15;

/// A process of the app bundle: `/Topics….app/Contents/`.
fn in_app_bundle(command: &str) -> bool {
    command.match_indices("/Topics").any(|(at, found)| {
        let rest = &command[at + found.len()..];
        let name = &rest[..rest.find('/').unwrap_or(rest.len())];
        name.ends_with(".app") && rest[name.len()..].starts_with("/Contents/")
    })
}

fn stateless(mut n: Node) -> Node {
    n.state = None;
    n.reason = None;
    n
}

/// The two measured halves of the machine.
pub(super) struct Halves {
    topics: Node,
    other: Node,
}

pub(super) fn add_rest<'a>(
    build: &Build<'a, '_>,
    owners: &IndexMap<i64, Owner>,
    engines: &HashMap<&'a str, &'a AttrRow>,
    mut projects: Projects,
) -> Halves {
    let input = build.input;
    let attribution = input.reading.attribution.as_ref();
    // Topics' own processes no session carries: a shared root nobody uses, a project script of nobody.
    let shared_roots: HashSet<&str> = attribution.into_iter().flat_map(|a| a.units.values()).flat_map(|u| u.shares.iter().map(|s| s.root.as_str())).collect();
    let (mut service, mut server_pids, mut under_engine, mut outside, mut app) = (Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new());
    for r in input.rows {
        match owners.get(&r.pid) {
            None => {
                let responsible = (input.responsible_of)(r.pid).filter(|p| *p != 0);
                let bundled = in_app_bundle(&r.command) || responsible.and_then(|p| build.by_pid.get(&p)).is_some_and(|row| in_app_bundle(&row.command));
                if bundled {
                    app.push(r);
                } else {
                    outside.push(r);
                }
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
    for r in outside {
        let mut top: &AttrRow = r;
        for _ in 0..64 {
            if input.supervised.contains(&top.pid) || !outside_pids.contains(&top.ppid) || top.ppid <= 1 {
                break;
            }
            top = build.by_pid[&top.ppid];
        }
        let project = project_of_top
            .entry(top.pid)
            .or_insert_with(|| {
                let orphan = top.ppid == 1 && top.pid != 1;
                if orphan || input.supervised.contains(&top.pid) { (input.project_of_pid)(top.pid) } else { None }
            })
            .clone();
        match project {
            None => loose.push(r),
            Some(p) if input.supervised.contains(&top.pid) => supervised.entry(p).or_default().push(r.pid),
            Some(p) => detached.entry(p).or_default().push(r.pid),
        }
    }
    for (kind, by_project) in [("detached", detached), ("service", supervised)] {
        for (name, pids) in by_project {
            let id = format!("{kind}:{name}");
            let children = build.commands_of(&id, &pids);
            add_to_project(&mut projects, Some(&name), group(id, kind, children));
        }
    }

    let mut topics: Vec<Node> = projects
        .into_iter()
        .map(|(name, sessions)| {
            let mut n = group(format!("project:{name}"), "project", sessions);
            n.title = Some(name).filter(|n| !n.is_empty());
            n
        })
        .collect();
    // What an engine runs with no session registered for it: each tree is a command, never a slice.
    let mut service_rows: Vec<Node> = service.iter().map(|r| build.process_node(r)).collect();
    service_rows.extend(build.commands_of("service", &under_engine));
    let mut service_rows = fold("service", service_rows, MAX_PROCESSES);
    service_rows.extend(build.ended_node("service", service.iter().map(|r| r.pid).chain(server_pids)));
    if !service_rows.is_empty() {
        topics.push(stateless(group("service", "service", service_rows)));
    }
    if !app.is_empty() {
        let mut rows = fold("app", app.iter().map(|r| build.process_node(r)).collect(), MAX_PROCESSES);
        rows.extend(build.ended_node("app", app.iter().map(|r| r.pid)));
        topics.push(stateless(group("app", "app", rows)));
    }

    // Outside Topics, by program. What init collected belongs to nobody we can name.
    let mut programs: IndexMap<String, Vec<&AttrRow>> = IndexMap::new();
    for r in loose {
        programs.entry(program_of(&r.command)).or_default().push(r);
    }
    let program_nodes = programs
        .into_iter()
        .map(|(name, rows)| {
            let reaped = sum(rows.iter().filter(|r| r.pid != 1).map(|r| input.reaped.get(&r.pid).copied()));
            Node {
                count: Some(rows.len()),
                mem_mb: Some(rows.iter().map(|r| r.mem_kb).sum::<f64>() / 1024.0),
                cpu_pct: build.share(sum(rows.iter().map(|r| r.cpu).chain([reaped]))),
                title: Some(name.clone()),
                ..node(format!("program:{name}"), "program")
            }
        })
        .collect();
    let mut other = stateless(group("other", "other", fold("other", program_nodes, MAX_PROGRAMS)));
    other.started_at = None;
    Halves { topics: stateless(group("topics", "topics", topics)), other }
}

pub(super) fn finish(build: &Build, halves: Halves) -> (Node, Option<f64>) {
    let input = build.input;
    // Rows and total are two instruments: whatever the cause, the rows never claim more than the machine did.
    let total = input.total_cpu_pct;
    let raw = sum([halves.topics.cpu_pct, halves.other.cpu_pct]);
    let excess = total.zip(raw).map_or(0.0, |(total, raw)| (raw - total).max(0.0));
    let mut two = vec![halves.topics, halves.other];
    if let Some((total, raw)) = total.zip(raw).filter(|_| excess > 0.0) {
        two = within_total(two, raw, total);
    }

    let accounted_cpu = sum(two.iter().map(|n| n.cpu_pct));
    let accounted_mem = sum(two.iter().map(|n| n.mem_mb));
    let collected = build.share(input.reaped.get(&1).copied());
    let loose_cpu = total.zip(accounted_cpu).map(|(t, a)| (t - a).max(0.0));
    let collected_cpu = loose_cpu.zip(collected).map(|(l, c)| c.min(l));
    let mut unattributed = Node {
        cpu_pct: loose_cpu,
        mem_mb: input.total_mem_mb.zip(accounted_mem).map(|(t, a)| (t - a).max(0.0)),
        ..node("unattributed", "unattributed")
    };
    if let Some(loose_cpu) = loose_cpu.filter(|_| input.reaped_measured) {
        unattributed.children.extend(collected_cpu.map(|c| Node { cpu_pct: Some(c), ..node("unattributed:collected", "collected") }));
        unattributed.children.push(Node { cpu_pct: Some(loose_cpu - collected_cpu.unwrap_or(0.0)), ..node("unattributed:kernel", "kernel") });
    }

    two.sort_by(by_weight);
    two.push(unattributed);
    let root = Node { cpu_pct: total, mem_mb: input.total_mem_mb, children: two, ..node("machine", "machine") };
    (rounded(root), total.zip(raw).map(|_| round2(excess)))
}
