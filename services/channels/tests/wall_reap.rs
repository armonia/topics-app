//! 14/12 (from the third stopgap): what a guest left running with `nohup`, `disown`, `(cmd &)` or `setsid` outlived the
//! walled turn inside its sandbox (the SIGHUP to the run's group misses them all). The supervisor of a walled run kills,
//! at the end, every process still in that turn's profiles (`detach_run::reap_sandboxed`, by the run's mark), and
//! nothing else: a process outside any sandbox and one in another turn's sandbox stay. Real `sandbox-exec`, real
//! supervisor (`detach-run`), macOS only.
#![cfg(target_os = "macos")]
use jarvis_channels::detach_run::{reap_sandboxed, sandboxed_with, Proc, Run, Spec};
use std::path::{Path, PathBuf};
use std::time::Duration;

fn dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("jc-wall-reap-{name}-{}-{}", std::process::id(), jarvis_channels::store::now_ms()));
    std::fs::create_dir_all(&d).unwrap();
    std::fs::canonicalize(d).unwrap()
}

/// The profile of a turn as the engine and the bridge write it, over a base that allows everything else: it reads its
/// own mark and no other run's (a real profile denies everything by default), and denies a system file that outside
/// any sandbox is always readable.
fn turn_profile(home: &Path, name: &str) -> (PathBuf, PathBuf) {
    let marks = home.join("guest-marks");
    std::fs::create_dir_all(&marks).unwrap();
    let mark = marks.join(format!("sandbox-{name}"));
    std::fs::write(&mark, "").unwrap();
    let sb = home.join(format!("{name}.sb"));
    std::fs::write(&sb, format!("(version 1)\n(allow default)\n(deny file-read-data (literal \"/private/etc/shells\"))\n(deny file-read* (regex #\"/sandbox-[^/]*$\"))\n(allow file-read* (literal {:?}))\n", mark.display().to_string())).unwrap();
    (sb, mark)
}

fn alive(pid: i32) -> bool {
    // SAFETY: signal 0 only checks that the process exists
    unsafe { libc::kill(pid, 0) == 0 }
}

