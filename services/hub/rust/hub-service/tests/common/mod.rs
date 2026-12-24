//! Pezzi comuni dei test d'integrazione: processi che muoiono con il test, porte libere, file di prova.
#![allow(dead_code)]
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Output, Stdio};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

pub struct Proc(pub Child);
impl Drop for Proc {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Held while a port probe is open and while a child starts. Tests of one binary are threads of one process: a child
/// forked while another thread is probing inherits the probe socket until its exec, so the "free" port is still taken
/// when its server binds it ("Address already in use"), `wait_up` connects to the ghost, and the test then reads an
/// empty answer, a reset or a dead upstream. Every child of these tests starts through the helpers below.
static FORK: Mutex<()> = Mutex::new(());

fn no_fork() -> MutexGuard<'static, ()> {
    FORK.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn spawn(cmd: &mut Command) -> Child {
    let _g = no_fork();
    cmd.spawn().unwrap()
}

pub fn status(cmd: &mut Command) -> ExitStatus {
    spawn(cmd).wait().unwrap()
}

pub fn output(cmd: &mut Command) -> Output {
    spawn(cmd.stdout(Stdio::piped()).stderr(Stdio::piped())).wait_with_output().unwrap()
}

pub fn free_port() -> u16 {
    let _g = no_fork();
    TcpListener::bind("127.0.0.1:0").and_then(|l| l.local_addr()).map(|a| a.port()).unwrap()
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
    let p = Proc(spawn(Command::new(env!("CARGO_BIN_EXE_fake-anthropic")).args(["--port", &port.to_string()]).stdout(Stdio::null()).stderr(Stdio::null())));
    wait_up(port);
    (p, port)
}

/// A test folder that goes away with the test, passed or panicked. Declare it before the processes that
/// write in it (or after them in a struct), so they are dead when it is removed.
pub struct TmpDir(PathBuf);
impl std::ops::Deref for TmpDir {
    type Target = Path;
    fn deref(&self) -> &Path {
        &self.0
    }
}
impl AsRef<std::ffi::OsStr> for TmpDir {
    fn as_ref(&self) -> &std::ffi::OsStr {
        self.0.as_os_str()
    }
}
impl AsRef<Path> for TmpDir {
    fn as_ref(&self) -> &Path {
        &self.0
    }
}
impl Drop for TmpDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub fn tmp_dir(name: &str) -> TmpDir {
    static SWEEP: std::sync::Once = std::sync::Once::new();
    SWEEP.call_once(sweep_dead);
    let d = std::env::temp_dir().join(format!("hub-it-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    TmpDir(d)
}

/// A killed test process runs no `Drop`: remove its folders, once they are an hour old and its pid is gone.
#[cfg(not(unix))]
fn sweep_dead() {}

#[cfg(unix)]
fn sweep_dead() {
    let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) else { return };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let Some(pid) = name.strip_prefix("hub-it-").and_then(|n| n.rsplit('-').next()?.parse::<i32>().ok()) else { continue };
        let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|a| a > Duration::from_secs(3600));
        // signal 0 only asks: ESRCH is the one answer that means no such process
        let gone = unsafe { libc::kill(pid, 0) } == -1 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH);
        if old && gone {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

pub fn far_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64 + 86_400_000
}

/// The credentials blob of an OAuth account (`refresh = None` is a one-year token: no refresh token at all).
pub fn creds(token: &str, refresh: Option<&str>, expires_at: u64) -> String {
    let rt = refresh.map(|r| format!("\"{r}\"")).unwrap_or_else(|| "null".into());
    format!(r#"{{"claudeAiOauth":{{"accessToken":"{token}","refreshToken":{rt},"expiresAt":{expires_at},"scopes":["user:inference"],"subscriptionType":"max","rateLimitTier":"default_claude_max_20x"}}}}"#)
}
