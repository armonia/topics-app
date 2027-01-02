//! `scripts/lib/bridge/reaped-children-cpu.ts`: the CPU of processes already gone. Two
//! readings of the process table see only who is alive at both ends; what was
//! started and finished in between is in neither. The kernel keeps that time on
//! the parent that waited for it, and the growth of that counter is the CPU the
//! readings missed. A child alive at the previous reading was counted up to
//! then: what it had is taken off its parent's growth.

use std::collections::{HashMap, HashSet};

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
