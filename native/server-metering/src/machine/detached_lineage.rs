//! `scripts/lib/bridge/detached-lineage.ts`: what a chat left running stays on its
//! account. A process started with `nohup`, `&` or `setsid` is reparented to
//! init when its shell ends, and no walk of the tree finds the chat again. Two
//! things still name it: it was seen under the chat's process in an earlier
//! reading, and its environment carries `TOPICS_SESSION_KEY`.

use std::collections::{BTreeMap, HashMap, HashSet};

use super::fleet::PsRow;

const MARKER: &[u8] = b"TOPICS_SESSION_KEY=";

/// The marker in a NUL separated environment block.
pub fn session_key_in_env(block: &[u8]) -> Option<String> {
    let value = block.split(|b| *b == 0).find_map(|entry| entry.strip_prefix(MARKER))?;
    (!value.is_empty()).then(|| String::from_utf8_lossy(value).into_owned())
}

/// The environment block of a live process of ours: Linux and macOS.
fn read_env_block(pid: i64) -> Option<Vec<u8>> {
    #[cfg(target_os = "linux")]
    return std::fs::read(format!("/proc/{pid}/environ")).ok();
    #[cfg(target_os = "macos")]
    {
        let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, i32::try_from(pid).ok()?];
        let mut buffer = vec![0u8; 256 * 1024];
        let mut size = buffer.len();
        // SAFETY: the kernel writes at most `size` bytes into the buffer.
        let failed = unsafe { libc::sysctl(mib.as_mut_ptr(), 3, buffer.as_mut_ptr().cast(), &mut size, std::ptr::null_mut(), 0) } != 0;
        // argc, path, argv and environment, all NUL separated: only the environment has the marker.
        (!failed).then(|| buffer.get(4..size).map(<[u8]>::to_vec)).flatten()
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

/// `TOPICS_SESSION_KEY` of a live process of ours.
pub fn read_env_session_key(pid: i64) -> Option<String> {
    read_env_block(pid).and_then(|block| session_key_in_env(&block))
}

/// The env variable every check run of the server carries.
pub const CHECK_RUN_ENV: &str = "TOPICS_CHECK_RUN";

/// Who started a process, when it was Topics: `"check"` or `"agent"`.
pub fn origin_in_env(block: &[u8]) -> Option<&'static str> {
    let check = |entry: &[u8]| entry.strip_prefix(CHECK_RUN_ENV.as_bytes()).is_some_and(|rest| rest.starts_with(b"="));
    if block.split(|b| *b == 0).any(check) {
        return Some("check");
    }
    session_key_in_env(block).map(|_| "agent")
}

/// Who started a live process, as far as its own environment says.
pub fn read_env_origin(pid: i64) -> Option<&'static str> {
    read_env_block(pid).and_then(|block| origin_in_env(&block))
}

/// The live process at the head of a chat's tree.
#[derive(Debug, Clone)]
pub struct LineageHead {
    pub session_key: String,
    pub pid: i64,
}

pub struct DetachedLineage {
    /// This server: it and what it runs are no chat's, whoever started it. Once taken for a
    /// chat's, all of it was billed to that chat until the next restart.
    server: i64,
    /// Whose each live pid is. The command guards against a recycled pid.
    owner: BTreeMap<i64, (String, String)>,
    /// Orphans already asked for their environment and found without the marker.
    unmarked: HashMap<i64, String>,
}

impl Default for DetachedLineage {
    fn default() -> Self {
        Self { server: i64::from(std::process::id()), owner: BTreeMap::new(), unmarked: HashMap::new() }
    }
}

/// Every pid of the tree under `root`, itself included, without `server` and what it runs.
fn walk(root: i64, server: i64, by_pid: &HashMap<i64, &PsRow>, children: &HashMap<i64, Vec<i64>>) -> Vec<i64> {
    let (mut stack, mut done, mut out) = (vec![root], HashSet::new(), Vec::new());
    while let Some(pid) = stack.pop() {
        if pid == server || !done.insert(pid) || !by_pid.contains_key(&pid) {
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
            for pid in walk(head.pid, self.server, &by_pid, &children) {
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
            for pid in walk(row.pid, self.server, &by_pid, &children).into_iter().filter(|p| !under_head.contains(p)) {
                self.owner.insert(pid, (session.clone(), by_pid[&pid].command.clone()));
            }
        }
        // Whatever a remembered process starts from now on is the same chat's.
        let remembered: Vec<(i64, String)> = self.owner.iter().filter(|(pid, _)| !under_head.contains(pid)).map(|(pid, o)| (*pid, o.0.clone())).collect();
        for (pid, session) in remembered {
            for child in walk(pid, self.server, &by_pid, &children).into_iter().filter(|p| !under_head.contains(p)) {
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

    /// The server under a chat's process, and the server a chat started and left: its parent
    /// stays the chat's, the server and what it runs do not.
    ///
    /// @covers USAGE-38
    #[test]
    fn the_server_is_never_what_a_chat_left() {
        let no_env = |_| None;
        let env = |pid| (pid == 12).then(|| "topic:a".to_string());
        let started = |parent| [row(12, parent, "sh start"), row(20, 12, "topics-server"), row(21, 20, "chrome")];
        let of_server = || DetachedLineage { server: 20, ..Default::default() };

        // Registered as the chat's own process, then released.
        let mut lineage = of_server();
        let itself = [LineageHead { session_key: "topic:a".into(), pid: 20 }];
        assert!(lineage.observe(&started(1), &itself, &no_env).is_empty());
        assert!(lineage.observe(&started(1), &[], &no_env).is_empty());

        // Seen under the chat, then left behind by it.
        let mut lineage = of_server();
        let under = [&[row(10, 2, "claude")], &started(10)[..]].concat();
        assert!(lineage.observe(&under, &heads(), &no_env).is_empty());
        assert_eq!(lineage.observe(&started(1), &[], &no_env)["topic:a"], [12]);

        // Named only by the environment.
        assert_eq!(of_server().observe(&started(1), &[], &env)["topic:a"], [12]);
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
