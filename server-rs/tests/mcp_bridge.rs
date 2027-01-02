//! The server program as the Topics MCP bridge of an agent's CLI: what an
//! installed app, which has no Bun, launches.
//! @covers RUSTSRV-13

use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

/// @covers MCPSRV-01
#[test]
fn the_server_program_answers_mcp_on_stdio() {
    let home = std::env::temp_dir().join(format!("topics-mcp-flag-{}", std::process::id()));
    std::fs::create_dir_all(&home).expect("home");
    let mut child = Command::new(env!("CARGO_BIN_EXE_topics-server-rs"))
        .args(["--topics-mcp-bridge", "--base-url=http://127.0.0.1:9", "--session-key=s"])
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .env("TOPICS_HOME", &home)
        // Were the flag not handled, the whole server would start: keep it off any real port and state.
        .env("BUN_PORT", "0")
        .env("TOPICS_DATA_DIR", &home)
        .env("TOPICS_FRONT_ROOT", &home)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn");
    let mut stdin = child.stdin.take().expect("stdin");
    let request = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}"#;
    writeln!(stdin, "{request}").expect("write");
    stdin.flush().expect("flush");
    let stdout = child.stdout.take().expect("stdout");
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let _ = BufReader::new(stdout).read_line(&mut line);
        let _ = send.send(line);
    });
    let answer = receive.recv_timeout(Duration::from_secs(20));
    drop(stdin);
    let _ = child.kill();
    let _ = child.wait();
    let _ = std::fs::remove_dir_all(&home);
    let answer = answer.expect("no answer on stdout");
    assert!(answer.contains("\"serverInfo\""), "{answer}");
}
