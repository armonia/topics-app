//! `server/lib/consumption-tree.ts`: the machine as a tree. One computation of
//! the consumption, on a table whose CPU was measured over one window, nested as
//! machine -> Topics and the rest -> project -> session -> sub-agent -> command
//! -> process. Every level under the root is the sum of its children; what no
//! process accounts for is a row of its own, never spread over the others.
//!
//! Not carried over: the rows of the commands the server started for nobody's
//! chat that have since ended, for this server keeps no register of them.

use std::cmp::Ordering;

use serde::{Deserialize, Serialize};

use super::util::round;

mod build;
mod nodes;
mod rest;

pub use build::{build_consumption_tree, TreeInput};

#[derive(Debug, Clone, Serialize)]
pub struct QueueReason {
    pub code: &'static str,
    pub position: usize,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeOpen {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub card_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub board_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal_id: Option<String>,
}

/// `ConsumptionNode` of `shared/consumption-tree.ts`; null = not measured.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Node {
    pub id: String,
    pub kind: &'static str,
    pub title: Option<String>,
    pub cpu_pct: Option<f64>,
    #[serde(rename = "memMB")]
    pub mem_mb: Option<f64>,
    pub started_at: Option<i64>,
    pub state: Option<&'static str>,
    pub reason: Option<QueueReason>,
    pub quota_pct: Option<f64>,
    pub elsewhere: Option<&'static str>,
    pub count: Option<usize>,
    pub open: Option<NodeOpen>,
    pub children: Vec<Node>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct QueuedCommand {
    pub pid: i64,
    pub position: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedCard {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub project: Option<String>,
    pub board_id: String,
    pub position: usize,
    /// `memory` or `node`.
    pub code: String,
}

fn node(id: impl Into<String>, kind: &'static str) -> Node {
    Node { id: id.into(), kind, ..Default::default() }
}

fn sum(values: impl IntoIterator<Item = Option<f64>>) -> Option<f64> {
    values.into_iter().fold(None, |acc, v| match v {
        Some(v) => Some(acc.unwrap_or(0.0) + v),
        None => acc,
    })
}

fn by_weight(a: &Node, b: &Node) -> Ordering {
    let weight = |n: &Node| n.cpu_pct.unwrap_or(0.0) * 1e9 + n.mem_mb.unwrap_or(0.0);
    // `localeCompare` on the ids: letters before their case.
    weight(b).total_cmp(&weight(a)).then_with(|| a.id.to_lowercase().cmp(&b.id.to_lowercase()).then_with(|| b.id.cmp(&a.id)))
}

const STATE_RANK: [&str; 4] = ["working", "queued", "waiting", "idle"];

/// A parent is its children: sums what runs here, takes the earliest start and the busiest state.
fn group(id: impl Into<String>, kind: &'static str, mut children: Vec<Node>) -> Node {
    let cpu_pct = sum(children.iter().filter(|c| c.elsewhere.is_none()).map(|c| c.cpu_pct));
    let mem_mb = sum(children.iter().filter(|c| c.elsewhere.is_none()).map(|c| c.mem_mb));
    let started_at = children.iter().filter_map(|c| c.started_at).min();
    let state = STATE_RANK.into_iter().find(|s| children.iter().any(|c| c.state == Some(*s)));
    let reason = if state == Some("queued") { children.iter().find_map(|c| c.reason.clone()) } else { None };
    children.sort_by(by_weight);
    Node { cpu_pct, mem_mb, started_at, state, reason, children, ..node(id, kind) }
}

/// Keeps the heaviest `max` rows and folds the others into one, so the parent's sum does not change.
fn fold(id: &str, mut rows: Vec<Node>, max: usize) -> Vec<Node> {
    rows.sort_by(by_weight);
    if rows.len() <= max + 1 {
        return rows;
    }
    let rest = rows.split_off(max);
    rows.push(Node {
        cpu_pct: sum(rest.iter().map(|r| r.cpu_pct)),
        mem_mb: sum(rest.iter().map(|r| r.mem_mb)),
        count: Some(rest.iter().map(|r| r.count.unwrap_or(1)).sum()),
        ..node(format!("{id}:more"), "more")
    });
    rows
}

/// Brings the rows back within the measured total. The `ended` rows go first:
/// they are inferred from counters, the others were read on a live process.
/// Only past that is everything scaled alike. Work elsewhere is not touched.
fn within_total(nodes: Vec<Node>, raw: f64, total: f64) -> Vec<Node> {
    fn ended_in(n: &Node) -> f64 {
        if n.elsewhere.is_some() {
            0.0
        } else if n.kind == "ended" {
            n.cpu_pct.unwrap_or(0.0)
        } else {
            n.children.iter().map(ended_in).sum()
        }
    }
    fn fit(mut n: Node, keep_ended: f64, keep_live: f64) -> Node {
        if n.elsewhere.is_some() {
            return n;
        }
        if n.children.is_empty() {
            let keep = if n.kind == "ended" { keep_ended } else { keep_live };
            n.cpu_pct = n.cpu_pct.map(|c| c * keep);
            return n;
        }
        n.children = n.children.into_iter().map(|c| fit(c, keep_ended, keep_live)).collect();
        n.cpu_pct = sum(n.children.iter().filter(|c| c.elsewhere.is_none()).map(|c| c.cpu_pct));
        n
    }
    let ended: f64 = nodes.iter().map(ended_in).sum();
    let keep_ended = if ended > 0.0 { (ended - (raw - total)).max(0.0) / ended } else { 1.0 };
    let live = raw - ended;
    let keep_live = if live > total { total / live } else { 1.0 };
    nodes.into_iter().map(|n| fit(n, keep_ended, keep_live)).collect()
}

fn round2(n: f64) -> f64 {
    round(n * 100.0) / 100.0
}

fn rounded(mut n: Node) -> Node {
    n.cpu_pct = n.cpu_pct.map(round2);
    n.mem_mb = n.mem_mb.map(round2);
    n.children = n.children.into_iter().map(rounded).collect();
    n
}

/// One session's branch: its row by node id, or by the chat key it opens.
pub fn find_branch<'a>(root: &'a Node, key: &str) -> Option<&'a Node> {
    if root.id == key || root.open.as_ref().and_then(|o| o.session_key.as_deref()) == Some(key) {
        return Some(root);
    }
    root.children.iter().find_map(|c| find_branch(c, key))
}
