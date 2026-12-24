//! The long drain of a finished command (`lib/command-process.ts`), on a real
//! shell. The fast rounds are cut to zero so the slow pause is reached at once.
#![cfg(unix)]

use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use topics_server_fleet::api::commands::{command_argv, Platform};

struct Temp(PathBuf);

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn temp(name: &str) -> Temp {
    let dir = std::env::temp_dir().join(format!("fleet-drain-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    Temp(dir)
}

/// Runs `command` through the wrapper, calls `during` with the group id, and
/// returns the exit code the leader wrote with the time it took.
fn drain(dir: &Temp, command: &str, during: impl FnOnce(u32, &str)) -> (String, Duration) {
    let exit = dir.0.join("exit");
    let stop = dir.0.join("stop").to_string_lossy().into_owned();
    let mut argv = command_argv(command, &exit.to_string_lossy(), &stop, Platform::current(), None).unwrap();
    argv[2] = argv[2].replace("_topics_fast_rounds=30", "_topics_fast_rounds=0");
    assert!(argv[2].contains("_topics_fast_rounds=0"));
    let started = Instant::now();
    let mut child = Command::new(&argv[0]).args(&argv[1..]).env("TMPDIR", &dir.0).env("STOP", &stop).stdin(Stdio::null()).process_group(0).spawn().unwrap();
    during(child.id(), &stop);
    child.wait().unwrap();
    (std::fs::read_to_string(exit).unwrap().trim().to_string(), started.elapsed())
}

#[test]
fn a_stop_asked_before_the_drain_never_takes_the_long_pause() {
    let dir = temp("asked");
    // The stop file is there before the drain starts: only `_topics_stop=$4` lets it be seen.
    let (code, took) = drain(&dir, "(trap '' TERM; sleep 2) & : > \"$STOP\"; exit 7", |_, _| {});
    assert_eq!(code, "7");
    assert!(took < Duration::from_secs(8), "slept through the stop: {took:?}");
}

#[test]
fn a_stop_wakes_the_long_pause_and_the_exit_code_survives() {
    let dir = temp("woken");
    let (code, took) = drain(&dir, "(trap '' TERM; sleep 3) & exit 7", |group, stop| {
        std::thread::sleep(Duration::from_millis(1200));
        std::fs::write(stop, "").unwrap();
        // SAFETY: the group of the child spawned above.
        unsafe { libc::kill(-(group as i32), libc::SIGTERM) };
    });
    assert_eq!(code, "7");
    assert!(took < Duration::from_secs(8), "slept through the stop: {took:?}");
}
