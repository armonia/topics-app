//! Bun behind the front. Two arrangements:
//!
//! - Bun started us (the setting is on): it gave us its port and the secret.
//!   We live as long as the pipe on our stdin, and Bun restarts us if we die.
//! - We were started on our own: we start Bun. If we are killed, Bun keeps
//!   running, and the next front takes it over instead of starting a second
//!   one, so no turn is lost.

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};

use crate::config::Config;
use crate::Error;

pub struct Upstream {
    pub port: u16,
    pub secret: String,
    owner: Owner,
}

enum Owner {
    /// No Bun: this process is the server.
    None,
    /// Bun is our parent.
    Parent,
    /// Bun is our child.
    Child(Child, PathBuf),
    /// Bun outlived the front before us.
    Adopted(u32, PathBuf),
}

pub async fn connect(config: &Config) -> Result<Upstream, Error> {
    if let Some(port) = config.upstream_port {
        let secret = config.secret.clone().ok_or("TOPICS_FRONT_UPSTREAM_PORT without TOPICS_FRONT_SECRET")?;
        return Ok(Upstream { port, secret, owner: Owner::Parent });
    }
    let state = state_file(config);
    if let Some((port, secret)) = read_state(&state) {
        if let Some(pid) = ping(port, &secret).await {
            eprintln!("[front] taking over the running Bun server (pid {pid})");
            return Ok(Upstream { port, secret, owner: Owner::Adopted(pid, state) });
        }
    }
    let secret = new_secret()?;
    // Taken between here and its bind, Bun fails loudly and we exit.
    let port = free_port()?;
    let command: Vec<String> = match std::env::var("TOPICS_FRONT_BUN_CMD") {
        Ok(json) => serde_json::from_str(&json)?,
        Err(_) => ["bun", "--no-env-file", "server.ts"].map(String::from).to_vec(),
    };
    let (program, args) = command.split_first().ok_or("TOPICS_FRONT_BUN_CMD is empty")?;
    let mut child = Command::new(program)
        .args(args)
        .current_dir(&config.root)
        .env("PORT", port.to_string())
        .env("BUN_PORT", port.to_string())
        .env("TOPICS_FRONT_SECRET", &secret)
        .env("TOPICS_FRONT_PUBLIC_PORT", config.port.to_string())
        .stdin(Stdio::null())
        .spawn()
        .map_err(|e| format!("cannot start Bun ({program}): {e}"))?;
    write_state(&state, port, &secret)?;
    loop {
        if ping(port, &secret).await.is_some() {
            break;
        }
        if let Some(status) = child.try_wait()? {
            return Err(format!("Bun exited while starting: {status}").into());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Ok(Upstream { port, secret, owner: Owner::Child(child, state) })
}

impl Upstream {
    /// The server without Bun: `port` is the listener that answers for what is not ported.
    pub fn none(port: u16) -> Result<Self, Error> {
        Ok(Self { port, secret: new_secret()?, owner: Owner::None })
    }

    /// What Bun says about the access gate. `None` when it does not say: the gate
    /// then stays Bun's, which is always there behind.
    pub async fn gate_info(&self) -> Option<serde_json::Value> {
        ask(self.port, &self.secret, "/__front/gate", |body| serde_json::from_str::<serde_json::Value>(body).ok().filter(|v| v.get("enabled").is_some())).await
    }

    /// Returns when the front has to end.
    pub async fn supervise(self) -> Result<(), Error> {
        let stop = stop_signal();
        tokio::pin!(stop);
        match self.owner {
            Owner::None => {
                stop.await;
                Ok(())
            }
            Owner::Parent => {
                let mut stdin = tokio::io::stdin();
                let mut buffer = [0u8; 64];
                let gone = async { while matches!(stdin.read(&mut buffer).await, Ok(n) if n > 0) {} };
                tokio::select! { _ = gone => {}, _ = &mut stop => {} }
                // The stdin read sits in a blocking thread the runtime would wait for.
                std::process::exit(0)
            }
            Owner::Child(mut child, state) => {
                let status = tokio::select! {
                    status = child.wait() => status?,
                    _ = &mut stop => {
                        // Bun drains its turns on SIGTERM: ask, then wait for it.
                        if let Some(pid) = child.id() { terminate(pid); }
                        child.wait().await?
                    }
                };
                let _ = std::fs::remove_file(state);
                std::process::exit(status.code().unwrap_or(1))
            }
            Owner::Adopted(pid, state) => {
                let port = self.port;
                let secret = self.secret;
                let gone = async {
                    let mut missed = 0;
                    while missed < 5 {
                        tokio::time::sleep(Duration::from_secs(1)).await;
                        missed = if ping(port, &secret).await.is_some() { 0 } else { missed + 1 };
                    }
                };
                tokio::select! {
                    // Exiting with an error is what makes a supervisor start over, with a new Bun.
                    _ = gone => Err("the Bun server taken over is gone".into()),
                    _ = &mut stop => {
                        terminate(pid);
                        while ping(port, &secret).await.is_some() {
                            tokio::time::sleep(Duration::from_millis(100)).await;
                        }
                        let _ = std::fs::remove_file(state);
                        Ok(())
                    }
                }
            }
        }
    }
}

#[cfg(unix)]
async fn stop_signal() {
    use tokio::signal::unix::{signal, SignalKind};
    let (Ok(mut term), Ok(mut int)) = (signal(SignalKind::terminate()), signal(SignalKind::interrupt())) else {
        return std::future::pending().await;
    };
    tokio::select! { _ = term.recv() => {}, _ = int.recv() => {} }
}

#[cfg(not(unix))]
async fn stop_signal() {
    if tokio::signal::ctrl_c().await.is_err() {
        std::future::pending::<()>().await;
    }
}

#[cfg(unix)]
fn terminate(pid: u32) {
    // SAFETY: `kill` takes a pid and a signal number, nothing of ours is borrowed.
    unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
}

#[cfg(not(unix))]
fn terminate(pid: u32) {
    let _ = std::process::Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).status();
}

/// Below the ephemeral range of every system (Linux starts at 32768, macOS and Windows
/// at 49152). Bun binds its port seconds after we choose it, and one the kernel had
/// handed out could go to an outgoing connection in between: "is port 40333 in use?".
const UPSTREAM_PORTS: std::ops::Range<u16> = 30_000..32_768;

/// A free port for Bun, from a random place so that two servers do not try the same.
fn free_port() -> Result<u16, Error> {
    let mut bytes = [0u8; 2];
    getrandom::fill(&mut bytes).map_err(|e| format!("no randomness: {e}"))?;
    first_free(UPSTREAM_PORTS, usize::from(u16::from_ne_bytes(bytes))).ok_or_else(|| "no free port for Bun".into())
}

fn first_free(ports: std::ops::Range<u16>, start: usize) -> Option<u16> {
    let start = start % ports.len().max(1);
    ports.clone().cycle().skip(start).take(ports.len()).find(|port| std::net::TcpListener::bind(("127.0.0.1", *port)).is_ok())
}

fn new_secret() -> Result<String, Error> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("no randomness: {e}"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Bun answers its pid to whoever holds the secret, and nothing to anybody else.
async fn ping(port: u16, secret: &str) -> Option<u32> {
    let pid = |body: &str| body.split_once("front-pid=").and_then(|(_, rest)| rest.split_once(';')).and_then(|(pid, _)| pid.parse().ok());
    ask(port, secret, "/__front/ping", pid).await
}

/// A question of the front itself to Bun: the secret and no caller. Reads the
/// body until `parse` understands it.
async fn ask<T>(port: u16, secret: &str, path: &str, parse: impl Fn(&str) -> Option<T>) -> Option<T> {
    let exchange = async {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.ok()?;
        let request = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nx-topics-front: {secret}\r\nConnection: close\r\n\r\n");
        stream.write_all(request.as_bytes()).await.ok()?;
        let mut answer = Vec::new();
        let mut chunk = [0u8; 2048];
        loop {
            let read = stream.read(&mut chunk).await.ok()?;
            answer.extend_from_slice(&chunk[..read]);
            let text = String::from_utf8_lossy(&answer);
            if let Some(found) = text.split_once("\r\n\r\n").and_then(|(_, body)| parse(body)) {
                return Some(found);
            }
            if read == 0 || answer.len() > 65_536 {
                return None;
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(2), exchange).await.ok().flatten()
}

/// Next to the daemon's own state file, one per public port.
fn state_file(config: &Config) -> PathBuf {
    let home = std::env::var_os("TOPICS_HOME").map(PathBuf::from).unwrap_or_else(|| {
        let user = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).unwrap_or_default();
        PathBuf::from(user).join(".topics")
    });
    home.join(format!("front-{}.json", config.port))
}

fn read_state(path: &PathBuf) -> Option<(u16, String)> {
    let value: serde_json::Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    let port = u16::try_from(value.get("port")?.as_u64()?).ok()?;
    Some((port, value.get("secret")?.as_str()?.to_string()))
}

/// Readable by this user only: the secret lets a process say where it is calling from.
fn write_state(path: &PathBuf, port: u16, secret: &str) -> Result<(), Error> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let _ = std::fs::remove_file(path);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let body = serde_json::json!({ "port": port, "secret": secret }).to_string();
    std::io::Write::write_all(&mut options.open(path)?, body.as_bytes())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_port_of_bun_is_free_and_no_outgoing_connection_can_take_it() {
        for _ in 0..50 {
            assert!(UPSTREAM_PORTS.contains(&free_port().unwrap()));
        }
        let held = std::net::TcpListener::bind(("127.0.0.1", free_port().unwrap())).unwrap();
        let taken = held.local_addr().unwrap().port();
        assert_ne!(first_free(taken..taken + 2, 0), Some(taken));
        assert_eq!(first_free(taken..taken + 1, 7), None);
        assert_eq!(first_free(taken..taken, 0), None);
    }
}
