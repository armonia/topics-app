//! A one-shot command that cannot go on says why and leaves: no panic, no crash report.
use std::process::{Command, Stdio};

#[test]
fn closed_stdout_does_not_abort() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_jarvis-channels"))
        .args(["echo", "x".repeat(70_000).as_str()])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    drop(child.stdout.take());
    let out = child.wait_with_output().unwrap();
    use std::os::unix::process::ExitStatusExt;
    let stderr = String::from_utf8_lossy(&out.stderr);
    // the test profile unwinds (exit 101), the release profile aborts: both mean a panic
    assert!(!stderr.contains("panicked"), "panicked: {stderr}");
    assert_ne!(out.status.signal(), Some(libc::SIGABRT), "aborted: {stderr}");
}

/// An agent kept away from the database: the folder in its place cannot be opened by anyone, root included.
#[test]
fn a_database_that_does_not_open_is_said_and_does_not_abort() {
    let home = std::env::temp_dir().join(format!("jc-closed-db-{}", std::process::id()));
    std::fs::create_dir_all(home.join("channels.sqlite")).unwrap();
    for args in [vec!["cron-list"], vec!["cron", "list"], vec!["cron", "list", "--json"]] {
        let out = Command::new(env!("CARGO_BIN_EXE_jarvis-channels")).env("JARVIS_CHANNELS_HOME", &home).args(&args).output().unwrap();
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert_eq!(out.status.code(), Some(1), "{args:?}: {stderr}");
        assert!(stderr.contains("channels.sqlite: unable to open database file") && !stderr.contains("panicked"), "{args:?}: {stderr}");
    }
    let _ = std::fs::remove_dir_all(&home);
}
