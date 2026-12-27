//! `server/services/swap-freeze-ledger.ts`: no pid is ever SIGSTOPped unless it
//! is already on disk, so a server that dies mid-freeze can be undone at boot.
//!
//! The state stays a JSON value: a ledger written by either server keeps every
//! field and its order.

use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;

use serde_json::{json, Value};

use super::js::num;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LedgerPidRef {
    pub pid: i64,
    /// `ps -o lstart=`: the same pid started at another time is another process.
    pub lstart: String,
}

pub struct LedgerTree {
    pub tree_id: String,
    pub session_key: String,
    pub frozen_at: f64,
    pub root: LedgerPidRef,
}

pub struct LedgerBatch {
    /// `(pgid, leader lstart)`.
    pub groups: Vec<(i64, String)>,
    pub pids: Vec<LedgerPidRef>,
}

pub trait LedgerIo {
    /// The file's text, or `None` when there is none.
    fn read(&self) -> Result<Option<String>, String>;
    /// Atomic: tmp, fsync, rename.
    fn write(&self, text: &str) -> Result<(), String>;
    fn log(&self, line: &str);
}

/// The production IO: one file under the data dir.
pub struct FileLedgerIo<L: Fn(&str)> {
    pub path: PathBuf,
    pub log: L,
}

impl<L: Fn(&str)> LedgerIo for FileLedgerIo<L> {
    fn read(&self) -> Result<Option<String>, String> {
        match std::fs::read(&self.path) {
            Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
            Err(e) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }
    fn write(&self, text: &str) -> Result<(), String> {
        let run = || -> std::io::Result<()> {
            if let Some(dir) = self.path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let mut tmp = self.path.clone().into_os_string();
            tmp.push(".tmp");
            let mut file = std::fs::File::create(&tmp)?;
            file.write_all(text.as_bytes())?;
            file.sync_all()?;
            drop(file);
            std::fs::rename(&tmp, &self.path)
        };
        run().map_err(|e| e.to_string())
    }
    fn log(&self, line: &str) {
        (self.log)(line);
    }
}

fn empty() -> Value {
    json!({ "v": 1, "active": [], "counts": [] })
}

fn ref_json(r: &LedgerPidRef) -> Value {
    json!({ "pid": r.pid, "lstart": r.lstart })
}

fn same_ref(value: &Value, r: &LedgerPidRef) -> bool {
    value["pid"].as_i64() == Some(r.pid) && value["lstart"].as_str() == Some(&r.lstart)
}

fn read_ref(value: &Value) -> Option<LedgerPidRef> {
    Some(LedgerPidRef { pid: value["pid"].as_i64()?, lstart: value["lstart"].as_str()?.to_owned() })
}

pub struct SwapFreezeLedger<I: LedgerIo> {
    pub io: I,
    state: Value,
}

impl<I: LedgerIo> SwapFreezeLedger<I> {
    pub fn new(io: I) -> Self {
        let state = read_ledger(&io);
        SwapFreezeLedger { io, state }
    }

    pub fn snapshot(&self) -> Value {
        self.state.clone()
    }

    fn flush(&self) {
        if let Err(e) = self.io.write(&self.state.to_string()) {
            self.io.log(&format!("[freeze] ledger write failed: {e}"));
        }
    }

    fn list(&mut self, key: &str) -> &mut Vec<Value> {
        // `read_ledger` only lets through a state where both keys are arrays.
        match &mut self.state[key] {
            Value::Array(list) => list,
            other => {
                *other = json!([]);
                match other {
                    Value::Array(list) => list,
                    _ => unreachable!("just assigned an array"),
                }
            }
        }
    }

    pub fn begin(&mut self, tree: LedgerTree) {
        let id = tree.tree_id.clone();
        let active = self.list("active");
        active.retain(|t| t["treeId"].as_str() != Some(&id));
        active.push(json!({ "treeId": id, "sessionKey": tree.session_key, "frozenAt": num(tree.frozen_at), "root": ref_json(&tree.root), "batches": [] }));
        self.flush();
    }

