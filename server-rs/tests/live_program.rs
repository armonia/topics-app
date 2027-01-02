//! What the real program does off the threads of its runtime: both cases were
//! panics in the log of the first evening on this server (27 December).
#![cfg(unix)]

use std::io::Read;
use std::net::TcpListener;
use std::process::Command;
use std::time::{Duration, Instant};

use serde_json::json;

mod support;
use support::{Server, WAIT};

fn until(server: &Server, what: &str, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + WAIT;
    while !done() {
        assert!(Instant::now() < deadline, "{what}\n{}", server.log());
        std::thread::sleep(Duration::from_millis(100));
    }
}

const LICENSE_KEY: &str = "test:ZTfD3RGEnLDZzctcv5Sg_KmNOEo-F4bcRnJfaxmuyaA";
const LICENSE: &str = "eyJ2IjoxLCJwbGFuIjoidGVhbSIsImlpZCI6IjAwMDAwMDAwMDAwMDQwMDA4MDAwMDAwMSIsInNlYXRzIjoyLCJleHAiOjQxMDI0NDQ4MDAwMDB9.whug4mOtDLhW1t-ELZ0JzCWLfwVR2WA4thXfXlHx7mACIUmH27Kutw8dWHYWtJ5-ZyrU523kbE6prk8hqMjVDQ";

/// RUSTSRV-01: `rustls` has two providers in this program and picks neither alone.
#[test]
fn a_tls_connection_going_out_starts_its_handshake() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (said, heard) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut first = [0u8; 1];
            if stream.read_exact(&mut first).is_ok() {
                let _ = said.send(first[0]);
            }
        }
    });
    let mut server = Server::new("tls-out", false);
    // The relay is opened with a licence only: this one is signed by a key made for the test.
    let secrets = server.root.join("data/.topics-secrets");
    std::fs::create_dir_all(&secrets).unwrap();
    std::fs::write(secrets.join("installation-id"), "000000000000400080000001\n").unwrap();
    server.env = [("TOPICS_RELAY_URL", format!("https://127.0.0.1:{port}")), ("TOPICS_LICENSE_PUBKEYS", LICENSE_KEY.into()), ("TOPICS_LICENSE_TOKEN", LICENSE.into())]
        .map(|(name, value)| (name.to_string(), value))
        .into();
    server.start();
    let first = heard.recv_timeout(Duration::from_secs(30));
    assert!(!server.log().contains("panicked at"), "{}", server.log());
    // 0x16: a TLS handshake record.
    assert_eq!(first, Ok(0x16), "{}", server.log());
}

/// @covers HOOKS-03
/// The ceiling of a hook is kept by a thread of its own, which has no runtime.
#[test]
fn a_hook_past_its_ceiling_is_ended_with_its_children() {
    let mut server = Server::new("slow-hook", false);
    let pids = server.root.join("hook-pids");
    let script = format!("sleep 300 & echo $! >> '{0}'; echo $$ >> '{0}'; wait", pids.display());
    let hooks = json!({ "hooks": [{ "event": "worktree-create", "cmd": script, "timeoutMs": 700 }] });
    std::fs::write(server.root.join("topics/hooks.json"), hooks.to_string()).unwrap();
    server.start();
    let repo = server.root.join("home/repo");
    let git = |args: &[&str]| assert!(Command::new("git").arg("-C").arg(&repo).args(["-c", "user.name=t", "-c", "user.email=t@t"]).args(args).output().unwrap().status.success(), "git {args:?}");
    std::fs::create_dir_all(&repo).unwrap();
    git(&["init", "-q", "-b", "main"]);
    git(&["commit", "-q", "--allow-empty", "-m", "first"]);
    let project = server.api("POST", "/api/projects", json!({ "name": "Hook", "path": repo }));
    server.api("POST", "/api/worktrees", json!({ "project_id": project["id"], "name": "hooked", "mode": "branch", "base_ref": "main" }));

    let started = || std::fs::read_to_string(&pids).unwrap_or_default().lines().map(str::to_string).collect::<Vec<_>>();
    until(&server, "the hook never ran", || started().len() == 2);
    until(&server, "the ceiling was never reached", || server.log().contains("exceeded 700ms"));
    let running = |pid: &String| Command::new("kill").args(["-0", pid]).stderr(std::process::Stdio::null()).status().unwrap().success();
    let deadline = Instant::now() + Duration::from_secs(20);
    while started().iter().any(running) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(100));
    }
    let left: Vec<String> = started().into_iter().filter(running).collect();
    for pid in &left {
        let _ = Command::new("kill").args(["-9", pid]).status();
    }
    assert!(left.is_empty(), "left running: {left:?}\n{}", server.log());
    assert!(!server.log().contains("panicked at"), "{}", server.log());
}
