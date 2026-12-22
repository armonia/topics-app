//! What differs between Unix and Windows for the processes the host starts and
//! the folders it reads. Everything else in the host is the same code on both.
//!
//! On Unix: a process group per command, stopped as `killProcessTree` of
//! `server/lib/process-tree.ts` does (SIGTERM, then SIGKILL five seconds later),
//! `/bin/bash`, `/bin/sh`, `/usr/bin/grep`, `$HOME`.
//!
//! On Windows there is no process group a signal can reach and no `/bin`:
//!  - a command starts in a new process group with no console window (the host
//!    runs under a GUI app, and a console program it starts would open one), and
//!    its tree is killed with `taskkill /T /F`, which follows parent links;
//!  - the `bash` tool runs Git Bash (Git for Windows), the shell the agents'
//!    commands are written for. Never `System32\bash.exe`: that is WSL, a Linux
//!    machine with other paths, other tools and its own home;
//!  - `grep` is the one Git for Windows ships beside its bash;
//!  - the home is `HOME` when set, else `USERPROFILE`.

use std::ffi::OsString;
use std::path::PathBuf;

/// The home folder as the environment names it, `None` when it does not.
pub(crate) fn home_var() -> Option<OsString> {
    #[cfg(windows)]
    {
        let set = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty());
        set("HOME").or_else(|| set("USERPROFILE"))
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME")
    }
}

/// Starts the child apart from the host, so `Tree::stop` reaches all it starts.
pub(crate) fn isolate(cmd: &mut tokio::process::Command) {
    #[cfg(unix)]
    {
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        cmd.creation_flags(windows::CREATE_NEW_PROCESS_GROUP | windows::CREATE_NO_WINDOW);
    }
}

/// The process tree of one command, so a kill reaches everything it started.
/// Unix: the process group `isolate` made. Windows: a job object the child is
/// put in right after the spawn; everything it starts afterwards joins it, also
/// the processes Git Bash starts through a stub that exits, which a walk of the
/// parent links (`taskkill /T`) misses: measured on the PC, a `sleep 30` behind
/// such a stub outlived `taskkill /T /F` and held the output pipe for 30 s.
pub(crate) struct Tree {
    pid: u32,
    #[cfg(windows)]
    job: Option<windows::Job>,
}

impl Tree {
    pub(crate) fn of(child: &tokio::process::Child) -> Tree {
        let pid = child.id().unwrap_or(0);
        #[cfg(windows)]
        {
            Tree { pid, job: windows::Job::attach(child) }
        }
        #[cfg(not(windows))]
        {
            Tree { pid }
        }
    }

    pub(crate) fn pid(&self) -> u32 {
        self.pid
    }

    /// Stops the command and everything it started. Best effort, never blocks.
    pub(crate) fn stop(&self) {
        // pid 0 is no process: on Unix kill(0) would hit the host's own group.
        if self.pid == 0 {
            return;
        }
        #[cfg(unix)]
        tokio::spawn(unix::stop_tree(self.pid as i32));
        #[cfg(windows)]
        match &self.job {
            Some(job) => job.terminate(),
            None => kill_tree(self.pid),
        }
    }
}

#[cfg(unix)]
mod unix {
    use std::collections::HashMap;
    use std::time::Duration;

    /// How long a tree has to leave by itself before it is forced.
    const GRACE: Duration = Duration::from_secs(5);
    const TABLE_DEADLINE: Duration = Duration::from_secs(5);

    /// Every process: its parent and when it started, which tells a reused pid from the same process.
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

    fn signal(pid: i32, sig: i32) {
        // SAFETY: a plain signal; a target that is gone is an error nobody needs.
        unsafe { libc::kill(pid, sig) };
    }

    /// `killProcessTree` with its `group`: the descendants, wherever they moved,
    /// and the group the command leads, which also holds children whose parent is gone.
    pub async fn stop_tree(root: i32) {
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

/// Kills a process and what it started, by pid only: `Tree::stop` when no job could be made.
#[cfg(windows)]
fn kill_tree(pid: u32) {
    use std::os::windows::process::CommandExt;
    // Spawned and not awaited: the host runs on one thread, and the callers already wait a grace period.
    let _ = std::process::Command::new(windows::system_tool("taskkill.exe"))
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(windows::CREATE_NO_WINDOW)
        .spawn();
}

/// The bash the `bash` tool runs; `None` when this machine has none.
pub(crate) fn bash_program() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        windows::git_root().map(|g| g.join("bin").join("bash.exe")).or_else(|| windows::on_path("bash.exe"))
    }
    #[cfg(not(windows))]
    {
        Some(PathBuf::from("/bin/bash"))
    }
}

/// The POSIX shell a hook command runs in.
pub(crate) fn sh_program() -> PathBuf {
    #[cfg(windows)]
    {
        // Git Bash reads a POSIX script; with no Git the spawn fails and the hook is skipped, as a missing /bin/sh would be.
        bash_program().unwrap_or_else(|| PathBuf::from("sh.exe"))
    }
    #[cfg(not(windows))]
    {
        PathBuf::from("/bin/sh")
    }
}

/// The grep the `grep` tool runs.
pub(crate) fn grep_program() -> PathBuf {
    #[cfg(windows)]
    {
        windows::git_root()
            .map(|g| g.join("usr").join("bin").join("grep.exe"))
            .filter(|p| p.is_file())
            .or_else(|| windows::on_path("grep.exe"))
            .unwrap_or_else(|| PathBuf::from("grep.exe"))
    }
    #[cfg(not(windows))]
    {
        PathBuf::from("/usr/bin/grep")
    }
}

#[cfg(windows)]
mod windows {
    use std::path::{Path, PathBuf};

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW, TerminateJobObject};

    pub const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

    /// A job object handle, kept as an integer so the futures that hold it stay `Send`.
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
    pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    fn var(k: &str) -> Option<PathBuf> {
        std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from)
    }

    /// A tool of Windows itself, by its full path when the system folder is known.
    pub fn system_tool(name: &str) -> PathBuf {
        var("SystemRoot").map(|r| r.join("System32").join(name)).unwrap_or_else(|| PathBuf::from(name))
    }

    /// The Git for Windows install: the machine-wide and the per-user folders, then the `git.exe` on PATH.
    pub fn git_root() -> Option<PathBuf> {
        let has_bash = |g: &Path| g.join("bin").join("bash.exe").is_file();
        let mut candidates: Vec<PathBuf> = Vec::new();
        for k in ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"] {
            candidates.extend(var(k).map(|p| p.join("Git")));
        }
        candidates.extend(var("LOCALAPPDATA").map(|p| p.join("Programs").join("Git")));
        // `<Git>\cmd\git.exe` or `<Git>\bin\git.exe`: the install is two levels up.
        candidates.extend(on_path("git.exe").and_then(|g| g.parent()?.parent().map(Path::to_path_buf)));
        candidates.into_iter().find(|g| has_bash(g))
    }

    /// `name` in a PATH folder, skipping the Windows folders (where `bash.exe` is WSL).
    pub fn on_path(name: &str) -> Option<PathBuf> {
        let system = var("SystemRoot").map(|r| r.to_string_lossy().to_lowercase());
        std::env::split_paths(&std::env::var_os("PATH")?)
            .filter(|dir| match &system {
                Some(s) => !dir.to_string_lossy().to_lowercase().starts_with(s.as_str()),
                None => true,
            })
            .map(|dir| dir.join(name))
            .find(|p| p.is_file())
    }
}
