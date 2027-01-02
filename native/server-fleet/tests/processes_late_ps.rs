//! The stop the server makes of a process, on a system whose `ps` answers late. In a file of
//! its own: it puts that `ps` in the PATH of the whole process.
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command};
use std::time::Duration;

use topics_server_fleet::api::processes as api;

fn leader(script: &str) -> Child {
    Command::new("/bin/bash").args(["-c", script]).process_group(0).spawn().expect("bash")
}

/// The list says of a stranger that it is a child of ours: its pid was, until the child ended
/// while `ps` was answering.
///
/// @covers PROC-CLOCK-01
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pid_that_changed_hands_while_ps_answered_gets_no_signal_from_the_server() {
    let dir = std::env::temp_dir().join(format!("fleet-late-ps-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("folder");
    let (mut stranger, mut command) = (leader("sleep 60; :"), leader("sleep 60; :"));
    // The first answer is the late one. It holds for the columns asked before and for those asked now.
    let path = std::env::var("PATH").unwrap_or_default();
    let text = format!(
        "#!/bin/bash\nexport PATH='{path}'\nif mkdir '{at}/asked' 2>/dev/null; then\nreal=$(ps \"$@\"); sleep 1.5\necho \"$real\" | awk '$1 == {other} {{ $2 = {root} }} {{ print }}'\nelse\nexec ps \"$@\"\nfi\n",
        at = dir.display(),
        other = stranger.id(),
        root = command.id(),
    );
    std::fs::write(dir.join("ps"), text).expect("script");
    std::fs::set_permissions(dir.join("ps"), std::fs::Permissions::from_mode(0o755)).expect("executable");
    std::env::set_var("PATH", format!("{}:{path}", dir.display()));

    api::kill_process_tree(command.id(), Duration::from_millis(300), true).await;
    let mut ended = false;
    for _ in 0..100 {
        ended = command.try_wait().expect("status").is_some();
        if ended {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // The second signal comes after the grace.
    tokio::time::sleep(Duration::from_secs(2)).await;
    let spared = stranger.try_wait().expect("status").is_none();
    for child in [&mut stranger, &mut command] {
        let _ = child.kill();
        let _ = child.wait();
    }
    let _ = std::fs::remove_dir_all(&dir);
    assert!(ended, "the command was not stopped");
    assert!(spared, "a process that was never ours got a signal");
}
