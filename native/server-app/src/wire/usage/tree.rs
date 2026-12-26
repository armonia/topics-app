//! `GET /api/usage/consumption/tree` (`services/consumption-tree.ts`): the whole
//! machine as a tree, computed when somebody looks. One window for everything,
//! so the rows can be checked against the machine: a process born inside it
//! brings all its CPU, one that ended inside it is read on the parent that
//! reaped it. The nesting is `checks::consumption_tree`, the billing is the
//! flat view's own.

use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};

use serde_json::{json, Value};
use topics_server_chat::checks::consumption_tree::{find_branch, Node};
use topics_server_chat::checks::session_attribution::AttrRow;
use topics_server_chat::checks::session_consumption::ConsumptionTable;
use topics_server_metering::machine::reaped_cpu::{pid_is_gone, read_child_cpu_seconds, ReapRow, ReapedByPid};

/// A base older than this would average a long past into "now".
const MAX_WINDOW_MS: i64 = 60_000;
/// Tables closer than this give too few ticks to divide.
const MIN_WINDOW_MS: i64 = 1_000;

/// One process of the fleet's table.
pub(super) struct TreeRow {
    pub pid: i64,
    pub ppid: i64,
    pub mem_kb: f64,
    pub cpu_seconds: f64,
    pub command: String,
}

/// The processor's busy and total ticks since boot.
#[derive(Clone, Copy)]
pub(super) struct Ticks {
    pub busy: f64,
    pub total: f64,
}

pub(super) struct TreeTable {
    pub at: i64,
    pub rows: Vec<TreeRow>,
    pub ticks: Option<Ticks>,
    pub roots: Vec<topics_server_chat::checks::session_attribution::AttrRoot>,
    pub cores: f64,
}

/// What the window says about a table: rows with their CPU, what ended processes
/// used, how long the window was and how busy the machine was in it.
pub(super) struct Measured {
    pub at: i64,
    pub table: ConsumptionTable,
    pub window_s: Option<f64>,
    pub total_cpu_pct: Option<f64>,
    pub reaped: HashMap<i64, f64>,
    pub reaped_measured: bool,
}

struct Base {
    at: i64,
    cpu_seconds: HashMap<i64, f64>,
    ticks: Option<Ticks>,
    counted_reaped: bool,
}

#[derive(Default)]
pub(super) struct Window {
    prev: Option<Base>,
    reaped: ReapedByPid,
}

impl Window {
    /// Whether `at` is too close to the base to say anything new.
    pub fn too_soon(&self, at: i64) -> bool {
        self.prev.as_ref().is_some_and(|p| at - p.at < MIN_WINDOW_MS)
    }

    /// Measures `table` against the previous one and keeps it as the next base.
    pub fn advance(&mut self, table: TreeTable, child_seconds: impl Fn(i64) -> Option<f64>, gone: impl Fn(i64) -> bool) -> Measured {
        let base = self.prev.take().filter(|p| table.at - p.at <= MAX_WINDOW_MS);
        let window_s = base.as_ref().map(|b| (table.at - b.at) as f64 / 1000.0);
        let rows: Vec<AttrRow> = table
            .rows
            .iter()
            .map(|r| {
                // A pid the base did not list (or one recycled) started inside the window: all its CPU is in it.
                let was = base.as_ref().and_then(|b| b.cpu_seconds.get(&r.pid)).copied();
                let spent = was.filter(|w| *w <= r.cpu_seconds).map_or(r.cpu_seconds, |w| r.cpu_seconds - w);
                AttrRow { pid: r.pid, ppid: r.ppid, mem_kb: r.mem_kb, command: r.command.clone(), cpu: window_s.map(|dt| spent / dt * 100.0) }
            })
            .collect();
        if base.is_none() {
            self.reaped.reset();
        }
        let counted: HashMap<i64, f64> = table.rows.iter().filter_map(|r| Some((r.pid, child_seconds(r.pid)?))).collect();
        let reap: Vec<ReapRow> = table.rows.iter().map(|r| ReapRow { pid: r.pid, ppid: r.ppid, cpu_seconds: r.cpu_seconds }).collect();
        let seconds = self.reaped.observe(&reap, |pid| counted.get(&pid).copied(), gone);
        let reaped = seconds.into_iter().map(|(pid, s)| (pid, window_s.map_or(0.0, |dt| s / dt * 100.0))).collect();
        // Unrounded: the reconciliation needs the fraction.
        let total_cpu_pct = base.as_ref().and_then(|b| Some((b.ticks?, table.ticks?))).filter(|(a, b)| b.total > a.total).map(|(a, b)| ((b.busy - a.busy) / (b.total - a.total) * 100.0).clamp(0.0, 100.0));
        let reaped_measured = !counted.is_empty() && base.as_ref().is_some_and(|b| b.counted_reaped);
        self.prev = Some(Base {
            at: table.at,
            cpu_seconds: table.rows.iter().map(|r| (r.pid, r.cpu_seconds)).collect(),
            ticks: table.ticks,
            counted_reaped: !counted.is_empty(),
        });
        let table_at = table.at;
        Measured { at: table_at, table: ConsumptionTable { rows, roots: table.roots, cores: table.cores }, window_s, total_cpu_pct, reaped, reaped_measured }
    }
}

