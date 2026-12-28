//! `SUDO_ASKPASS` of a run started from the chat (CHAT-RUN-06).
//!
//! `sudo` starts it and reads the password from its output. Installed as a root
//! owned `setgid` file (`scripts/install-askpass.sh`): the kernel then tells the
//! server who is on the socket, and keeps the user's other processes out of this
//! one. It trusts nothing it is given: the server decides whether to answer.

#[cfg(target_os = "linux")]
fn main() -> std::process::ExitCode {
    match ask() {
        Some(()) => std::process::ExitCode::SUCCESS,
        None => std::process::ExitCode::FAILURE,
    }
}

#[cfg(target_os = "linux")]
fn ask() -> Option<()> {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::os::unix::net::UnixStream;

    // The password leaves only through the pipe `sudo` opened. A file, a named
    // pipe or a second reader of the pipe would be somebody keeping a copy.
    let out = std::fs::read_link("/proc/self/fd/1").ok()?;
    if !out.to_str()?.starts_with("pipe:[") || somebody_else_reads(&out) {
        return None;
    }
    let mut server = BufReader::new(UnixStream::connect(std::env::var_os("TOPICS_ASKPASS_SOCKET")?).ok()?);
    let mut line = String::new();
    server.read_line(&mut line).ok()?;
    if line != "ask\n" {
        return None;
    }
    let mut password = Vec::new();
    server.read_to_end(&mut password).ok()?;
    if password.is_empty() || somebody_else_reads(&out) {
        return None;
    }
    password.push(b'\n');
    let mut stdout = std::io::stdout().lock();
    stdout.write_all(&password).and_then(|()| stdout.flush()).ok()?;
    password.fill(0);
    Some(())
}

/// Is the output pipe held by a process of the user other than the one that
/// started us? `sudo` runs as root: its own end cannot be listed.
#[cfg(target_os = "linux")]
fn somebody_else_reads(pipe: &std::path::Path) -> bool {
    let me = std::process::id();
    let parent = std::os::unix::process::parent_id();
    let processes = std::fs::read_dir("/proc").into_iter().flatten().flatten();
    processes.filter_map(|e| e.file_name().to_str()?.parse::<u32>().ok()).filter(|pid| *pid != me && *pid != parent).any(|pid| {
        let open = std::fs::read_dir(format!("/proc/{pid}/fd")).into_iter().flatten().flatten();
        open.into_iter().any(|fd| std::fs::read_link(fd.path()).is_ok_and(|to| to == pipe))
    })
}

#[cfg(not(target_os = "linux"))]
fn main() -> std::process::ExitCode {
    std::process::ExitCode::FAILURE
}
