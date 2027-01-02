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
    /// Its start, as no clock and no zone moves it: the same pid with another is another process.
    /// An earlier server wrote the date of `ps`, which says no zone.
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
    /// Guards a tree against a freezer that dies or stalls (`thaw-guard.sh`).
    /// Called before its first SIGSTOP.
    fn watch(&self, _tree_id: &str, _refs: &[LedgerPidRef]) {}
    /// Adds processes to a watched tree, before they are stopped.
    fn guard_add(&self, _tree_id: &str, _refs: &[LedgerPidRef]) {}
    /// The tree was continued: its guard leaves.
    fn unwatch(&self, _tree_id: &str) {}
}

/// The guard both servers run, one detached shell per frozen tree.
const GUARD_SCRIPT: &str = include_str!("../../../../runtime/lib/thaw-guard.sh");
/// `FREEZE_MAX_MS`: nothing stays stopped longer.
const GUARD_MAX_SECONDS: u64 = 600;

/// A dot never appears in a safe id, so `<id>.` names the records of one tree only.
fn record_prefix(tree_id: &str) -> String {
    let safe: String = tree_id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).take(120).collect();
    format!("{safe}.")
}

fn record_lines(refs: &[LedgerPidRef]) -> String {
    refs.iter().map(|r| format!("{} {}\n", r.pid, r.lstart)).collect()
}

/// Writes the record of a tree and starts its guard, in a process group of its
/// own so that a supervisor killing the server's group spares it.
#[cfg(unix)]
pub fn start_thaw_guard(dir: &std::path::Path, tree_id: &str, refs: &[LedgerPidRef], owner: u32, max_seconds: u64) -> std::io::Result<()> {
    use std::os::unix::process::CommandExt;
    use std::sync::atomic::{AtomicU64, Ordering};
    static SERIAL: AtomicU64 = AtomicU64::new(0);
    drop_thaw_guard(dir, tree_id);
    std::fs::create_dir_all(dir)?;
    // A new file per freeze: a guard of an earlier one must not act on this.
    let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis());
    let record = dir.join(format!("{}{owner}-{since}-{}", record_prefix(tree_id), SERIAL.fetch_add(1, Ordering::Relaxed)));
    std::fs::write(&record, record_lines(refs))?;
    let mut child = std::process::Command::new("/bin/sh")
        .args(["-c", GUARD_SCRIPT, "thaw-guard"])
        .arg(&record)
        .args([owner.to_string(), max_seconds.to_string()])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .process_group(0)
        .spawn()?;
    // Reaped when it leaves, or it would stay a zombie of the server.
    std::thread::Builder::new().name("thaw-guard".into()).spawn(move || drop(child.wait()))?;
    Ok(())
}

fn guard_records(dir: &std::path::Path, tree_id: &str) -> Vec<PathBuf> {
    let prefix = record_prefix(tree_id);
    let entries = std::fs::read_dir(dir).into_iter().flatten().flatten();
    entries.filter(|e| e.file_name().to_string_lossy().starts_with(&prefix)).map(|e| e.path()).collect()
}

pub fn drop_thaw_guard(dir: &std::path::Path, tree_id: &str) {
    for record in guard_records(dir, tree_id) {
        // Already gone is what a guard that acted leaves behind.
        let _ = std::fs::remove_file(record);
    }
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
    #[cfg(unix)]
    fn watch(&self, tree_id: &str, refs: &[LedgerPidRef]) {
        if let Err(e) = start_thaw_guard(&self.guard_dir(), tree_id, refs, std::process::id(), GUARD_MAX_SECONDS) {
            (self.log)(&format!("[freeze] no guard for {tree_id}: {e}"));
        }
    }
    fn guard_add(&self, tree_id: &str, refs: &[LedgerPidRef]) {
        for record in guard_records(&self.guard_dir(), tree_id) {
            let written = std::fs::OpenOptions::new().append(true).open(record).and_then(|mut file| file.write_all(record_lines(refs).as_bytes()));
            if let Err(e) = written {
                (self.log)(&format!("[freeze] guard record of {tree_id} not written: {e}"));
            }
        }
    }
    fn unwatch(&self, tree_id: &str) {
        drop_thaw_guard(&self.guard_dir(), tree_id);
    }
}

impl<L: Fn(&str)> FileLedgerIo<L> {
    fn guard_dir(&self) -> PathBuf {
        let mut dir = self.path.clone().into_os_string();
        dir.push(".guard");
        dir.into()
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
        self.io.watch(&id, std::slice::from_ref(&tree.root));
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
        let leaders = batch.groups.iter().map(|(pgid, lstart)| LedgerPidRef { pid: *pgid, lstart: lstart.clone() });
        self.io.guard_add(tree_id, &batch.pids.iter().cloned().chain(leaders).collect::<Vec<_>>());
        Ok(())
    }

