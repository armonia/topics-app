//! The cases of `process-cwds.test.ts`: the list is complete, or unread.
#![cfg(unix)]

use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use topics_server_fleet::api::processes::*;
use topics_server_fleet::ports::nodes::Runner;

const LSOF: &str = "p10\ncbun\nfcwd\nn/work/a\np11\ncpython3\nfcwd\nn/work/\\xc3\\xa8 b\\\\c\n";
const PS: &str = "10 501 S bun\n11 501 S python3\n12 501 Z gone\n13 0 Ss root\n";

struct Mac {
    lsof: Option<(&'static str, i32)>,
    ps: Vec<String>,
    asked: AtomicUsize,
}

impl Runner for Mac {
    async fn run(&self, argv: Vec<String>, _: SpawnOptions) -> BoundedResult {
        if argv[0].ends_with("lsof") {
            return match self.lsof {
                Some((text, code)) => BoundedResult { stdout: text.into(), exit_code: Some(code), ..Default::default() },
                None => BoundedResult { timed_out: true, ..Default::default() },
            };
        }
        let n = self.asked.fetch_add(1, Ordering::SeqCst).min(self.ps.len() - 1);
        BoundedResult { stdout: self.ps[n].clone(), exit_code: Some(0), ..Default::default() }
    }
}

async fn mac(lsof: Option<(&'static str, i32)>, ps: &[&str]) -> ProcessRead {
    let runner = Mac { lsof, ps: ps.iter().map(|s| s.to_string()).collect(), asked: AtomicUsize::new(0) };
    let from = CwdsFrom { platform: "darwin", uid: 501, proc: "/none".into() };
    read_process_cwds_from(&from, &runner, || async {}).await
}

fn at(command: &str, cwd: &str) -> ProcessCwd {
    ProcessCwd { command: command.into(), cwd: cwd.into() }
}

#[tokio::test]
async fn macos_every_living_process_of_ours_named_or_unread() {
    for code in [0, 1] {
        assert_eq!(mac(Some((LSOF, code)), &[PS]).await, Ok(vec![at("bun", "/work/a"), at("python3", "/work/è b\\c")]));
    }
    let more = format!("{PS}14 501 S new\n");
    for failed in [mac(None, &[PS]).await, mac(Some((LSOF, 2)), &[PS]).await, mac(Some(("", 1)), &[PS]).await, mac(Some((LSOF, 0)), &[&more]).await, mac(Some((LSOF, 0)), &[""]).await] {
        assert!(failed.is_err(), "{failed:?}");
    }
    // Born or ended during the read: not partial.
    let other = format!("{PS}15 501 S late\n");
    assert_eq!(mac(Some((LSOF, 0)), &[&more, &other]).await.map(|l| l.len()), Ok(2));
    assert_eq!(decode_lsof_name("/a/\\xc3\\xa8\\\\x41"), "/a/è\\x41");
}

struct Proc(PathBuf);

impl Proc {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("fleet-cwds-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let proc = Self(dir);
        proc.put("1", "systemd", Some("/"), 10, 500, "0");
        proc.put("10", "bun", Some("/work/a"), 10, 500, "0");
        proc.put("self", "bun", Some("/"), 10, 500, "0");
        proc
    }

    /// `cwd: None` = refused: a plain file, which `readlink` answers with EINVAL.
    fn put(&self, pid: &str, comm: &str, cwd: Option<&str>, ppid: u32, start: u64, caps: &str) {
        let dir = self.0.join(pid);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("comm"), format!("{comm}\n")).unwrap();
        std::fs::write(dir.join("stat"), format!("{pid} ({comm}) S {}{start} 0\n", "0 ".repeat(18))).unwrap();
        std::fs::write(dir.join("status"), format!("State:\tS (sleeping)\nPPid:\t{ppid}\nCapPrm:\t{caps}\n")).unwrap();
        match cwd {
            Some(target) => symlink(target, dir.join("cwd")).unwrap(),
            None => std::fs::write(dir.join("cwd"), "").unwrap(),
        }
    }

    /// The directories read, or who made the read partial; `between` runs at each pause.
    async fn read(&self, mut between: impl FnMut(usize)) -> Result<Vec<String>, String> {
        // SAFETY: geteuid has no preconditions and cannot fail.
        let from = CwdsFrom { platform: "linux", uid: unsafe { libc::geteuid() }, proc: self.0.clone() };
        let mut pauses = 0;
        let pause = || {
            pauses += 1;
            between(pauses);
            async {}
        };
        let runner = Mac { lsof: None, ps: vec![String::new()], asked: AtomicUsize::new(0) };
        read_process_cwds_from(&from, &runner, pause).await.map_err(|u| u.unread).map(|list| {
            let mut cwds: Vec<String> = list.into_iter().map(|p| p.cwd).collect();
            cwds.sort();
            cwds
        })
    }
}

#[tokio::test]
async fn linux_one_of_ours_refused_at_every_look_makes_the_read_partial() {
    let proc = Proc::new("refused");
    let all = |extra: &[&str]| Ok(["/", "/work/a"].iter().chain(extra).map(|s| s.to_string()).collect::<Vec<_>>());
    // Refused for an instant, then readable.
    proc.put("20", "bun", None, 10, 500, "0");
    assert_eq!(proc.read(|n| if n == 1 { proc.put("20", "bun", Some("/work/b"), 10, 500, "0") }).await, all(&["/work/b"]));
    // Refused, then ended.
    proc.put("20", "bun", None, 10, 500, "0");
    assert_eq!(proc.read(|_| { let _ = std::fs::remove_dir_all(proc.0.join("20")); }).await, all(&[]));
    proc.put("20", "node", None, 10, 500, "0");
    let mut pauses = 0;
    assert_eq!(proc.read(|n| pauses = n).await, Err("node: EINVAL".into()));
    assert_eq!(pauses, 2);
    // A reused pid gets its own looks.
    proc.put("20", "bun", None, 10, 500, "0");
    let mut pauses = 0;
    let read = proc.read(|n| {
        pauses = n;
        if n == 2 {
            proc.put("20", "new", None, 10, 900, "0");
        }
    });
    assert_eq!(read.await, Err("new: EINVAL".into()));
    assert_eq!(pauses, 4);
    // A new one at every look: nobody can say.
    assert_eq!(proc.read(|n| proc.put("20", "churn", None, 10, 1000 + n as u64, "0")).await, Err("churn: EINVAL".into()));
}

#[tokio::test]
async fn linux_only_the_users_systemd_manager_is_no_hole() {
    let proc = Proc::new("systemd");
    let caps = "0000000800000000";
    proc.put("20", "systemd", None, 1, 500, caps);
    assert_eq!(proc.read(|_| {}).await, Ok(vec!["/".into(), "/work/a".into()]));
    for (comm, ppid, caps) in [("node", 1, caps), ("systemd", 10, caps), ("systemd", 1, "0")] {
        proc.put("20", comm, None, ppid, 500, caps);
        assert_eq!(proc.read(|_| {}).await, Err(format!("{comm}: EINVAL")));
    }
}

#[tokio::test]
async fn windows_cannot_say_and_the_real_machine_has_this_process() {
    let runner = topics_server_fleet::wiring::Processes;
    let windows = CwdsFrom { platform: "win32", uid: 0, proc: "/proc".into() };
    assert!(read_process_cwds_from(&windows, &runner, || async {}).await.is_err());
    if cfg!(target_os = "linux") {
        let here = std::fs::canonicalize(std::env::current_dir().unwrap()).unwrap();
        // Another process of this account may refuse its directory: then it is unread, never short.
        if let Ok(all) = read_process_cwds(&runner).await {
            assert!(all.iter().any(|p| Path::new(&p.cwd) == here));
        }
    }
}