    /// Records a batch and flushes it. The caller signals only after this returns `Ok`.
    pub fn add_batch(&mut self, tree_id: &str, batch: &LedgerBatch) -> Result<(), String> {
        let unopened = || format!("[freeze] batch for an unopened tree {tree_id}");
        let entry = json!({
            "groups": batch.groups.iter().map(|(pgid, lstart)| json!({ "pgid": pgid, "leaderLstart": lstart })).collect::<Vec<_>>(),
            "pids": batch.pids.iter().map(ref_json).collect::<Vec<_>>(),
        });
        let tree = self.list("active").iter_mut().find(|t| t["treeId"].as_str() == Some(tree_id)).ok_or_else(unopened)?;
        tree.get_mut("batches").and_then(Value::as_array_mut).ok_or_else(unopened)?.push(entry);
        self.flush();
        Ok(())
    }

    pub fn release(&mut self, tree_id: &str) {
        self.list("active").retain(|t| t["treeId"].as_str() != Some(tree_id));
        self.flush();
    }

    pub fn freeze_count(&self, root: &LedgerPidRef) -> f64 {
        let counts = self.state["counts"].as_array();
        counts.and_then(|c| c.iter().find(|c| same_ref(&c["root"], root))).and_then(|c| c["n"].as_f64()).unwrap_or(0.0)
    }

    pub fn bump_count(&mut self, root: &LedgerPidRef, at: f64) -> f64 {
        if let Some(found) = self.list("counts").iter_mut().find(|c| same_ref(&c["root"], root)) {
            let n = found["n"].as_f64().unwrap_or(0.0) + 1.0;
            found["n"] = num(n);
            found["lastFrozenAt"] = num(at);
            self.flush();
            return n;
        }
        self.list("counts").push(json!({ "root": ref_json(root), "n": 1, "lastFrozenAt": num(at) }));
        self.flush();
        1.0
    }

    /// Drops counts whose root identity is gone.
    pub fn prune_counts(&mut self, alive: impl Fn(&LedgerPidRef) -> bool) {
        let counts = self.list("counts");
        let before = counts.len();
        counts.retain(|c| read_ref(&c["root"]).is_some_and(|r| alive(&r)));
        if counts.len() != before {
            self.flush();
        }
    }

    /// Processes moved to the efficiency cores for heat, to be moved back.
    pub fn slowed(&self) -> Vec<LedgerPidRef> {
        self.state["slowed"].as_array().into_iter().flatten().filter_map(read_ref).collect()
    }

    /// Written before the process is slowed, like a freeze.
    pub fn slow(&mut self, process: &LedgerPidRef) {
        let slowed = self.list("slowed");
        slowed.retain(|p| p["pid"].as_i64() != Some(process.pid));
        slowed.push(ref_json(process));
        self.flush();
    }

    pub fn unslow(&mut self, pid: i64) {
        if self.slowed().iter().any(|p| p.pid == pid) {
            self.list("slowed").retain(|p| p["pid"].as_i64() != Some(pid));
            self.flush();
        }
    }

    /// Gives its speed back to what the previous server left slowed, only where
    /// the identity is proven: unlike a SIGCONT, this changes a process that is
    /// merely running. Without an answer from `ps` the lines stay.
    pub fn unslow_at_boot(&mut self, lstart_of: impl FnOnce(&[i64]) -> Option<HashMap<i64, String>>, mut unslow: impl FnMut(i64)) {
        let slowed = self.slowed();
        if slowed.is_empty() {
            return;
        }
        let Some(now) = lstart_of(&slowed.iter().map(|p| p.pid).collect::<Vec<_>>()) else { return };
        for p in slowed {
            if now.get(&p.pid) == Some(&p.lstart) {
                unslow(p.pid);
            }
            self.unslow(p.pid);
        }
    }

    /// Empties `active` without signalling: the boot thaw has already acted.
    pub fn clear_active(&mut self) {
        if !self.list("active").is_empty() {
            self.list("active").clear();
            self.flush();
        }
    }