    pub fn release(&mut self, tree_id: &str) {
        self.list("active").retain(|t| t["treeId"].as_str() != Some(tree_id));
        self.flush();
        self.io.unwatch(tree_id);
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
    /// it is not proven another: one wrongly sped up loses nothing, one left slowed stays
    /// so to its end. Without an answer from `ps` the lines stay.
    pub fn unslow_at_boot(&mut self, lstart_of: impl FnOnce(&[i64]) -> Option<HashMap<i64, String>>, mut unslow: impl FnMut(i64)) {
        let slowed = self.slowed();
        if slowed.is_empty() {
            return;
        }
        let Some(now) = lstart_of(&slowed.iter().map(|p| p.pid).collect::<Vec<_>>()) else { return };
        for p in slowed {
            if !now.get(&p.pid).is_some_and(|now| is_another(&p.lstart, now)) {
                unslow(p.pid);
            }
            self.unslow(p.pid);
        }
    }

    /// Empties `active` without signalling: the boot thaw has already acted.
    pub fn clear_active(&mut self) {
        if !self.list("active").is_empty() {
            let cleared = std::mem::take(self.list("active"));
            self.flush();
            for id in cleared.iter().filter_map(|t| t["treeId"].as_str()) {
                self.io.unwatch(id);
            }
        }
    }

    /// Continues each process recorded for one tree, then releases it. A walk
    /// from the root misses what outlived a root that died while the tree was
    /// stopped: a child with a session of its own is nobody's descendant by then,
    /// and releasing the tree takes its guard away too.
    pub fn thaw_tree(&mut self, tree_id: &str, lstart_of: impl FnOnce(&[i64]) -> Option<HashMap<i64, String>>, mut signal: impl FnMut(i64) -> Result<(), String>) {
        let tree: Vec<Value> = self.state["active"].as_array().into_iter().flatten().filter(|t| t["treeId"].as_str() == Some(tree_id)).cloned().collect();
        // A malformed tree has nothing to continue by, and is released all the same.
        if let Ok(steps) = thaw_steps(&tree) {
            if !steps.is_empty() {
                let live = lstart_of(&recorded_pids(&steps));
                send_steps(&steps, live.as_ref(), &mut signal);
            }
        }
        self.release(tree_id);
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
        let steps = thaw_steps(&active)?;
        let live = lstart_of(&recorded_pids(&steps));
        let (continued, skipped) = send_steps(&steps, live.as_ref(), &mut signal);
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

/// The signals that undo these trees, in thaw order: `(is a group, recorded pid, lstart)`.
fn thaw_steps(trees: &[Value]) -> Result<Vec<(bool, i64, String)>, String> {
    let malformed = || "[freeze] malformed ledger tree".to_owned();
    let mut steps = Vec::new();
    for tree in trees {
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
    Ok(steps)
}

fn recorded_pids(steps: &[(bool, i64, String)]) -> Vec<i64> {
    let mut seen = std::collections::HashSet::new();
    steps.iter().map(|(_, pid, _)| *pid).filter(|pid| seen.insert(*pid)).collect()
}

/// A date of `ps` (an earlier server wrote it) and a mark of the kernel cannot be compared:
/// that is no other process. A SIGCONT to one that runs does nothing, one that stays
/// stopped is lost.
fn is_another(recorded: &str, now: &str) -> bool {
    recorded.contains(' ') == now.contains(' ') && recorded != now
}

/// Signals each step but those another process holds by now; all of them when `ps` did not
/// answer. A pid missing from the answer is signalled too: `ps` that fails says the same of one
/// that is there, and its record goes right after. Returns how many pids were continued and
/// how many steps were skipped.
fn send_steps(steps: &[(bool, i64, String)], live: Option<&HashMap<i64, String>>, signal: &mut dyn FnMut(i64) -> Result<(), String>) -> (u32, u32) {
    let (mut continued, mut skipped) = (0, 0);
    for (group, pid, lstart) in steps {
        // Pids 0 and 1 and negative ones would signal whole groups or init.
        if live.and_then(|l| l.get(pid)).is_some_and(|now| is_another(lstart, now)) {
            skipped += 1;
            continue;
        }
        let target = if *group { pid.saturating_neg() } else { *pid };
        if signal(target).is_ok() && !*group {
            continued += 1;
        }
    }
    (continued, skipped)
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

    /// A command stopped by an earlier server, which wrote the date `ps` told.
    ///
    /// @covers PROC-CLOCK-02
    #[test]
    fn a_date_and_a_mark_of_the_kernel_do_not_make_another_process() {
        let (date, mark) = ("Sat Jan  2 05:26:07 2027", "cfb9b65c.14813177");
        for (recorded, now, continued) in [(date, mark, true), (mark, date, true), (mark, mark, true), (mark, "cfb9b65c.1", false), (date, "Sat Jan  2 05:26:09 2027", false)] {
            let mut ledger = SwapFreezeLedger::new(Memory::default());
            ledger.begin(LedgerTree { tree_id: "a".into(), session_key: "s".into(), frozen_at: 5.0, root: LedgerPidRef { pid: 10, lstart: recorded.into() } });
            ledger.add_batch("a", &LedgerBatch { groups: vec![], pids: vec![LedgerPidRef { pid: 10, lstart: recorded.into() }] }).unwrap();
            let mut sent = Vec::new();
            ledger.thaw_at_boot(|_| Some([(10, now.to_string())].into()), |p| { sent.push(p); Ok(()) }, |_| {}).unwrap();
            assert_eq!(!sent.is_empty(), continued, "{recorded} then {now}");
        }
        let mut ledger = frozen();
        let mut sent = Vec::new();
        ledger.thaw_tree("a", |_| Some(HashMap::new()), |p| { sent.push(p); Ok(()) });
        // `ps` that failed answers so, and the record is gone after this: nobody would try again.
        assert_eq!((sent, ledger.snapshot()["active"].clone()), (vec![12, 11, -20], json!([])));
    }

    #[test]
    fn a_thaw_continues_what_was_written_down_even_with_the_root_gone() {
        let mut ledger = frozen();
        let mut sent = Vec::new();
        // The root (10) has exited and 12 is another process now.
        let live: HashMap<i64, String> = [(11, "t11".into()), (12, "other".into()), (20, "t20".into())].into();
        ledger.thaw_tree("a", |_| Some(live), |p| { sent.push(p); Ok(()) });
        assert_eq!(sent, vec![11, -20]);
        assert_eq!(ledger.snapshot()["active"], json!([]));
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
        assert_eq!((&sped, ledger.slowed().len()), (&vec![10], 0));
        // Written by an earlier server, as a local date with no zone.
        ledger.slow(&LedgerPidRef { pid: 12, lstart: "Sat Jan  2 05:26:07 2027".into() });
        ledger.unslow_at_boot(|_| Some([(12, "Sat_Jan_2_04:26:07_2027".into())].into()), |p| sped.push(p));
        assert_eq!(sped, vec![10, 12]);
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

    /// Real processes: only a child this test spawned is ever signalled.
    #[cfg(unix)]
    #[test]
    fn the_guard_continues_a_stopped_tree_when_its_owner_dies_and_at_the_cap() {
        use std::os::unix::process::CommandExt;
        use std::process::Command;

        fn ps(column: &str, pid: u32) -> String {
            let out = Command::new("ps").args(["-o", &format!("{column}="), "-p", &pid.to_string()]).env("LC_ALL", "C").output().unwrap();
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        }
        fn until(what: impl Fn() -> bool) -> bool {
            (0..400).any(|_| what() || { std::thread::sleep(std::time::Duration::from_millis(50)); false })
        }
        fn stop(pid: u32) {
            assert!(Command::new("kill").args(["-STOP", &format!("{pid}")]).status().unwrap().success());
            assert!(until(|| ps("stat", pid).starts_with('T')));
        }

        let dir = std::env::temp_dir().join(format!("thaw-guard-{}", std::process::id()));
        let mut child = Command::new("sleep").arg("60").process_group(0).spawn().unwrap();
        let mut owner = Command::new("sleep").arg("60").spawn().unwrap();
        let target = [LedgerPidRef { pid: i64::from(child.id()), lstart: ps("lstart", child.id()) }];
        let other = [LedgerPidRef { pid: i64::from(child.id()), lstart: "Thu_Jan_1_00:00:00_1970".into() }];

        // Another start time is another process: left stopped.
        start_thaw_guard(&dir, "other", &other, std::process::id(), 0).unwrap();
        stop(child.id());
        std::thread::sleep(std::time::Duration::from_secs(2));
        assert!(ps("stat", child.id()).starts_with('T'));

        // The owner is killed.
        start_thaw_guard(&dir, "owner", &target, owner.id(), 600).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(500));
        assert!(ps("stat", child.id()).starts_with('T'));
        owner.kill().unwrap();
        owner.wait().unwrap();
        let woken = until(|| !ps("stat", child.id()).starts_with('T'));

        // The owner is alive and never continues it.
        stop(child.id());
        start_thaw_guard(&dir, "cap", &target, std::process::id(), 1).unwrap();
        let capped = until(|| !ps("stat", child.id()).starts_with('T'));

        child.kill().unwrap();
        child.wait().unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(woken, "still stopped after its owner died");
        assert!(capped, "still stopped after the cap");
    }
}
