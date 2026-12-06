//! A one-shot command whose stdout is closed must not abort (no panic, no crash report).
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
