//! How a tool's process is born and dies: the agent's environment
//! (`lib/agent-env.ts`) and agent priority (`lib/low-priority.ts`). The kill
//! of a whole tree is the host's ([`ProcessTree`]).

use std::path::{Path, PathBuf};

use crate::ports::ProcessTree;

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

/// SIGKILL to the group the command leads: what a dropped call can do at once.
/// pid 0 is no process: kill(0) would hit this process's own group.
pub(super) fn kill_group(pid: u32) {
    let Some(pid) = i32::try_from(pid).ok().filter(|p| *p > 0) else { return };
    #[cfg(unix)]
    // SAFETY: a plain signal; a target that is gone is an error nobody needs.
    unsafe {
        libc::kill(-pid, libc::SIGKILL);
    }
    #[cfg(windows)]
    let _ = std::process::Command::new("taskkill.exe").args(["/PID", &pid.to_string(), "/T", "/F"]).spawn();
}

/// The tree of one running command. Dropped while still armed (the caller's
/// future was cancelled), it kills the group at once: an abort never leaves it.
pub(super) struct Tree {
    pid: u32,
    armed: bool,
    /// The job object the child is put in. `taskkill /T` walks parent links, and
    /// Git Bash starts processes through a stub that exits: those outlive it.
    #[cfg(windows)]
    job: Option<job::Job>,
}

impl Tree {
    pub(super) fn of(child: &tokio::process::Child) -> Tree {
        Tree {
            pid: child.id().unwrap_or(0),
            armed: true,
            #[cfg(windows)]
            job: job::Job::attach(child),
        }
    }

    pub(super) fn pid(&self) -> u32 {
        self.pid
    }

    /// Stops the command and everything it started, without blocking.
    pub(super) fn stop(&self, processes: &dyn ProcessTree) {
        if self.pid != 0 {
            processes.kill_tree(self.pid);
        }
        #[cfg(windows)]
        if let Some(job) = &self.job {
            job.terminate();
        }
    }

    /// The answer went out: what the command left in the background stays.
    pub(super) fn release(mut self) {
        self.armed = false;
    }
}

impl Drop for Tree {
    fn drop(&mut self) {
        if self.armed {
            #[cfg(windows)]
            if let Some(job) = &self.job {
                return job.terminate();
            }
            kill_group(self.pid);
        }
    }
}

/// A Windows job object: what the child starts after joining it stays in it.
/// The same as the turn host's (`native/turn-host/src/platform.rs`).
#[cfg(windows)]
mod job {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW, TerminateJobObject};

    /// The handle kept as an integer so the futures that hold it stay `Send`.
    pub struct Job(usize);

    impl Job {
        /// A new job with the child in it; `None` when Windows refuses either step.
        pub fn attach(child: &tokio::process::Child) -> Option<Job> {
            let process = child.raw_handle()? as HANDLE;
            // SAFETY: a fresh unnamed job with default security; the handle is owned by the returned Job.
            let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if job.is_null() {
                return None;
            }
            let job = Job(job as usize);
            // SAFETY: both handles are live: the job was just created, the child has not been waited on.
            (unsafe { AssignProcessToJobObject(job.0 as HANDLE, process) } != 0).then_some(job)
        }

        pub fn terminate(&self) {
            // SAFETY: the handle is live until drop.
            unsafe { TerminateJobObject(self.0 as HANDLE, 1) };
        }
    }

    /// Closing the handle leaves the processes alone (no kill-on-close): a command
    /// that ended normally keeps what it put in the background, as on Unix.
    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: closed once, here.
            unsafe { CloseHandle(self.0 as HANDLE) };
        }
    }
}
