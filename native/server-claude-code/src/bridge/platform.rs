//! The platform choices the daemon and its client share
//! (`runtime/bridges/pty-bridge-platform.mjs`, the functions these two call). The daemon
//! is a process of its own, so it cannot ask the server for them.

use std::path::PathBuf;

use md5::{Digest, Md5};

/// First eight hex digits of the md5, as both sides name sockets and stores.
pub fn hash8(basis: &[u8]) -> String {
    Md5::digest(basis).iter().take(4).map(|b| format!("{b:02x}")).collect()
}

pub fn ai_bridge_socket_path(hash: &str) -> String {
    if cfg!(windows) {
        format!("\\\\.\\pipe\\topics-ai-bridge-{hash}")
    } else {
        format!("/tmp/topics-ai-bridge-{hash}.sock")
    }
}

/// Whether the socket is a file whose existence says something.
pub const SOCKET_IS_FILE: bool = !cfg!(windows);

pub fn pid_path_for(socket_path: &str) -> PathBuf {
    if cfg!(windows) {
        let leaf = socket_path.rsplit('\\').next().filter(|s| !s.is_empty()).unwrap_or("topics-pty-bridge");
        return std::env::temp_dir().join(format!("{leaf}.pid"));
    }
    PathBuf::from(socket_path.strip_suffix(".sock").map_or_else(|| socket_path.to_owned(), |s| format!("{s}.pid")))
}

/// The launchd session of this process; `None` outside macOS, `""` when dead.
pub fn gui_session_name() -> Option<String> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let child = std::process::Command::new("/bin/launchctl")
        .arg("managername")
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .spawn();
    let Ok(mut child) = child else { return Some(String::new()) };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => {
                let mut out = String::new();
                if let Some(mut pipe) = child.stdout.take() {
                    let _ = std::io::Read::read_to_string(&mut pipe, &mut out);
                }
                return Some(out.trim().to_owned());
            }
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(std::time::Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Some(String::new());
            }
        }
    }
}

/// The daemon is outside the graphical session and the server inside it.
pub fn bridge_outside_gui_session(bridge_session: Option<&str>, server_session: impl FnOnce() -> Option<String>) -> bool {
    match bridge_session {
        None | Some("Aqua") => false,
        Some(_) => server_session().as_deref() == Some("Aqua"),
    }
}

/// The user's home from the account database, not from a possibly clobbered `$HOME`.
pub fn real_home() -> String {
    #[cfg(unix)]
    {
        // SAFETY: getpwuid_r writes into the buffers we own and we check its result.
        unsafe {
            let mut entry: libc::passwd = std::mem::zeroed();
            let mut buffer = vec![0 as libc::c_char; 16 * 1024];
            let mut found: *mut libc::passwd = std::ptr::null_mut();
            let rc = libc::getpwuid_r(libc::getuid(), &mut entry, buffer.as_mut_ptr(), buffer.len(), &mut found);
            if rc == 0 && !found.is_null() && !entry.pw_dir.is_null() {
                let home = std::ffi::CStr::from_ptr(entry.pw_dir).to_string_lossy().into_owned();
                if !home.is_empty() {
                    return home;
                }
            }
        }
        std::env::var("HOME").unwrap_or_default()
    }
    #[cfg(not(unix))]
    {
        std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default()
    }
}

/// `process.kill(pid, 0)` succeeds.
pub fn pid_alive(pid: i64) -> bool {
    #[cfg(unix)]
    {
        // SAFETY: signal 0 only probes.
        i32::try_from(pid).is_ok_and(|pid| pid != 0 && unsafe { libc::kill(pid, 0) } == 0)
    }
    #[cfg(not(unix))]
    {
        u32::try_from(pid).is_ok_and(|pid| {
            pid != 0
                && std::process::Command::new("tasklist")
                    .args(["/FI", &format!("PID eq {pid}"), "/NH"])
                    .output()
                    .is_ok_and(|o| String::from_utf8_lossy(&o.stdout).contains(&pid.to_string()))
        })
    }
}

/// Signal a process by number. On Windows every signal ends it.
pub fn signal_pid(pid: u32, signal: i32) {
    #[cfg(unix)]
    {
        if let Ok(pid) = i32::try_from(pid) {
            if pid > 0 {
                // SAFETY: a plain kill(2) on one process.
                unsafe { libc::kill(pid, signal) };
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = signal;
        let _ = std::process::Command::new("taskkill").args(["/F", "/PID", &pid.to_string()]).output();
    }
}

pub const SIGINT: i32 = 2;
pub const SIGKILL: i32 = 9;
pub const SIGTERM: i32 = 15;

/// The number of a signal name, for this platform.
pub fn signal_number(name: &str) -> Option<i32> {
    #[cfg(unix)]
    {
        Some(match name {
            "SIGHUP" => libc::SIGHUP,
            "SIGINT" => libc::SIGINT,
            "SIGQUIT" => libc::SIGQUIT,
            "SIGILL" => libc::SIGILL,
            "SIGTRAP" => libc::SIGTRAP,
            "SIGABRT" | "SIGIOT" => libc::SIGABRT,
            "SIGBUS" => libc::SIGBUS,
            "SIGFPE" => libc::SIGFPE,
            "SIGKILL" => libc::SIGKILL,
            "SIGUSR1" => libc::SIGUSR1,
            "SIGSEGV" => libc::SIGSEGV,
            "SIGUSR2" => libc::SIGUSR2,
            "SIGPIPE" => libc::SIGPIPE,
            "SIGALRM" => libc::SIGALRM,
            "SIGTERM" => libc::SIGTERM,
            "SIGCHLD" => libc::SIGCHLD,
            "SIGCONT" => libc::SIGCONT,
            "SIGSTOP" => libc::SIGSTOP,
            "SIGTSTP" => libc::SIGTSTP,
            "SIGTTIN" => libc::SIGTTIN,
            "SIGTTOU" => libc::SIGTTOU,
            "SIGWINCH" => libc::SIGWINCH,
            _ => return None,
        })
    }
    #[cfg(not(unix))]
    {
        match name {
            "SIGINT" => Some(SIGINT),
            "SIGKILL" => Some(SIGKILL),
            "SIGTERM" => Some(SIGTERM),
            _ => None,
        }
    }
}