/// The last tree computed.
#[derive(Clone)]
pub(super) struct Tree {
    pub at: i64,
    pub window_s: Option<f64>,
    pub root: Node,
    pub over_pct: Option<f64>,
}

/// One per process: the window's base is memory, and N viewers share one computation.
#[derive(Default)]
pub struct ConsumptionTree(Mutex<State>);

#[derive(Default)]
struct State {
    window: Window,
    last: Option<Tree>,
}

impl ConsumptionTree {
    /// Computes on the table of `source` unless the last answer is still fresh. Blocking.
    pub(super) fn read(&self, table: Option<TreeTable>, build: impl FnOnce(Measured) -> Option<(Node, Option<f64>)>) -> Option<Tree> {
        let table = table?;
        let mut state = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(last) = state.last.as_ref().filter(|_| state.window.too_soon(table.at)) {
            return Some(last.clone());
        }
        let measured = state.window.advance(table, read_child_cpu_seconds, pid_is_gone);
        let (at, window_s) = (measured.at, measured.window_s);
        let (root, over_pct) = build(measured)?;
        let tree = Tree { at, window_s, root, over_pct };
        state.last = Some(tree.clone());
        Some(tree)
    }
}

/// The body: the whole tree, or the branch of one session (a node id or a chat key).
pub(super) fn answer(tree: Option<Tree>, session: Option<&str>, now: i64) -> Value {
    let Some(tree) = tree else { return json!({ "at": now, "windowS": null, "root": null, "overPct": null }) };
    let (root, over_pct) = match session {
        None => (Some(&tree.root), tree.over_pct),
        Some(session) => (find_branch(&tree.root, session), None),
    };
    json!({ "at": tree.at, "windowS": tree.window_s, "root": root, "overPct": over_pct })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table(at: i64, rows: &[(i64, f64)], busy: f64) -> TreeTable {
        let row = |&(pid, cpu_seconds): &(i64, f64)| TreeRow { pid, ppid: 1, mem_kb: 1024.0, cpu_seconds, command: format!("p{pid}") };
        TreeTable { at, rows: rows.iter().map(row).collect(), ticks: Some(Ticks { busy, total: at as f64 / 10.0 }), roots: Vec::new(), cores: 4.0 }
    }

    #[test]
    fn the_cpu_is_what_was_spent_inside_the_window() {
        let mut window = Window::default();
        let first = window.advance(table(10_000, &[(2, 5.0), (3, 1.0)], 0.0), |_| None, |_| false);
        assert_eq!((first.window_s, first.total_cpu_pct, first.table.rows[0].cpu), (None, None, None));
        assert!(window.too_soon(10_500) && !window.too_soon(11_000));
        // Ten seconds: pid 2 spent 1 s, pid 3 was recycled and pid 4 is new, both count whole.
        let second = window.advance(table(20_000, &[(2, 6.0), (3, 0.5), (4, 2.0)], 250.0), |_| None, |_| false);
        let cpu: Vec<Option<f64>> = second.table.rows.iter().map(|r| r.cpu).collect();
        assert_eq!((second.window_s, cpu), (Some(10.0), vec![Some(10.0), Some(5.0), Some(20.0)]));
        assert_eq!((second.total_cpu_pct, second.reaped_measured), (Some(25.0), false));
        // A base older than a minute is not one.
        let late = window.advance(table(90_000, &[(2, 7.0)], 300.0), |_| None, |_| false);
        assert_eq!((late.window_s, late.total_cpu_pct), (None, None));
    }
}
