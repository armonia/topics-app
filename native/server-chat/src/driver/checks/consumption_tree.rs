//! The `consumption_tree` parity operation and the job owners it reads.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};

use serde_json::Value;
use topics_server_core::server_jobs::{EndedJob, JobOwner};

use super::{os, out, parse, s, Deps};
use crate::checks::consumption_tree::{QueuedCardRow, QueuedCommand};
use crate::checks::consumption_tree_service::{ConsumptionTreeDeps, ConsumptionTreeService, TreeRow, TreeTable};
use crate::checks::session_consumption::*;

/// One reading per asked session, all from the same service.
pub(super) fn run(a: &Value) -> Result<Value, String> {
    let service = ConsumptionTreeService::default();
    let tree = Tree { args: a, flat: SessionConsumptionService::default(), reads: Cell::new(0) };
    let asked = a["reads"].as_array().into_iter().flatten();
    out(asked.map(|session| service.read(&tree, session.as_str())).collect::<Vec<_>>())
}

pub(super) fn owner(o: &Value) -> JobOwner {
    match o["kind"].as_str() {
        Some("chat") => JobOwner::Chat { session_key: s(&o["sessionKey"]) },
        Some("card") => JobOwner::Card { task_id: s(&o["taskId"]) },
        _ => JobOwner::Automation { name: s(&o["name"]) },
    }
}

/// The consumption tree on tables and sources given as arguments.
struct Tree<'a> {
    args: &'a Value,
    flat: SessionConsumptionService,
    reads: Cell<usize>,
}

impl ConsumptionTreeDeps for Tree<'_> {
    fn table(&self, _: Option<i64>) -> Option<TreeTable> {
        let tables = self.args["tables"].as_array()?;
        let t = tables.get(self.reads.replace(self.reads.get() + 1).min(tables.len().checked_sub(1)?))?;
        let number = |v: &Value| v.as_f64().unwrap_or(0.0);
        let id = |v: &Value| v.as_i64().unwrap_or(0);
        Some(TreeTable {
            at: id(&t["at"]),
            rows: t["rows"]
                .as_array()?
                .iter()
                .map(|r| TreeRow { pid: id(&r["pid"]), ppid: id(&r["ppid"]), mem_kb: number(&r["memKB"]), cpu_seconds: number(&r["cpuSeconds"]), command: s(&r["command"]) })
                .collect(),
            ticks: t["ticks"]["busy"].as_f64().zip(t["ticks"]["total"].as_f64()),
            child_seconds: t["childSeconds"].as_array().map(|c| c.iter().map(|p| (id(&p[0]), number(&p[1]))).collect()),
            roots: parse(&t["roots"]).unwrap_or_default(),
            cores: number(&t["cores"]),
        })
    }
    fn compute(&self, table: &ConsumptionTable, ran_keys: &[String]) -> ConsumptionReading {
        let deps = Deps { args: self.args, now: RefCell::new(self.args["now"].as_i64().unwrap_or(0)) };
        self.flat.compute(&deps, Some(table), ran_keys)
    }
    fn memory_used_mb(&self) -> Option<f64> {
        self.args["memoryMB"].as_f64()
    }
    fn started_at(&self, pid: i64) -> Option<i64> {
        self.args["startedAt"][pid.to_string()].as_i64()
    }
    fn responsible_of(&self, pid: i64) -> Option<i64> {
        self.args["responsible"][pid.to_string()].as_i64()
    }
    fn quota(&self) -> HashMap<String, f64> {
        parse(&self.args["quota"]).unwrap_or_default()
    }
    fn queued_commands(&self) -> Vec<QueuedCommand> {
        let list = self.args["queuedCommands"].as_array().into_iter().flatten();
        list.map(|q| QueuedCommand { pid: q["pid"].as_i64().unwrap_or(0), position: q["position"].as_u64().unwrap_or(0) as usize }).collect()
    }
    fn queued_cards(&self) -> Vec<QueuedCardRow> {
        let list = self.args["queuedCards"].as_array().into_iter().flatten();
        list.map(|c| QueuedCardRow {
            id: s(&c["id"]),
            title: s(&c["title"]),
            project: os(&c["project"]).map(str::to_string),
            board_id: s(&c["boardId"]),
            position: c["position"].as_u64().unwrap_or(0) as usize,
            code: if c["code"] == "memory" { "memory" } else { "node" },
        })
        .collect()
    }
    fn is_cloud(&self, machine: &str) -> bool {
        self.args["cloud"].as_array().is_some_and(|c| c.iter().any(|m| m == machine))
    }
    fn ended_jobs(&self) -> Vec<EndedJob> {
        let id = |v: &Value| v.as_i64().unwrap_or(0);
        let list = self.args["ended"].as_array().into_iter().flatten();
        list.map(|e| EndedJob { pid: id(&e["pid"]), owner: owner(&e["owner"]), reaper: id(&e["reaper"]), cpu_seconds: e["cpuSeconds"].as_f64(), started_at: id(&e["startedAt"]), at: id(&e["at"]) }).collect()
    }
    fn project_of_pid(&self, pid: i64) -> Option<String> {
        os(&self.args["projectOf"][pid.to_string()]).map(str::to_string)
    }
    fn supervised_pids(&self) -> HashSet<i64> {
        parse(&self.args["supervised"]).unwrap_or_default()
    }
}
