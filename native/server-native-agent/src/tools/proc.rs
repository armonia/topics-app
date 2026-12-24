//! How a tool's process is born and dies: the agent's environment
//! (`lib/agent-env.ts`), agent priority (`lib/low-priority.ts`) and the kill of
//! the whole tree (`killProcessTree` of `lib/process-tree.ts`).

use std::path::{Path, PathBuf};

const ENV_ALLOWLIST: &[&str] = &[
    "PATH", "HOME", "TERM", "LANG", "LC_ALL", "LC_CTYPE", "NODE_ENV", "TZ", "USER", "SHELL", "TMPDIR",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "ANTHROPIC_API_KEY",
    "APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
    "SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT",
    "TEMP", "TMP", "ProgramData", "ProgramFiles", "ProgramFiles(x86)",
    "ProgramW6432", "CommonProgramFiles", "USERNAME", "USERDOMAIN",
    "COMPUTERNAME", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS",
];
const ENV_DENY: &[&str] = &["API_KEY", "TOKEN", "SECRET", "PASSWORD", "PRIVATE_KEY", "CREDENTIAL", "AUTH"];

/// The server's own environment, cleaned: none of its secrets reaches a command.
pub(super) fn agent_base_env() -> Vec<(String, String)> {
    let mut env = Vec::new();
    for key in ENV_ALLOWLIST {
        let Ok(value) = std::env::var(key) else { continue };
        let upper = key.to_uppercase();
        if value.is_empty() || (*key != "ANTHROPIC_API_KEY" && ENV_DENY.iter().any(|d| upper.contains(d))) {
            continue;
        }
        env.push((key.to_string(), value));
    }
    // The browser preload, so a script the agent runs opens no local chrome.
    if std::env::var("PW_OFFLOAD").as_deref() != Ok("off") {
        let preload = super::home_dir().join(".claude/setup/shared/pw-offload/preload.cjs");
        if preload.exists() {
            env.push(("NODE_OPTIONS".into(), format!("--require={}", preload.to_string_lossy())));
        }
    }
    env
}

/// `lowPriorityArgv`: what runs for an agent never outranks the person at the keyboard.
pub(super) fn low_priority_argv(argv: Vec<String>) -> Vec<String> {
    if cfg!(windows) {
        return argv;
    }
    let mut out = Vec::new();
    if cfg!(target_os = "macos") && Path::new("/usr/sbin/taskpolicy").exists() {
        out.extend(["/usr/sbin/taskpolicy", "-c", "utility"].map(String::from));
    }
    if Path::new("/usr/bin/nice").exists() {
        out.extend(["/usr/bin/nice", "-n", "15"].map(String::from));
    }
    out.extend(argv);
    out
}

/// The program of the `bash` tool. On Windows the TypeScript names a path that
/// does not exist there; Git Bash is looked up on PATH instead.
pub(super) fn bash_program() -> PathBuf {
    if cfg!(windows) {
        PathBuf::from("bash.exe")
    } else {
        PathBuf::from("/bin/bash")
    }
}

/// Starts the child in a group of its own, so a kill reaches what it starts.
pub(super) fn isolate(command: &mut tokio::process::Command) {
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    command.creation_flags(0x0000_0200 | 0x0800_0000); // new process group, no window
}

#[cfg(unix)]
mod unix {
    use std::collections::HashMap;
    use std::time::Duration;

    const GRACE: Duration = Duration::from_secs(5);
    const TABLE_DEADLINE: Duration = Duration::from_secs(5);

    /// Every process: its parent and when it started, which tells a reused pid apart.
    async fn table() -> HashMap<i32, (i32, String)> {
        let ps = tokio::process::Command::new("ps").args(["-axo", "pid=,ppid=,lstart="]).kill_on_drop(true).output();
        let Ok(Ok(out)) = tokio::time::timeout(TABLE_DEADLINE, ps).await else { return HashMap::new() };
        let text = String::from_utf8_lossy(&out.stdout).into_owned();
        let row = |line: &str| {
            let mut fields = line.split_whitespace();
            let (pid, parent) = (fields.next()?.parse().ok()?, fields.next()?.parse().ok()?);
            Some((pid, (parent, fields.collect::<Vec<_>>().join(" "))))
        };
        text.lines().filter_map(row).collect()
    }

    pub fn signal(pid: i32, sig: i32) {
        // SAFETY: a plain signal; a target that is gone is an error nobody needs.
        unsafe { libc::kill(pid, sig) };
    }

    /// SIGTERM to the descendants, wherever they moved, and to the group the
    /// command leads; SIGKILL after the grace to whoever is still the same process.
    pub async fn stop_tree(root: i32) {
        // The group goes first: it does not wait for `ps`.
        let before = table().await;
        let mut tree = vec![root];
        let mut next = 0;
        while let Some(&parent) = tree.get(next) {
            tree.extend(before.iter().filter(|(pid, (p, _))| *p == parent && **pid != parent).map(|(pid, _)| *pid));
            next += 1;
        }
        tree.iter().for_each(|pid| signal(*pid, libc::SIGTERM));
        signal(-root, libc::SIGTERM);
        tokio::time::sleep(GRACE).await;
        let after = table().await;
        let started = |at: &HashMap<i32, (i32, String)>, pid: i32| at.get(&pid).map(|(_, s)| s.clone());
        for pid in tree.iter().filter(|pid| after.contains_key(pid) && started(&before, **pid) == started(&after, **pid)) {
            signal(*pid, libc::SIGKILL);
        }
        // The group's id is the leader's pid: not when that pid is another process by now.
        if !after.contains_key(&root) || started(&before, root) == started(&after, root) {
            signal(-root, libc::SIGKILL);
        }
    }
}

/// The tree of one running command. Dropped while still armed (the caller's
/// future was cancelled), it kills the group at once: an abort never leaves it.
pub(super) struct Tree {
    pid: u32,
    armed: bool,
}

impl Tree {
    pub(super) fn of(child: &tokio::process::Child) -> Tree {
        Tree { pid: child.id().unwrap_or(0), armed: true }
    }

    pub(super) fn pid(&self) -> u32 {
        self.pid
    }

    /// Stops the command and everything it started, without blocking.
    pub(super) fn stop(&self) {
        // pid 0 is no process: kill(0) would hit this process's own group.
        let Ok(pid) = i32::try_from(self.pid) else { return };
        if pid == 0 {
            return;
        }
        #[cfg(unix)]
        tokio::spawn(unix::stop_tree(pid));
        #[cfg(windows)]
        let _ = std::process::Command::new("taskkill.exe").args(["/PID", &pid.to_string(), "/T", "/F"]).spawn();
    }

    /// The answer went out: what the command left in the background stays.
    pub(super) fn release(mut self) {
        self.armed = false;
    }
}

impl Drop for Tree {
    fn drop(&mut self) {
        if !self.armed || self.pid == 0 {
            return;
        }
        #[cfg(unix)]
        if let Ok(pid) = i32::try_from(self.pid) {
            unix::signal(-pid, libc::SIGKILL);
        }
        #[cfg(windows)]
        self.stop();
    }
}
