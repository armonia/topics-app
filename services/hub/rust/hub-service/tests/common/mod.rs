//! Pezzi comuni dei test d'integrazione: processi che muoiono con il test, porte libere, file di prova.
#![allow(dead_code)]
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

pub struct Proc(pub Child);
impl Drop for Proc {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// A port for a test server, never handed out twice by one test binary. A `bind(0)` port is released before the
/// server takes it, so a parallel test could get the same one and a test would read another test's service (or
/// nothing). These sit below the ephemeral range (32768 on Linux, 49152 on macOS): no outgoing connection takes them.
pub fn free_port() -> u16 {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    loop {
        let n = std::process::id() * 64 + NEXT.fetch_add(1, Ordering::SeqCst);
        let port = 20_000 + (n % 12_000) as u16;
        if TcpListener::bind(("127.0.0.1", port)).is_ok() {
            return port;
        }
    }
}

pub fn wait_up(port: u16) {
    for _ in 0..100 {
        if TcpStream::connect(("127.0.0.1", port)).is_ok() {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    panic!("port {port} did not come up");
}

pub fn write(p: &Path, v: &str) {
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, v).unwrap();
}

pub fn fake_anthropic() -> (Proc, u16) {
    let port = free_port();
    let p = Proc(Command::new(env!("CARGO_BIN_EXE_fake-anthropic")).args(["--port", &port.to_string()]).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap());
    wait_up(port);
    (p, port)
}

pub fn tmp_dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("hub-it-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    d
}

pub fn far_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64 + 86_400_000
}

/// The credentials blob of an OAuth account (`refresh = None` is a one-year token: no refresh token at all).
pub fn creds(token: &str, refresh: Option<&str>, expires_at: u64) -> String {
    let rt = refresh.map(|r| format!("\"{r}\"")).unwrap_or_else(|| "null".into());
    format!(r#"{{"claudeAiOauth":{{"accessToken":"{token}","refreshToken":{rt},"expiresAt":{expires_at},"scopes":["user:inference"],"subscriptionType":"max","rateLimitTier":"default_claude_max_20x"}}}}"#)
}
