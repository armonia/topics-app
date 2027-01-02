//! `server/services/orphan-thaw.ts`: a process that is stopped, whose parent is
//! dead and that Topics started is continued; thirty seconds later a disposable
//! one (a test browser, a check) still there is closed. A process Topics did not
//! start is never touched, and what belongs to the person's own shell is woken
//! and never closed.

use std::collections::HashSet;
use std::time::Duration;

use super::probes::capture_with_deadline;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrphanRow {
    pub pid: i64,
    pub ppid: i64,
    pub pgid: i64,
    pub stat: String,
    /// `ps -o lstart=`: with the pid, the identity of a process.
    pub lstart: String,
    pub command: String,
}

/// `ps -axo pid=,ppid=,pgid=,stat=,lstart=,command=` in the C locale.
pub fn parse_orphan_rows(text: &str) -> Vec<OrphanRow> {
    let row = |line: &str| {
        let mut rest = line.trim_start();
        let mut next = || {
            let end = rest.find(char::is_whitespace)?;
            let (word, tail) = rest.split_at(end);
            rest = tail.trim_start();
            Some(word)
        };
        let (pid, ppid, pgid, stat) = (next()?.parse().ok()?, next()?.parse().ok()?, next()?.parse().ok()?, next()?.to_string());
        // Weekday, month, day, time, year.
        let lstart = [next()?, next()?, next()?, next()?, next()?].join(" ");
        Some(OrphanRow { pid, ppid, pgid, stat, lstart, command: rest.to_string() })
    };
    text.lines().filter_map(row).collect()
}

pub fn read_orphan_table() -> Option<Vec<OrphanRow>> {
    let argv = ["/bin/ps", "-axo", "pid=,ppid=,pgid=,stat=,lstart=,command=", "-ww"];
    capture_with_deadline(&argv, 4_000, &[("LC_ALL", "C")]).map(|c| parse_orphan_rows(&c.text))
}

/// Playwright's own browsers and the runners of checks and tests.
pub fn is_disposable(command: &str) -> bool {
    let browser = ["ms-playwright", "--remote-debugging-pipe"].iter().any(|mark| command.contains(mark))
        || (command.contains("playwright_") && command.contains("dev_profile"));
    let words: Vec<&str> = command.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).filter(|w| !w.is_empty()).collect();
    let runner = words.iter().any(|w| ["vitest", "jest", "tsc", "eslint", "knip"].contains(w))
        || words.windows(2).any(|w| w == ["playwright", "test"] || w == ["bun", "test"]);
    browser || runner
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrphanSignal {
    /// Only tests stop: the round itself never does.
    Stop,
    Continue,
    Terminate,
    Kill,
}

impl OrphanSignal {
    fn flag(self) -> &'static str {
        match self {
            OrphanSignal::Stop => "-STOP",
            OrphanSignal::Continue => "-CONT",
            OrphanSignal::Terminate => "-TERM",
            OrphanSignal::Kill => "-KILL",
        }
    }
}

/// A negative number is a process group. 0, 1 and -1 are never signalled.
pub fn send_orphan_signal(pid: i64, signal: OrphanSignal) {
    if pid.unsigned_abs() <= 1 {
        return;
    }
    // Gone between the read and the signal is the outcome either way.
    let _ = std::process::Command::new("kill").args([signal.flag(), "--", &pid.to_string()]).stderr(std::process::Stdio::null()).status();
}

