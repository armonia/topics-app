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

    use crate::chat_procs::{group, started_of};

    /// How long a tree has to leave by itself before it is forced.
    const GRACE: Duration = Duration::from_secs(5);
    const TABLE_DEADLINE: Duration = Duration::from_secs(5);

    /// Every process and its parent.
    async fn table() -> Vec<(i32, i32)> {
        let ps = tokio::process::Command::new("ps").args(["-axo", "pid=,ppid="]).kill_on_drop(true).output();
        let Ok(Ok(out)) = tokio::time::timeout(TABLE_DEADLINE, ps).await else { return Vec::new() };
        let text = String::from_utf8_lossy(&out.stdout).into_owned();
        let row = |line: &str| {
            let mut fields = line.split_whitespace();
            Some((fields.next()?.parse().ok()?, fields.next()?.parse().ok()?))
        };
        text.lines().filter_map(row).collect()
    }

    /// Which process each pid is now; one that is gone, or that nobody can tell, is not there.
    async fn marks(pids: Vec<i32>) -> HashMap<i32, String> {
        let mark = |pid: i32| Some((pid, started_of(u32::try_from(pid).ok()?)?));
        tokio::task::spawn_blocking(move || pids.into_iter().filter_map(mark).collect()).await.unwrap_or_default()
    }

    async fn members(root: i32) -> Vec<i32> {
        let Ok(leader) = u32::try_from(root) else { return Vec::new() };
        let read = tokio::time::timeout(TABLE_DEADLINE, tokio::task::spawn_blocking(move || group(leader)));
        let found = read.await.ok().and_then(Result::ok).unwrap_or_default();
        found.into_iter().filter_map(|pid| i32::try_from(pid).ok()).collect()
    }

    fn signal(pid: i32, sig: i32) {
        // SAFETY: a plain signal; a target that is gone is an error nobody needs.
        unsafe { libc::kill(pid, sig) };
    }

    /// `killProcessTree` with its `group`: the descendants, wherever they moved,
    /// and the group the command leads, which also holds children whose parent is gone.
    pub async fn stop_tree(root: i32) {
        let parents = table().await;
        let mut tree = vec![root];
        let mut next = 0;
        while let Some(&parent) = tree.get(next) {
            tree.extend(parents.iter().filter(|(pid, p)| *p == parent && *pid != parent).map(|(pid, _)| *pid));
            next += 1;
        }
        let orphans: Vec<i32> = members(root).await.into_iter().filter(|pid| !tree.contains(pid)).collect();
        tree.extend(orphans);
        // Read before the signal: after the grace a pid alone may be somebody else's.
        let known = marks(tree.clone()).await;
        tree.iter().for_each(|pid| signal(*pid, libc::SIGTERM));
        signal(-root, libc::SIGTERM);
        tokio::time::sleep(GRACE).await;
        force(root, &known).await;
    }

    /// SIGKILL to what is still the process it was in `known`, and to the group while one of
    /// them is in it: that is the proof the group is still the command's. In doubt a process
    /// is left alive, and said.
    async fn force(root: i32, known: &HashMap<i32, String>) {
        let now = marks(known.keys().copied().collect()).await;
        let same = |pid: &i32| known.get(pid).is_some_and(|then| now.get(pid) == Some(then));
        let group = members(root).await;
        if group.iter().any(same) {
            signal(-root, libc::SIGKILL);
        } else if !group.is_empty() {
            eprintln!("[turn-host] the group {root} is left alone: nobody can say that {group:?} are still the command's");
        }
        for (pid, mark) in &now {
            if same(pid) {
                signal(*pid, libc::SIGKILL);
            } else {
                eprintln!("[turn-host] pid {pid} is another process by now ({mark}): left alone");
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use std::os::unix::process::CommandExt;
        use std::process::{Child, Command, Stdio};

        use super::*;

        fn leader(script: &str) -> (Child, i32) {
            let child = Command::new("/bin/bash").args(["-c", script]).process_group(0).stdout(Stdio::null()).spawn().expect("bash");
            let pid = child.id() as i32;
            (child, pid)
        }

        /// No process, or one that ended and waits for its parent.
        async fn ended(pid: i32) -> bool {
            for _ in 0..40 {
                if started_of(pid as u32).is_none() {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            false
        }

        async fn of_group(root: i32, at_least: usize) -> Vec<i32> {
            for _ in 0..100 {
                let found = members(root).await;
                if found.len() >= at_least {
                    return found;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            panic!("the group {root} never had {at_least} processes");
        }

        /// @covers PROC-CLOCK-01
        #[tokio::test]
        async fn a_command_that_ignores_the_first_signal_is_forced() {
            let (mut child, pid) = leader("trap '' TERM; while :; do sleep 0.2; done");
            tokio::time::sleep(Duration::from_millis(300)).await;
            stop_tree(pid).await;
            assert!(ended(pid).await, "still running after the force");
            child.wait().expect("reaped");
        }

        /// The pid of a command that ended is another process's by now: it is not ours to kill.
        ///
        /// @covers PROC-CLOCK-01
        #[tokio::test]
        async fn a_process_that_took_the_pid_of_ours_is_left_alive() {
            let (mut stranger, pid) = leader("sleep 60 & wait");
            let group = of_group(pid, 2).await;
            let ours = |mark: &str| group.iter().map(|pid| (*pid, mark.to_owned())).collect::<HashMap<_, _>>();
            force(pid, &ours("an earlier process")).await;
            force(pid, &HashMap::new()).await;
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert!(group.iter().all(|pid| started_of(*pid as u32).is_some()), "a process that is not ours was killed");

            // Control: the same call with the right marks does force them.
            force(pid, &marks(group.clone()).await).await;
            assert!(ended(pid).await && ended(group[1]).await);
            stranger.wait().expect("reaped");
        }

        /// The command is over and a child of its group is not: the child proves the group, and
        /// what that child started meanwhile goes too.
        ///
        /// @covers PROC-CLOCK-01
        #[tokio::test]
        async fn what_a_finished_command_left_in_its_group_is_forced() {
            let (mut child, root) = leader("(trap '' TERM; sleep 0.5; sleep 60 & while :; do sleep 0.2; done) & sleep 0.2");
            let known = marks(of_group(root, 2).await.into_iter().filter(|pid| *pid != root).collect()).await;
            child.wait().expect("the command is over");
            tokio::time::sleep(Duration::from_millis(900)).await;
            let left = members(root).await;
            assert!(!left.is_empty() && !left.contains(&root), "{left:?}");
            force(root, &known).await;
            for pid in left {
                assert!(ended(pid).await, "{pid} outlived the force");
            }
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
