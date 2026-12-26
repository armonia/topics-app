//! `server/lib/reaped-children-cpu.ts`: the CPU of processes already gone. Two
//! readings of the process table see only who is alive at both ends; what was
//! started and finished in between is in neither. The kernel keeps that time on
//! the parent that waited for it, and the growth of that counter is the CPU the
//! readings missed. A child alive at the previous reading was counted up to
//! then: what it had is taken off its parent's growth.

use std::collections::{BTreeMap, HashMap, HashSet};

use super::fleet::PsRow;

/// CPU seconds of the children `pid` has waited for, `None` where the kernel
/// does not say.
pub fn read_child_cpu_seconds(pid: i64) -> Option<f64> {
    #[cfg(target_os = "linux")]
    {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        // Past the command name, which may hold spaces: cutime and cstime, in ticks of 1/100 s.
        let fields: Vec<&str> = stat.get(stat.rfind(')')? + 2..)?.split(' ').collect();
        Some((fields.get(13)?.parse::<f64>().ok()? + fields.get(14)?.parse::<f64>().ok()?) / 100.0)
    }
    #[cfg(target_os = "macos")]
    {
        let pid = i32::try_from(pid).ok()?;
        // SAFETY: the kernel fills a struct of the flavor asked for.
        let info = unsafe {
            let mut info: libc::rusage_info_v2 = std::mem::zeroed();
            let pointer = std::ptr::addr_of_mut!(info).cast::<libc::rusage_info_t>();
            (libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V2, pointer) == 0).then_some(info)?
        };
        // The times are in mach units: 125/3 ns on Apple silicon, 1/1 on Intel.
        #[allow(deprecated)]
        let ns_per_unit = {
            let mut base = libc::mach_timebase_info { numer: 0, denom: 0 };
            // SAFETY: fills the struct it is given.
            unsafe { libc::mach_timebase_info(&mut base) };
            if base.denom == 0 {
                1.0
            } else {
                f64::from(base.numer) / f64::from(base.denom)
            }
        };
        Some((info.ri_child_user_time + info.ri_child_system_time) as f64 * ns_per_unit / 1e9)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

struct Seen {
    ppid: i64,
    command: String,
    own: f64,
    children: f64,
}

#[derive(Default)]
pub struct ReapedCpu {
    previous: HashMap<i64, Seen>,
}

impl ReapedCpu {
    /// CPU seconds, spent since the previous reading, by processes reaped by one of `ours`.
    pub fn seconds(&mut self, rows: &[PsRow], ours: &HashSet<i64>, read: &dyn Fn(i64) -> Option<f64>) -> f64 {
        let now: HashMap<i64, Seen> = rows
            .iter()
            .filter(|r| ours.contains(&r.pid))
            .filter_map(|r| Some((r.pid, Seen { ppid: r.ppid, command: r.command.clone(), own: r.cpu_seconds, children: read(r.pid)? })))
            .collect();
        // What the vanished ones had already been counted for, by parent.
        let mut already: HashMap<i64, f64> = HashMap::new();
        for (pid, p) in &self.previous {
            if now.get(pid).is_none_or(|n| n.command != p.command) {
                *already.entry(p.ppid).or_default() += p.own + p.children;
            }
        }
        let grown = |(pid, n): (&i64, &Seen)| {
            let p = self.previous.get(pid).filter(|p| p.command == n.command)?;
            Some((n.children - p.children - already.get(pid).copied().unwrap_or(0.0)).max(0.0))
        };
        let seconds = now.iter().filter_map(grown).sum();
        self.previous = now;
        seconds
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listed(pid: i64, ppid: i64, cpu_seconds: f64) -> ReapRow {
        ReapRow { pid, ppid, cpu_seconds }
    }

    #[test]
    fn a_process_born_and_gone_before_its_counters_were_read_is_not_collected_twice() {
        let counter = std::cell::Cell::new(0.0);
        let read = |pid: i64| (pid == 100).then(|| counter.get());
        let gone = |pid: i64| pid != 100;
        let mut reader = ReapedByPid::default();
        let parent = listed(100, 1, 0.0);
        reader.observe(&[parent], read, gone);
        // Reaped before the parent's counters were read: its 3 s are in them already.
        counter.set(3.0);
        assert_eq!(reader.observe(&[parent, listed(101, 100, 3.0)], read, gone).get(&100), None);
        // Reaped after: the parent's counter only grows at the next reading.
        assert_eq!(reader.observe(&[parent, listed(102, 100, 3.0)], read, gone).get(&100), None);
        counter.set(7.0);
        assert_eq!(reader.observe(&[parent], read, gone).get(&100), Some(&1.0));
    }

    #[test]
    fn a_process_that_only_refuses_its_counters_is_not_taken_for_gone() {
        let counter = std::cell::Cell::new(0.0);
        let read = |pid: i64| (pid == 100).then(|| counter.get());
        let mut reader = ReapedByPid::default();
        reader.observe(&[listed(100, 1, 0.0)], read, |_| false);
        counter.set(2.0);
        let out = reader.observe(&[listed(100, 1, 0.0), listed(101, 100, 3.0)], read, |_| false);
        assert_eq!(out.get(&100), Some(&2.0));
    }

    fn row(pid: i64, ppid: i64, cpu_seconds: f64) -> PsRow {
        PsRow { pid, ppid, cpu_seconds, command: format!("p{pid}"), ..Default::default() }
    }

    #[test]
    fn a_child_born_and_gone_between_two_readings_is_counted_once() {
        let mut reaped = ReapedCpu::default();
        let ours = HashSet::from([1, 2]);
        // 2 is a child of 1 that has used 3 s so far; 1 has waited for 10 s of others.
        assert_eq!(reaped.seconds(&[row(1, 0, 0.0), row(2, 1, 3.0)], &ours, &|pid| Some(if pid == 1 { 10.0 } else { 0.0 })), 0.0);
        // 2 ended after 5 s in all, and another came and went with 4 s: 6 s are new.
        assert_eq!(reaped.seconds(&[row(1, 0, 0.0)], &ours, &|_| Some(19.0)), 6.0);
        assert_eq!(reaped.seconds(&[row(1, 0, 0.0)], &ours, &|_| Some(19.0)), 0.0);
    }
}

/// No process holds this pid: one that only refuses its counters is still there.
pub fn pid_is_gone(pid: i64) -> bool {
    #[cfg(unix)]
    {
        let Ok(pid) = i32::try_from(pid) else { return false };
        // SAFETY: signal 0 delivers nothing, it only asks whether the pid exists.
        let refused = unsafe { libc::kill(pid, 0) } != 0;
        refused && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}

/// When a pid started, epoch ms; `None` where the kernel does not say
/// (`processStartedAt` of `lib/process-times.ts`).
pub fn process_started_at(pid: i64) -> Option<i64> {
    #[cfg(target_os = "linux")]
    {
        let boot = std::fs::read_to_string("/proc/stat").ok()?;
        let boot_s: f64 = boot.lines().find_map(|l| l.strip_prefix("btime "))?.trim().parse().ok()?;
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let fields: Vec<&str> = stat.get(stat.rfind(')')? + 2..)?.split(' ').collect();
        // Field 22 of `stat`: start time after boot, in ticks of 1/100 s.
        let ticks: f64 = fields.get(19)?.parse().ok()?;
        Some((boot_s * 1000.0 + ticks / 100.0 * 1000.0).round() as i64)
    }
    #[cfg(target_os = "macos")]
    {
        let pid = i32::try_from(pid).ok()?;
        // SAFETY: the kernel fills a struct of the flavor asked for.
        let info = unsafe {
            let mut info: libc::rusage_info_v2 = std::mem::zeroed();
            let pointer = std::ptr::addr_of_mut!(info).cast::<libc::rusage_info_t>();
            (libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V2, pointer) == 0).then_some(info)?
        };
        #[allow(deprecated)]
        let (now, ms_per_unit) = {
            let mut base = libc::mach_timebase_info { numer: 0, denom: 0 };
            // SAFETY: fills the struct it is given; the clock takes no argument.
            let now = unsafe {
                libc::mach_timebase_info(&mut base);
                libc::mach_absolute_time()
            };
            let ns = if base.denom == 0 { 1.0 } else { f64::from(base.numer) / f64::from(base.denom) };
            (now, ns / 1e6)
        };
        let age_ms = now.saturating_sub(info.ri_proc_start_abstime) as f64 * ms_per_unit;
        let wall = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as f64;
        Some((wall - age_ms).round() as i64)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

#[derive(Clone, Copy)]
struct SeenByPid {
    ppid: i64,
    own: f64,
    children: f64,
}

/// One row of the table as `ReapedByPid` reads it.
#[derive(Debug, Clone, Copy)]
pub struct ReapRow {
    pub pid: i64,
    pub ppid: i64,
    pub cpu_seconds: f64,
}

/// CPU seconds spent since the previous reading by processes that are gone,
/// keyed by the live pid that reaped them: the reaper is whose work it was
/// (`createReapedByPid`).
#[derive(Default)]
pub struct ReapedByPid {
    prev: BTreeMap<i64, SeenByPid>,
    /// What a short-lived one had been listed with and was not yet on a
    /// counter: its parent was read before reaping it. Carried one window.
    owed: Vec<(i64, f64)>,
}

impl ReapedByPid {
    pub fn reset(&mut self) {
        self.prev.clear();
        self.owed.clear();
    }

    pub fn observe(&mut self, rows: &[ReapRow], read: impl Fn(i64) -> Option<f64>, gone: impl Fn(i64) -> bool) -> HashMap<i64, f64> {
        let mut now: BTreeMap<i64, SeenByPid> = BTreeMap::new();
        for r in rows {
            if let Some(children) = read(r.pid) {
                now.insert(r.pid, SeenByPid { ppid: r.ppid, own: r.cpu_seconds, children });
            }
        }
        // What `ps` listed, including a process gone by the time its counters were asked for.
        let listed: HashMap<i64, f64> = rows.iter().map(|r| (r.pid, r.cpu_seconds)).collect();
        let prev = &self.prev;
        // The same process as before: its counters only grow.
        let alive = |pid: i64| match (now.get(&pid), prev.get(&pid)) {
            (Some(n), Some(p)) => n.own >= p.own && n.children >= p.children,
            _ => false,
        };
        // What the vanished ones had been counted for, billed to the nearest surviving ancestor.
        let mut already: BTreeMap<i64, f64> = BTreeMap::new();
        for (&pid, p) in prev {
            if alive(pid) {
                continue;
            }
            let mut up = p.ppid;
            for _ in 0..64 {
                match prev.get(&up) {
                    Some(above) if !alive(up) => up = above.ppid,
                    _ => break,
                }
            }
            *already.entry(up).or_insert(0.0) += p.own.max(listed.get(&pid).copied().unwrap_or(0.0)) + p.children;
        }
        // Born in this window and gone before its counters were read: its parent collects it too.
        let born_and_gone: Vec<(i64, f64)> = if prev.is_empty() {
            Vec::new()
        } else {
            rows.iter()
                .filter(|r| r.cpu_seconds > 0.0 && !now.contains_key(&r.pid) && !prev.contains_key(&r.pid) && gone(r.pid))
                .map(|r| (r.ppid, r.cpu_seconds))
                .collect()
        };
        let mut out: HashMap<i64, f64> = HashMap::new();
        for (&pid, n) in &now {
            if let Some(p) = prev.get(&pid).filter(|p| alive(pid) && n.children > p.children) {
                out.insert(pid, n.children - p.children);
            }
        }
        // An orphan is reaped by an adopter with its whole lifetime: what the nearest
        // ancestor did not collect is taken off the ones above it, up to pid 1.
        let take_off = |out: &mut HashMap<i64, f64>, from: i64, counted: f64| -> f64 {
            let (mut left, mut pid) = (counted, Some(from));
            for _ in 0..64 {
                let Some(at) = pid.filter(|_| left > 0.0) else { break };
                let got = out.get(&at).copied().unwrap_or(0.0);
                let taken = got.min(left);
                left -= taken;
                if got > taken {
                    out.insert(at, got - taken);
                } else {
                    out.remove(&at);
                }
                pid = (at != 1).then(|| now.get(&at).map(|n| n.ppid).filter(|p| *p != 0).unwrap_or(1));
            }
            left
        };
        for (&from, &counted) in &already {
            take_off(&mut out, from, counted);
        }
        for &(from, counted) in &self.owed {
            take_off(&mut out, from, counted);
        }
        self.owed = born_and_gone
            .into_iter()
            .filter_map(|(from, counted)| {
                let left = take_off(&mut out, from, counted);
                (left > 0.0).then_some((from, left))
            })
            .collect();
        self.prev = now;
        out
    }
}