pub trait OrphanWorld {
    /// A fresh table, or `None` when `ps` did not answer.
    fn table(&self) -> Option<Vec<OrphanRow>>;
    /// `"check"` or `"agent"`; `None` when nothing says Topics started it.
    fn origin_of(&self, pid: i64) -> Option<&'static str>;
    /// Whether it was started from the person's own shell.
    fn personal(&self, pid: i64) -> bool;
    /// Pids and process groups a live freeze holds stopped on purpose.
    fn held(&self) -> HashSet<i64>;
    fn signal(&self, pid: i64, signal: OrphanSignal) {
        send_orphan_signal(pid, signal);
    }
    fn sleep(&self, time: Duration) {
        std::thread::sleep(time);
    }
    fn log(&self, line: &str);
    fn self_pid(&self) -> i64 {
        i64::from(std::process::id())
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct OrphanSweep {
    pub woken: Vec<i64>,
    pub closed: Vec<i64>,
}

fn tree_of(rows: &[OrphanRow], root: &OrphanRow) -> Vec<OrphanRow> {
    let mut out = vec![root.clone()];
    let mut seen = HashSet::from([root.pid]);
    let mut at = 0;
    while at < out.len() {
        let parent = out[at].pid;
        out.extend(rows.iter().filter(|r| r.ppid == parent && seen.insert(r.pid)).cloned());
        at += 1;
    }
    out
}

/// Waking a whole group is harmless; ending one only where a member of the tree leads it.
fn signal_tree(world: &dyn OrphanWorld, tree: &[OrphanRow], signal: OrphanSignal) {
    let leads = |r: &&OrphanRow| r.pgid > 1 && (signal == OrphanSignal::Continue || r.pgid == r.pid);
    let groups: HashSet<i64> = tree.iter().filter(leads).map(|r| r.pgid).collect();
    for pgid in groups {
        world.signal(-pgid, signal);
    }
    for row in tree.iter().filter(|r| r.pid > 1 && r.pid != world.self_pid()) {
        world.signal(row.pid, signal);
    }
}

/// One round. Blocking: it runs `ps` and waits.
pub fn sweep_orphans(world: &dyn OrphanWorld, settle: Duration, grace: Duration) -> OrphanSweep {
    let mut result = OrphanSweep::default();
    let Some(rows) = world.table() else { return result };
    let held = world.held();
    let mut disposable = Vec::new();
    let orphaned = |r: &&OrphanRow| r.ppid == 1 && r.stat.starts_with('T') && r.pid > 1 && r.pid != world.self_pid();
    for root in rows.iter().filter(orphaned) {
        if held.contains(&root.pid) || held.contains(&root.pgid) {
            continue;
        }
        let tree = tree_of(&rows, root);
        let root_origin = world.origin_of(root.pid);
        let ours: Vec<OrphanRow> = match root_origin {
            Some(_) => tree.clone(),
            None => tree.iter().filter(|r| world.origin_of(r.pid).is_some()).cloned().collect(),
        };
        if ours.is_empty() {
            continue;
        }
        signal_tree(world, &ours, OrphanSignal::Continue);
        result.woken.push(root.pid);
        let shown: String = root.command.chars().take(120).collect();
        world.log(&format!("[orphan-thaw] continued {}, stopped with a dead parent: {shown}", root.pid));
        // Closing asks for more than waking: the root itself must be ours.
        if let Some(origin) = root_origin.filter(|_| !tree.iter().any(|r| world.personal(r.pid))) {
            if origin == "check" || tree.iter().any(|r| is_disposable(&r.command)) {
                disposable.push(root.clone());
            }
        }
    }
    if disposable.is_empty() {
        return result;
    }
    world.sleep(settle);
    let Some(later) = world.table() else { return result };
    let mut closing = Vec::new();
    for root in disposable {
        let Some(now) = later.iter().find(|r| r.pid == root.pid && r.lstart == root.lstart && r.ppid == 1) else { continue };
        let tree = tree_of(&later, now);
        signal_tree(world, &tree, OrphanSignal::Terminate);
        closing.extend(tree);
        result.closed.push(root.pid);
        world.log(&format!("[orphan-thaw] closing {}, a disposable process nobody owns", root.pid));
    }
    if closing.is_empty() {
        return result;
    }
    world.sleep(grace);
    let Some(last) = world.table() else { return result };
    let still: Vec<OrphanRow> = last.into_iter().filter(|r| closing.iter().any(|c| c.pid == r.pid && c.lstart == r.lstart)).collect();
    signal_tree(world, &still, OrphanSignal::Kill);
    result
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    struct Fake {
        rows: Vec<OrphanRow>,
        sent: RefCell<Vec<(i64, OrphanSignal)>>,
        held: HashSet<i64>,
        personal: HashSet<i64>,
    }

    impl OrphanWorld for Fake {
        fn table(&self) -> Option<Vec<OrphanRow>> {
            Some(self.rows.clone())
        }
        fn origin_of(&self, pid: i64) -> Option<&'static str> {
            match pid {
                10 | 11 => Some("agent"),
                20 => Some("check"),
                _ => None,
            }
        }
        fn held(&self) -> HashSet<i64> {
            self.held.clone()
        }
        fn personal(&self, pid: i64) -> bool {
            self.personal.contains(&pid)
        }
        fn signal(&self, pid: i64, signal: OrphanSignal) {
            self.sent.borrow_mut().push((pid, signal));
        }
        fn sleep(&self, _time: Duration) {}
        fn log(&self, _line: &str) {}
        fn self_pid(&self) -> i64 {
            99
        }
    }

    fn fake(held: &[i64]) -> Fake {
        let text = "  10     1    10 T    Mon Jan  5 10:00:00 2026 git maintenance run\n\
                      11    10    10 T    Mon Jan  5 10:00:00 2026 git gc\n\
                      20     1    20 T    Mon Jan  5 10:00:00 2026 /bin/sh -c bun test\n\
                      30     1    30 T    Mon Jan  5 10:00:00 2026 /x/ms-playwright/chrome\n\
                      40    50    40 T    Mon Jan  5 10:00:00 2026 sleep 1\n";
        Fake { rows: parse_orphan_rows(text), sent: RefCell::default(), held: held.iter().copied().collect(), personal: HashSet::new() }
    }

    #[test]
    fn wakes_what_topics_started_closes_the_disposable_and_leaves_the_rest() {
        let world = fake(&[]);
        assert_eq!(sweep_orphans(&world, Duration::ZERO, Duration::ZERO), OrphanSweep { woken: vec![10, 20], closed: vec![20] });
        let sent = world.sent.borrow();
        assert!(sent.contains(&(-10, OrphanSignal::Continue)) && sent.contains(&(11, OrphanSignal::Continue)));
        assert!(sent.contains(&(-20, OrphanSignal::Terminate)) && !sent.contains(&(10, OrphanSignal::Terminate)));
        assert!(sent.iter().all(|(pid, _)| ![30, 40].contains(&pid.abs())), "{sent:?}");
    }

    #[test]
    fn what_a_person_started_from_their_shell_is_woken_and_never_closed() {
        let world = Fake { personal: HashSet::from([20]), ..fake(&[]) };
        assert_eq!(sweep_orphans(&world, Duration::ZERO, Duration::ZERO), OrphanSweep { woken: vec![10, 20], closed: vec![] });
        assert!(world.sent.borrow().iter().all(|(_, signal)| *signal == OrphanSignal::Continue));
    }

    #[test]
    fn a_live_freeze_is_left_alone() {
        let world = fake(&[10, 20]);
        assert_eq!(sweep_orphans(&world, Duration::ZERO, Duration::ZERO), OrphanSweep::default());
        assert!(world.sent.borrow().is_empty());
    }

    /// Real processes, and the table cut down to the ones this test spawned.
    #[cfg(target_os = "linux")]
    struct Real(Vec<i64>);

    #[cfg(target_os = "linux")]
    impl OrphanWorld for Real {
        fn table(&self) -> Option<Vec<OrphanRow>> {
            Some(read_orphan_table()?.into_iter().filter(|r| self.0.contains(&r.pid)).collect())
        }
        fn origin_of(&self, pid: i64) -> Option<&'static str> {
            let env = std::fs::read(format!("/proc/{pid}/environ")).ok()?;
            env.split(|b| *b == 0).any(|e| e.starts_with(b"TOPICS_SESSION_KEY=")).then_some("agent")
        }
        fn personal(&self, _pid: i64) -> bool {
            false
        }
        fn held(&self) -> HashSet<i64> {
            HashSet::new()
        }
        fn log(&self, _line: &str) {}
    }

