//! What the registry keeps of a background shell of the agent, and what goes with it when it dies.
#![cfg(unix)]

use std::collections::{HashMap, HashSet};
use std::os::unix::process::CommandExt;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use topics_server_fleet::api::{commands::*, processes};
use topics_server_fleet::ports::commands::fake::FakeHost;

/// The machine itself, until it stops answering.
struct Machine {
    runtime: tokio::runtime::Runtime,
    silent: AtomicBool,
}

impl ShellProbes for Machine {
    fn cli_pid(&self, _: &str) -> Option<u32> {
        Some(std::process::id())
    }
    fn descendants(&self, _: u32, _: bool) -> HashSet<u32> {
        HashSet::new()
    }
    fn started_under(&self, roots: &[u32]) -> Option<HashMap<u32, HashMap<u32, String>>> {
        (!self.silent.load(Ordering::SeqCst)).then(|| self.runtime.block_on(processes::started_under(roots))).flatten()
    }
    fn commands_of(&self, _: &[u32]) -> Vec<(u32, String)> {
        Vec::new()
    }
}

fn alive(pid: u32) -> bool {
    Command::new("/bin/bash").args(["-c", &format!("kill -0 {pid}")]).stderr(std::process::Stdio::null()).status().is_ok_and(|s| s.success())
}

fn within(what: impl Fn() -> bool) -> bool {
    let until = Instant::now() + Duration::from_secs(20);
    while Instant::now() < until {
        if what() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    what()
}

/// A server the shell started, in a group of its own: no signal to the shell reaches it. The
/// machine does not answer at the last look before the shell dies: what was seen earlier counts.
///
/// @covers BGSHELL-04
#[test]
fn what_a_dead_shell_left_is_stopped_even_if_the_last_look_got_no_answer() {
    let dir = std::env::temp_dir().join(format!("fleet-shells-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("folder");
    let note = dir.join("server");
    let script = format!("set -m; sleep 60 & echo $! > {}; wait", note.display());
    let mut shell = Command::new("/bin/bash").args(["-c", &script]).process_group(0).spawn().expect("bash");
    let read = || std::fs::read_to_string(&note).ok()?.trim().parse::<u32>().ok();
    assert!(within(|| read().is_some()));
    let server = read().expect("a pid");

    let commands = Commands::new(Arc::new(FakeHost::default()), dir.clone());
    let meta = ShellMeta { shell_id: "1".into(), session_key: "s".into(), ..Default::default() };
    commands.insert_running(ScriptProcess { process_id: "shell".into(), source: Some("shell".into()), pid: Some(i64::from(shell.id())), shell: Some(meta), ..Default::default() });
    let machine = Machine { runtime: tokio::runtime::Runtime::new().expect("runtime"), silent: AtomicBool::new(false) };
    let seen = || commands.running_rows().iter().find_map(|r| r.shell.clone()).map(|s| s.tree).unwrap_or_default();

    commands.reconcile_background_shells(&machine);
    let first = seen();
    machine.silent.store(true, Ordering::SeqCst);
    commands.reconcile_background_shells(&machine);
    let second = seen();

    let _ = shell.kill();
    shell.wait().expect("reaped");
    let left = alive(server);
    commands.reconcile_background_shells(&machine);
    let gone = within(|| !alive(server));
    let _ = Command::new("/bin/bash").args(["-c", &format!("kill -9 {server}")]).stderr(std::process::Stdio::null()).status();
    let _ = std::fs::remove_dir_all(&dir);
    assert!(first.len() == 1 && first.contains_key(&server), "{first:?}");
    assert_eq!(first, second, "no answer is not «nothing runs there»");
    assert!(left, "the server went with the shell: the test proves nothing");
    assert!(gone, "what the shell left is still running");
}