    /// Continues every tree the previous server left stopped, only where the
    /// identity still matches. `lstart_of` answers `None` when `ps` did not:
    /// then every pid is continued and the ledger is KEPT. `signal` receives a
    /// negative number for a process group and always means SIGCONT.
    ///
    /// `Err` is a ledger with the v1 envelope and a malformed tree, on which the
    /// TypeScript throws as well; nothing is signalled.
    pub fn thaw_at_boot(
        &mut self,
        lstart_of: impl FnOnce(&[i64]) -> Option<HashMap<i64, String>>,
        mut signal: impl FnMut(i64) -> Result<(), String>,
        log: impl Fn(&str),
    ) -> Result<(u32, u32), String> {
        let active = self.state["active"].as_array().cloned().unwrap_or_default();
        if active.is_empty() {
            return Ok((0, 0));
        }
        let malformed = || "[freeze] malformed ledger tree".to_owned();
        let mut order: Vec<i64> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        // Per tree, the steps in thaw order: `(is a group, recorded pid, lstart)`.
        let mut steps: Vec<(bool, i64, String)> = Vec::new();
        for tree in &active {
            let batches = tree["batches"].as_array().ok_or_else(malformed)?;
            for batch in batches.iter().rev() {
                let pids = batch["pids"].as_array().ok_or_else(malformed)?;
                let groups = batch["groups"].as_array().ok_or_else(malformed)?;
                for p in pids.iter().rev() {
                    if let Some(r) = read_ref(p) {
                        steps.push((false, r.pid, r.lstart));
                    }
                }
                for g in groups {
                    if let (Some(pgid), Some(lstart)) = (g["pgid"].as_i64(), g["leaderLstart"].as_str()) {
                        steps.push((true, pgid, lstart.to_owned()));
                    }
                }
            }
        }
        for (_, pid, _) in &steps {
            if seen.insert(*pid) {
                order.push(*pid);
            }
        }
        let live = lstart_of(&order);
        let (mut continued, mut skipped) = (0, 0);
        for (group, pid, lstart) in &steps {
            // Pids 0 and 1 and negative ones would signal whole groups or init.
            if live.as_ref().is_some_and(|l| l.get(pid) != Some(lstart)) {
                skipped += 1;
                continue;
            }
            let target = if *group { pid.saturating_neg() } else { *pid };
            if signal(target).is_ok() && !*group {
                continued += 1;
            }
        }
        if live.is_some() {
            self.clear_active();
        }
        let tail = if live.is_none() {
            "; ps did not answer, so nothing was checked and the ledger is kept for the next boot".to_owned()
        } else {
            format!(" ({skipped} skipped: recycled)")
        };
        log(&format!("[freeze] boot: continued {continued} pids of {} tree(s) left by the previous server{tail}", active.len()));
        Ok((continued, skipped))
    }
}

fn read_ledger(io: &impl LedgerIo) -> Value {
    let text = match io.read() {
        Ok(text) => text.unwrap_or_default(),
        Err(e) => {
            io.log(&format!("[freeze] ledger unreadable: {e}"));
            return empty();
        }
    };
    if text.is_empty() {
        return empty();
    }
    match serde_json::from_str::<Value>(&text) {
        Ok(v) if v["v"].as_f64() == Some(1.0) && v["active"].is_array() && v["counts"].is_array() => v,
        Ok(_) => {
            io.log("[freeze] ledger unreadable: not a v1 ledger; nothing signalled");
            empty()
        }
        Err(e) => {
            io.log(&format!("[freeze] ledger unreadable: {e}; nothing signalled"));
            empty()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[derive(Default)]
    struct Memory {
        text: RefCell<Option<String>>,
        lines: RefCell<Vec<String>>,
        broken: bool,
    }
    impl LedgerIo for Memory {
        fn read(&self) -> Result<Option<String>, String> {
            Ok(self.text.borrow().clone())
        }
        fn write(&self, text: &str) -> Result<(), String> {
            if self.broken {
                return Err("disk full".into());
            }
            *self.text.borrow_mut() = Some(text.into());
            Ok(())
        }
        fn log(&self, line: &str) {
            self.lines.borrow_mut().push(line.into());
        }
    }

    fn pid(pid: i64) -> LedgerPidRef {
        LedgerPidRef { pid, lstart: format!("t{pid}") }
    }

    fn frozen() -> SwapFreezeLedger<Memory> {
        let mut ledger = SwapFreezeLedger::new(Memory::default());
        ledger.begin(LedgerTree { tree_id: "a".into(), session_key: "s".into(), frozen_at: 5.0, root: pid(10) });
        ledger.add_batch("a", &LedgerBatch { groups: vec![(20, "t20".into())], pids: vec![pid(11), pid(12)] }).unwrap();
        ledger
    }

    #[test]
    fn written_before_signalling_and_counts_survive() {
        let mut ledger = frozen();
        assert!(ledger.io.text.borrow().as_ref().unwrap().contains("\"pgid\":20"));
        assert!(ledger.add_batch("z", &LedgerBatch { groups: vec![], pids: vec![] }).is_err());
        assert_eq!(ledger.bump_count(&pid(10), 1.0), 1.0);
        assert_eq!(ledger.bump_count(&pid(10), 2.0), 2.0);
        ledger.release("a");
        assert_eq!(ledger.freeze_count(&pid(10)), 2.0);
        ledger.prune_counts(|_| false);
        assert_eq!(ledger.freeze_count(&pid(10)), 0.0);
    }

    #[test]
    fn boot_thaw_order_identity_and_silent_ps() {
        let mut ledger = frozen();
        let mut sent = Vec::new();
        let live: HashMap<i64, String> = [(11, "t11".into()), (12, "other".into()), (20, "t20".into())].into();
        let out = ledger.thaw_at_boot(|_| Some(live), |p| { sent.push(p); Ok(()) }, |_| {}).unwrap();
        assert_eq!((out, sent), ((1, 1), vec![11, -20]));
        assert_eq!(ledger.snapshot()["active"], json!([]));

        let mut ledger = frozen();
        let mut sent = Vec::new();
        let out = ledger.thaw_at_boot(|_| None, |p| { sent.push(p); Ok(()) }, |_| {}).unwrap();
        assert_eq!((out, sent), ((2, 0), vec![12, 11, -20]));
        assert_eq!(ledger.snapshot()["active"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn a_slowed_process_is_written_first_and_gets_its_speed_back_only_if_it_is_the_same() {
        let mut ledger = SwapFreezeLedger::new(Memory::default());
        ledger.slow(&pid(10));
        ledger.slow(&pid(11));
        assert!(ledger.io.text.borrow().as_ref().unwrap().contains("\"slowed\":[{\"pid\":10,\"lstart\":\"t10\"}"));
        let mut sped = Vec::new();
        ledger.unslow_at_boot(|_| None, |p| sped.push(p));
        assert_eq!((sped.len(), ledger.slowed().len()), (0, 2));
        ledger.unslow_at_boot(|_| Some([(10, "t10".into()), (11, "other".into())].into()), |p| sped.push(p));
        assert_eq!((sped, ledger.slowed().len()), (vec![10], 0));
    }

    #[test]
    fn unreadable_and_failing_writes_are_said() {
        for text in ["nope", "{\"v\":2}", "null"] {
            let io = Memory { text: RefCell::new(Some(text.into())), ..Memory::default() };
            let ledger = SwapFreezeLedger::new(io);
            assert_eq!(ledger.snapshot(), empty());
            assert!(ledger.io.lines.borrow()[0].contains("unreadable"));
        }
        let mut ledger = SwapFreezeLedger::new(Memory { broken: true, ..Memory::default() });
        ledger.release("a");
        assert_eq!(ledger.io.lines.borrow()[0], "[freeze] ledger write failed: disk full");
    }

    #[test]
    fn file_io_round_trip() {
        let dir = std::env::temp_dir().join(format!("ledger-{}", std::process::id()));
        let path = dir.join("x/ledger.json");
        let io = FileLedgerIo { path: path.clone(), log: |_: &str| {} };
        assert_eq!(io.read().unwrap(), None);
        io.write("hello").unwrap();
        assert_eq!(io.read().unwrap().as_deref(), Some("hello"));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