    /// A sleeper whose parent is already dead, stopped.
    #[cfg(target_os = "linux")]
    fn stopped_orphan(marker: bool) -> i64 {
        use std::os::unix::process::CommandExt;
        let mut shell = std::process::Command::new("/bin/sh");
        shell.args(["-c", "sleep 60 >/dev/null 2>&1 & echo $!"]).env_clear().env("PATH", "/bin:/usr/bin").process_group(0);
        if marker {
            shell.env("TOPICS_SESSION_KEY", "topic:t");
        }
        let out = shell.output().unwrap();
        let pid: i64 = String::from_utf8_lossy(&out.stdout).trim().parse().unwrap();
        send_orphan_signal(pid, OrphanSignal::Stop);
        assert!(until(pid, |s| s.starts_with('T')));
        pid
    }

    #[cfg(target_os = "linux")]
    fn until(pid: i64, what: impl Fn(&str) -> bool) -> bool {
        (0..200).any(|_| {
            let row = read_orphan_table().and_then(|rows| rows.into_iter().find(|r| r.pid == pid));
            row.is_some_and(|r| what(&r.stat)) || {
                std::thread::sleep(Duration::from_millis(50));
                false
            }
        })
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_restart_wakes_the_stopped_tree_of_topics_and_not_a_stranger() {
        let (ours, stranger) = (stopped_orphan(true), stopped_orphan(false));
        let done = sweep_orphans(&Real(vec![ours, stranger]), Duration::ZERO, Duration::ZERO);
        let woken = until(ours, |s| !s.starts_with('T'));
        let left = until(stranger, |s| s.starts_with('T'));
        send_orphan_signal(ours, OrphanSignal::Kill);
        send_orphan_signal(stranger, OrphanSignal::Kill);
        assert_eq!(done, OrphanSweep { woken: vec![ours], closed: vec![] });
        assert!(woken && left);
    }
}