fn pid_in(p: &Path) -> i32 {
    for _ in 0..200 {
        if let Some(n) = std::fs::read_to_string(p).ok().and_then(|s| s.trim().parse().ok()) {
            return n;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    panic!("no pid in {}", p.display());
}

fn gone_within(pid: i32, d: Duration) -> bool {
    let end = std::time::Instant::now() + d;
    while std::time::Instant::now() < end {
        if !alive(pid) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    !alive(pid)
}

#[tokio::test]
async fn the_end_of_a_walled_run_kills_what_it_left_in_its_sandbox_and_nothing_else() {
    let home = dir("home");
    let run_dir = dir("run");
    let p = |n: &str| home.join(n).display().to_string();
    let (profile, mark) = turn_profile(&home, "turno-4242");
    // what a guest leaves behind: nohup + disown, a subshell, a double fork into a new session
    let script = format!(
        "nohup sleep 3701 >/dev/null 2>&1 & echo $! > {p1}; disown; (sleep 3702 >/dev/null 2>&1 & echo $! > {p2}); \
         python3 -c 'import os,sys,time\nif os.fork()==0:\n  os.setsid()\n  if os.fork()==0:\n    open(sys.argv[1],\"w\").write(str(os.getpid())); time.sleep(3703)' {p3} >/dev/null 2>&1; \
         while [ ! -s {p3} ]; do sleep 0.05; done",
        p1 = p("p1"),
        p2 = p("p2"),
        p3 = p("p3")
    );
    // must stay: a process outside any sandbox, and one in another turn's sandbox
    let mut outside = std::process::Command::new("sleep").arg("3704").spawn().unwrap();
    let (other, _) = turn_profile(&home, "turno-4343");
    let mut other_turn = std::process::Command::new("/usr/bin/sandbox-exec").arg("-f").arg(&other).args(["sleep", "3705"]).spawn().unwrap();
    let spec = Spec {
        main: Proc { program: "/usr/bin/sandbox-exec".into(), args: vec!["-f".into(), profile.display().to_string(), "/bin/sh".into(), "-c".into(), script], ..Default::default() },
        // a bridge that prints its address and lives until its stdin closes, like bridge.mjs
        bridge: Some(Proc { program: "/bin/sh".into(), args: vec!["-c".into(), "echo http://127.0.0.1:4242/chiave; cat >/dev/null".into()], ..Default::default() }),
        reap_mark: Some(mark.display().to_string()),
    };
    let left: Vec<i32> = {
        let mut run = Run::start(&run_dir, &spec, None).unwrap();
        let out = tokio::time::timeout(Duration::from_secs(30), run.wait()).await.expect("the run ends");
        assert_eq!(out.code, Some(0), "{}", String::from_utf8_lossy(&out.err));
        ["p1", "p2", "p3"].iter().map(|n| pid_in(&home.join(n))).collect()
    };
    for pid in &left {
        assert!(gone_within(*pid, Duration::from_secs(5)), "process {pid} outlived the walled run");
    }
    // `wait` returns when the main command has its exit code; the supervisor reaps right after, then removes the mark
    let end = std::time::Instant::now() + Duration::from_secs(5);
    while mark.exists() && std::time::Instant::now() < end {
        std::thread::sleep(Duration::from_millis(25));
    }
    assert!(!mark.exists(), "the run's mark goes with it");
    assert!(!PathBuf::from(format!("{}.decoy", mark.display())).exists(), "and the file next to it");
    assert!(matches!(outside.try_wait(), Ok(None)), "a process outside the sandbox stays");
    assert!(matches!(other_turn.try_wait(), Ok(None)), "another turn's process stays");
    let _ = outside.kill();
    let _ = other_turn.kill();
    let _ = outside.wait();
    let _ = other_turn.wait();
}

/// Kills and collects the child also when an assertion fails.
struct Child(std::process::Child);

impl Drop for Child {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// `sleep` under `profile`, returned once it runs inside the sandbox (the shell writes `ready` from there).
fn sandboxed_sleep(profile: &Path, ready: &Path) -> Child {
    let script = format!("echo $$ > '{}'; exec sleep 3706", ready.display());
    let child = Child(std::process::Command::new("/usr/bin/sandbox-exec").arg("-f").arg(profile).args(["/bin/sh", "-c", &script]).spawn().unwrap());
    pid_in(ready);
    child
}

/// Services of macOS and apps such as Beeper run in sandboxes of their own that may read the folder of the mark: they
/// answered like a process of the turn (reads the mark, not the system file) and were killed at every end of a guest
/// turn. No signal is sent before the list is checked: a wrong list on a developer's Mac would take those down too.
#[test]
fn a_program_whose_own_sandbox_reads_the_whole_folder_stays() {
    let home = dir("folder-reader");
    let (turn, mark) = turn_profile(&home, "turno-4545");
    let reader = home.join("reader.sb");
    std::fs::write(&reader, "(version 1)\n(allow default)\n(deny file-read-data (literal \"/private/etc/shells\"))\n").unwrap();
    let mut guest = sandboxed_sleep(&turn, &home.join("guest.pid"));
    let mut bystander = sandboxed_sleep(&reader, &home.join("bystander.pid"));
    let found = sandboxed_with(&mark);
    assert!(found.contains(&(guest.0.id() as i32)), "the turn's process is found: {found:?}");
    assert!(!found.contains(&(bystander.0.id() as i32)), "a program that reads the whole folder is not of the turn: {found:?}");
    assert_eq!(reap_sandboxed(&mark), 1, "only the turn's process is stopped");
    assert!(gone_within_child(&mut guest.0, Duration::from_secs(5)), "the turn's process is gone");
    assert!(matches!(bystander.0.try_wait(), Ok(None)), "the folder reader stays");
    let _ = std::fs::remove_dir_all(&home);
}

/// Like `gone_within`, for a child of this test: a killed child stays a zombie, alive for signal 0, until collected.
fn gone_within_child(child: &mut std::process::Child, d: Duration) -> bool {
    let end = std::time::Instant::now() + d;
    while std::time::Instant::now() < end {
        if matches!(child.try_wait(), Ok(Some(_))) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    false
}
