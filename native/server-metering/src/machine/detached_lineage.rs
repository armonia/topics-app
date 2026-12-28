//! `server/lib/detached-lineage.ts`: what a chat left running stays on its
//! account. A process started with `nohup`, `&` or `setsid` is reparented to
//! init when its shell ends, and no walk of the tree finds the chat again. Two
//! things still name it: it was seen under the chat's process in an earlier
//! reading, and its environment carries `TOPICS_SESSION_KEY`.

use std::collections::{BTreeMap, HashMap, HashSet};

use super::fleet::PsRow;

pub use topics_server_core::process_origin::{
    origin_in_env, read_env_origin, read_env_session_key, session_key_in_env, CHECK_RUN_ENV,
};

/// The live process at the head of a chat's tree.
#[derive(Debug, Clone)]
pub struct LineageHead {
    pub session_key: String,
    pub pid: i64,
}

#[derive(Default)]
pub struct DetachedLineage {
    /// Whose each live pid is. The command guards against a recycled pid.
    owner: BTreeMap<i64, (String, String)>,
    /// Orphans already asked for their environment and found without the marker.
    unmarked: HashMap<i64, String>,
}

/// Every pid of the tree under `root`, itself included.
fn walk(root: i64, by_pid: &HashMap<i64, &PsRow>, children: &HashMap<i64, Vec<i64>>) -> Vec<i64> {
    let (mut stack, mut done, mut out) = (vec![root], HashSet::new(), Vec::new());
    while let Some(pid) = stack.pop() {
        if !done.insert(pid) || !by_pid.contains_key(&pid) {
            continue;
        }
        out.push(pid);
        stack.extend(children.get(&pid).into_iter().flatten());
    }
    out
}

impl DetachedLineage {
    /// The processes of each chat no longer under one of its live heads. Call
    /// with every reading of the process table.
    pub fn observe(&mut self, rows: &[PsRow], heads: &[LineageHead], read_env: &dyn Fn(i64) -> Option<String>) -> BTreeMap<String, Vec<i64>> {
        let by_pid: HashMap<i64, &PsRow> = rows.iter().map(|r| (r.pid, r)).collect();
        let mut children: HashMap<i64, Vec<i64>> = HashMap::new();
        for r in rows {
            children.entry(r.ppid).or_default().push(r.pid);
        }
        let same = |pid: i64, command: &str| by_pid.get(&pid).is_some_and(|r| r.command == command);
        self.owner.retain(|pid, (_, command)| same(*pid, command));
        self.unmarked.retain(|pid, command| same(*pid, command));

        let mut under_head = HashSet::new();
        for head in heads {
            for pid in walk(head.pid, &by_pid, &children) {
                under_head.insert(pid);
                self.owner.insert(pid, (head.session_key.clone(), by_pid[&pid].command.clone()));
            }
        }
        // Orphans with no memory of them: ask their environment, once each.
        for row in rows {
            if row.ppid != 1 || under_head.contains(&row.pid) || self.owner.contains_key(&row.pid) || self.unmarked.contains_key(&row.pid) {
                continue;
            }
            let Some(session) = read_env(row.pid) else {
                self.unmarked.insert(row.pid, row.command.clone());
                continue;
            };
            for pid in walk(row.pid, &by_pid, &children).into_iter().filter(|p| !under_head.contains(p)) {
                self.owner.insert(pid, (session.clone(), by_pid[&pid].command.clone()));
            }
        }
        // Whatever a remembered process starts from now on is the same chat's.
        let remembered: Vec<(i64, String)> = self.owner.iter().filter(|(pid, _)| !under_head.contains(pid)).map(|(pid, o)| (*pid, o.0.clone())).collect();
        for (pid, session) in remembered {
            for child in walk(pid, &by_pid, &children).into_iter().filter(|p| !under_head.contains(p)) {
                self.owner.entry(child).or_insert_with(|| (session.clone(), by_pid[&child].command.clone()));
            }
        }
        let mut out: BTreeMap<String, Vec<i64>> = BTreeMap::new();
        for (pid, (session, _)) in self.owner.iter().filter(|(pid, _)| !under_head.contains(pid)) {
            out.entry(session.clone()).or_default().push(*pid);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(pid: i64, ppid: i64, command: &str) -> PsRow {
        PsRow { pid, ppid, command: command.into(), ..Default::default() }
    }

    fn heads() -> Vec<LineageHead> {
        vec![LineageHead { session_key: "topic:a".into(), pid: 10 }]
    }

    #[test]
    fn what_a_chat_left_detached_stays_on_it_until_it_ends() {
        let mut lineage = DetachedLineage::default();
        let no_env = |_| None;
        let before = [row(10, 2, "claude"), row(11, 10, "sh"), row(12, 11, "vite")];
        assert!(lineage.observe(&before, &heads(), &no_env).is_empty());
        // The shell ended: its child belongs to init now, and starts one more.
        let after = [row(10, 2, "claude"), row(12, 1, "vite"), row(13, 12, "esbuild")];
        assert_eq!(lineage.observe(&after, &heads(), &no_env)["topic:a"], [12, 13]);
        // A recycled pid is not the same process.
        assert!(lineage.observe(&[row(10, 2, "claude"), row(12, 1, "other")], &heads(), &no_env).is_empty());
    }

    #[test]
    fn an_orphan_never_seen_under_a_chat_is_named_by_its_environment() {
        let mut lineage = DetachedLineage::default();
        let env = |pid| (pid == 40).then(|| "topic:b".to_string());
        let rows = [row(40, 1, "node server"), row(41, 40, "worker"), row(50, 1, "launchd-thing")];
        assert_eq!(lineage.observe(&rows, &[], &env)["topic:b"], [40, 41]);
        assert_eq!(session_key_in_env(b"A=1\0TOPICS_SESSION_KEY=topic:b\0B=2\0"), Some("topic:b".into()));
        assert_eq!(session_key_in_env(b"TOPICS_SESSION_KEY=\0"), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn who_started_a_live_process_is_read_from_its_environment() {
        // A clean environment: this test may itself run under a check of the server.
        let spawn = |marker: Option<&str>| {
            let mut sleeper = std::process::Command::new("/bin/sleep");
            sleeper.arg("30").env_clear().envs(marker.map(|name| (name, "1")));
            sleeper.spawn().unwrap()
        };
        let mut children = [spawn(Some("TOPICS_SESSION_KEY")), spawn(Some(CHECK_RUN_ENV)), spawn(None)];
        // `spawn` returns after `exec`, but the new environment reads empty for an instant.
        let origin = |pid: u32| read_env_origin(i64::from(pid));
        for _ in 0..100 {
            if origin(children[0].id()).is_some() && origin(children[1].id()).is_some() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
        let read = children.each_ref().map(|child| origin(child.id()));
        for child in &mut children {
            let _ = child.kill();
            let _ = child.wait();
        }
        assert_eq!(read, [Some("agent"), Some("check"), None]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_marker_of_a_live_process_is_read() {
        let mut child = std::process::Command::new("/bin/sleep").arg("30").env("TOPICS_SESSION_KEY", "topic:env").spawn().unwrap();
        // For an instant around `exec` the environment of a new process reads empty.
        let mut read = None;
        for _ in 0..100 {
            read = read_env_session_key(i64::from(child.id()));
            if read.is_some() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!(read.as_deref(), Some("topic:env"));
    }
}
