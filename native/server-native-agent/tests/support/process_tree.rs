//! A stand-in for `killProcessTree` (another card's): kills the descendants,
//! wherever they moved, and the group. No grace period.

use std::process::Command;

use topics_server_native_agent::ports::ProcessTree;

pub struct KillDescendants;

impl ProcessTree for KillDescendants {
    #[cfg(not(unix))]
    fn kill_tree(&self, _pid: u32) {}

    #[cfg(unix)]
    fn kill_tree(&self, pid: u32) {
        let Some(root) = i32::try_from(pid).ok().filter(|p| *p > 0) else { return };
        let table = Command::new("ps").args(["-axo", "pid=,ppid="]).output().map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
        let rows: Vec<(i32, i32)> = table
            .lines()
            .filter_map(|line| {
                let mut fields = line.split_whitespace();
                Some((fields.next()?.parse().ok()?, fields.next()?.parse().ok()?))
            })
            .collect();
        let mut tree = vec![root];
        let mut next = 0;
        while let Some(&parent) = tree.get(next) {
            tree.extend(rows.iter().filter(|(pid, p)| *p == parent && *pid != parent).map(|(pid, _)| *pid));
            next += 1;
        }
        // SAFETY: plain signals to processes this run started.
        unsafe {
            tree.iter().for_each(|pid| {
                libc::kill(*pid, libc::SIGKILL);
            });
            libc::kill(-root, libc::SIGKILL);
        }
    }
}
