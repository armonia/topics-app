//! The proxy for Claude Code sessions outside Topics, on a server started for
//! the test: off unless its variable names a port, published next to the daemon
//! state while it listens, gone with the server.
//!
//! @covers EXTPROXY-01

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::Value;

struct Server {
    child: Child,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

fn start(root: &Path, proxy_port: u16) -> Server {
    for dir in ["home", "topics", "data", "app", "public"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    let mut command = Command::new(env!("CARGO_BIN_EXE_topics-server-rs"));
    command.env_clear();
    if let Some(system) = std::env::var_os("SystemRoot") {
        command.env("SystemRoot", system);
    }
    let child = command
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("TOPICS_RUST_SOLO", "1")
        .env("TOPICS_E2E", "1")
        .env("NO_TLS", "1")
        .env("SERVER_HOST", "127.0.0.1")
        .env("PORT", "0")
        .env("TOPICS_EXTERNAL_PROXY_PORT", proxy_port.to_string())
        .env("HOME", root.join("home"))
        .env("TOPICS_HOME", root.join("topics"))
        .env("DATA_DIR", root.join("data"))
        .env("APP_DATA_DIR", root.join("app"))
        .env("TOPICS_PUBLIC_DIR", root.join("public"))
        .env("TOPICS_FRONT_ROOT", root)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    Server { child }
}

fn until<T>(server: &mut Server, what: &str, mut read: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(90);
    loop {
        if let Some(found) = read() {
            return found;
        }
        assert!(server.child.try_wait().unwrap().is_none() && Instant::now() < deadline, "{what}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[test]
fn the_server_opens_the_proxy_and_takes_its_state_away_when_it_goes() {
    let root = std::env::temp_dir().join(format!("solo-external-proxy-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let port = free_port();
    let mut server = start(&root, port);
    let file = root.join("topics/external-proxy.json");
    let state: Value = until(&mut server, "no proxy state", || serde_json::from_slice(&std::fs::read(&file).ok()?).ok());
    assert_eq!((state["host"].as_str(), state["port"].as_u64()), (Some("127.0.0.1"), Some(u64::from(port))));
    assert!(Path::new(state["caCertificatePath"].as_str().unwrap()).starts_with(root.join("topics")));
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.write_all(b"GET /health HTTP/1.1\r\nhost: x\r\n\r\n").unwrap();
    let mut answer = String::new();
    stream.read_to_string(&mut answer).unwrap();
    assert!(answer.starts_with("HTTP/1.1 200") && answer.contains("\"status\":\"ok\""), "{answer}");
    #[cfg(unix)]
    {
        until(&mut server, "no daemon state", || std::fs::read(root.join("topics/daemon-state.json")).ok());
        // SAFETY: a signal to the child this test started and still holds.
        unsafe { libc::kill(server.child.id() as libc::pid_t, libc::SIGTERM) };
        let deadline = Instant::now() + Duration::from_secs(30);
        while server.child.try_wait().unwrap().is_none() {
            assert!(Instant::now() < deadline, "the server did not stop");
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(!file.exists(), "the state file outlived the server");
    }
    drop(server);
    let _ = std::fs::remove_dir_all(&root);
}
