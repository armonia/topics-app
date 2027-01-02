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

/// The forced stop of a command (PROC-CLOCK-01). One rule commands it: a signal, the first
/// one too, goes only to a process recognised as the command's in ONE reading, or to the
/// command's group. Pid, parent, group and start come together: asked one after the other, a
/// pid that changed hands in between was taken for ours.
#[cfg(unix)]
mod unix {
    use std::collections::{HashMap, HashSet};
    use std::time::Duration;

    use tokio::time::Instant;

    use crate::chat_procs::{seen_row, Seen, SEEN_COLUMNS};

    /// How long a tree has to leave by itself before it is forced.
    const GRACE: Duration = Duration::from_secs(5);
    /// What a stop waits for a reading, all its tries together.
    const READING_DEADLINE: Duration = Duration::from_secs(5);
    /// An answer older than this says who the processes were, not who they are.
    const FRESH: Duration = Duration::from_secs(1);

    type Reading = HashMap<u32, Seen>;

    /// Who answers what runs on this machine.
    enum Source {
        #[cfg(target_os = "linux")]
        Kernel,
        /// The `ps` to run: one question for every process.
        #[cfg_attr(target_os = "linux", allow(dead_code))]
        Ps(std::path::PathBuf),
    }

    impl Source {
        fn of_this_system() -> Source {
            #[cfg(target_os = "linux")]
            {
                Source::Kernel
            }
            #[cfg(not(target_os = "linux"))]
            {
                Source::Ps("ps".into())
            }
        }

        async fn read(&self) -> Option<Reading> {
            match self {
                #[cfg(target_os = "linux")]
                Source::Kernel => tokio::task::spawn_blocking(crate::chat_procs::all_seen).await.ok(),
                Source::Ps(program) => {
                    // Killed when nobody waits for it any more: a stuck one would hold the host open.
                    let mut ps = tokio::process::Command::new(program);
                    ps.args(["-axo", SEEN_COLUMNS]).env("LC_ALL", "C").env("TZ", "UTC").stdin(std::process::Stdio::null()).kill_on_drop(true);
                    let out = ps.output().await.ok()?;
                    let rows: Reading = String::from_utf8_lossy(&out.stdout).lines().filter_map(seen_row).collect();
                    // This very process is always in it.
                    (!rows.is_empty()).then_some(rows)
                }
            }
        }

        /// A reading that is still true: one that came late is asked again.
        async fn fresh(&self) -> Option<Reading> {
            let until = Instant::now() + READING_DEADLINE;
            loop {
                let asked = Instant::now();
                let reading = tokio::time::timeout_at(until, self.read()).await.ok()??;
                if asked.elapsed() <= FRESH {
                    return Some(reading);
                }
            }
        }
    }

    fn signal(pid: i32, sig: i32) {
        // SAFETY: a plain signal; a target that is gone is an error nobody needs.
        unsafe { libc::kill(pid, sig) };
    }

    /// To those of `tree` outside the group: the ones in it get the group's own signal.
    fn signal_outside(tree: &Reading, group: u32, sig: i32) {
        for (pid, _) in tree.iter().filter(|(_, seen)| seen.group != group) {
            if let Some(pid) = i32::try_from(*pid).ok().filter(|pid| *pid > 1) {
                signal(pid, sig);
            }
        }
    }

    /// `seeds` and everything they started, wherever it moved.
    fn with_descendants(reading: &Reading, seeds: impl Iterator<Item = u32>) -> Reading {
        let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
        for (pid, seen) in reading {
            children.entry(seen.parent).or_default().push(*pid);
        }
        let (mut tree, mut queue) = (Reading::new(), seeds.collect::<Vec<_>>());
        while let Some(pid) = queue.pop() {
            if let Some(seen) = reading.get(&pid).filter(|_| !tree.contains_key(&pid)) {
                tree.insert(pid, seen.clone());
                queue.extend(children.get(&pid).into_iter().flatten());
            }
        }
        tree
    }

    /// The command leads its group: whoever is in it, also with its parent gone, and what
    /// they started.
    fn tree_of(reading: &Reading, root: u32) -> Reading {
        with_descendants(reading, reading.iter().filter(|(_, seen)| seen.group == root).map(|(pid, _)| *pid))
    }

    fn pids(of: impl Iterator<Item = u32>) -> String {
        let mut all: Vec<u32> = of.collect();
        all.sort_unstable();
        all.iter().map(u32::to_string).collect::<Vec<_>>().join(", ")
    }

    fn say(said: &mut Vec<String>, line: String) {
        eprintln!("[turn-host] {line}");
        said.push(line);
    }

    pub async fn stop_tree(root: i32) {
        if let Some(root) = u32::try_from(root).ok().filter(|root| *root > 1) {
            stop(root, &Source::of_this_system()).await;
        }
    }

    /// SIGTERM to the command and all it started, then SIGKILL to what is left. What it said
    /// is also its answer.
    async fn stop(root: u32, source: &Source) -> Vec<String> {
        let mut said = Vec::new();
        let mut known = source.fresh().await.map(|reading| tree_of(&reading, root));
        if let Some(tree) = &known {
            signal_outside(tree, root, libc::SIGTERM);
        }
        signal(-(root as i32), libc::SIGTERM);
        let forced_at = Instant::now() + GRACE;
        if known.is_none() {
            say(&mut said, format!("nobody answers what runs here: only the group {root} was asked to stop, what left it was not"));
            // Asked again while the group leaves: who is found now is asked now.
            known = tokio::time::timeout_at(forced_at, source.fresh()).await.ok().flatten().map(|reading| tree_of(&reading, root));
            if let Some(tree) = &known {
                signal_outside(tree, root, libc::SIGTERM);
            }
        }
        tokio::time::sleep_until(forced_at).await;
        force(root, known.unwrap_or_default(), source, &mut said).await;
        said
    }

    /// SIGKILL to what is still a process of `known`, to what those started meanwhile, and to
    /// the group while one of them is in it: that is the proof the group is still the
    /// command's. In doubt a process is left alive, and said.
    async fn force(root: u32, known: Reading, source: &Source, said: &mut Vec<String>) {
        let Some(now) = source.fresh().await else {
            let left = if known.is_empty() { "whatever is left".to_owned() } else { format!("what is left of {}", pids(known.keys().copied())) };
            return say(said, format!("nobody answers what runs here: {left} of the command {root} was not forced"));
        };
        let same: HashSet<u32> = known.iter().filter(|(pid, then)| now.get(pid).is_some_and(|now| now.started == then.started)).map(|(pid, _)| *pid).collect();
        let ours = with_descendants(&now, same.iter().copied());
        signal_outside(&ours, root, libc::SIGKILL);
        if ours.values().any(|seen| seen.group == root) {
            signal(-(root as i32), libc::SIGKILL);
        } else {
            let group = pids(now.iter().filter(|(_, seen)| seen.group == root).map(|(pid, _)| *pid));
            if !group.is_empty() {
                say(said, format!("the group {root} is left alone: nobody can say that {group} are still the command's"));
            }
        }
        let another = pids(known.keys().copied().filter(|pid| now.contains_key(pid) && !same.contains(pid)));
        if !another.is_empty() {
            say(said, format!("{another} of the command {root} are other processes by now: left alone"));
        }
    }

    #[cfg(test)]
    mod tests {
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::process::CommandExt;
        use std::path::PathBuf;
        use std::process::{Child, Command, Stdio};

        use super::*;
        use crate::chat_procs::started_of;

        /// A command as `isolate` starts it: in a group it leads.
        fn command(script: &str) -> (Child, u32) {
            let child = Command::new("/bin/bash").args(["-c", script]).process_group(0).stdout(Stdio::null()).stderr(Stdio::null()).spawn().expect("bash");
            let pid = child.id();
            (child, pid)
        }

        fn alive(pid: u32) -> bool {
            started_of(pid).is_some()
        }

        async fn until(what: impl Fn() -> bool) -> bool {
            for _ in 0..60 {
                if what() {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            false
        }

        /// A folder of one test, with a `ps` that does `first` when asked the first time and
        /// `others` after that.
        struct Bench(PathBuf);

        impl Bench {
            fn new(name: &str, first: &str, others: &str) -> Bench {
                let dir = std::env::temp_dir().join(format!("forced-stop-{name}-{}", std::process::id()));
                let _ = std::fs::remove_dir_all(&dir);
                std::fs::create_dir_all(&dir).expect("folder");
                let at = dir.display();
                let text = format!("#!/bin/bash\necho $$ >> {at}/asked\nif [ $(wc -l < {at}/asked) -eq 1 ]; then\n{first}\nelse\n{others}\nfi\n");
                std::fs::write(dir.join("ps"), text).expect("script");
                std::fs::set_permissions(dir.join("ps"), std::fs::Permissions::from_mode(0o755)).expect("executable");
                Bench(dir)
            }
            fn source(&self) -> Source {
                Source::Ps(self.0.join("ps"))
            }
            fn file(&self, name: &str) -> String {
                self.0.join(name).display().to_string()
            }
            async fn pid(&self, name: &str) -> u32 {
                let read = || std::fs::read_to_string(self.0.join(name)).ok()?.trim().parse::<u32>().ok();
                assert!(until(|| read().is_some()).await, "{name} was never written");
                read().expect("a pid")
            }
        }

        impl Drop for Bench {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        const TRUE_PS: &str = "exec ps \"$@\"";
        const STUCK_PS: &str = "exec sleep 290";

        /// The answer comes late, and the pid it gives to a child of ours is a stranger's by
        /// now: no signal reaches it, not even the first.
        ///
        /// @covers PROC-CLOCK-01
        #[tokio::test]
        async fn a_pid_that_changed_hands_while_ps_answered_gets_no_signal() {
            let (mut stranger, other) = command("sleep 60; :");
            let (mut child, root) = command("sleep 60; :");
            let late = format!("real=$(ps \"$@\"); sleep 1.5; echo \"$real\" | awk '$1 == {other} {{ print {other}, {root}, {other}, \"S Sat Jan 1 00:00:00 2000\"; next }} {{ print }}'");
            let bench = Bench::new("stranger", &late, TRUE_PS);
            stop(root, &bench.source()).await;
            assert!(until(|| !alive(root)).await, "the command is still there");
            let spared = alive(other) && stranger.try_wait().expect("status").is_none();
            signal(-(other as i32), libc::SIGKILL);
            stranger.wait().expect("reaped");
            child.wait().expect("reaped");
            assert!(spared, "a process that was never ours got a signal");
        }

        /// A child born, and gone to a group of its own, while `ps` was answering.
        ///
        /// @covers PROC-CLOCK-01
        #[tokio::test]
        async fn a_child_born_while_ps_answered_is_stopped_too() {
            let bench = Bench::new("newborn", "real=$(ps \"$@\"); sleep 2.5; echo \"$real\"", TRUE_PS);
            let (mut child, root) = command(&format!("set -m; sleep 1; sleep 60 & echo $! > {}; wait", bench.file("born")));
            stop(root, &bench.source()).await;
            let born = bench.pid("born").await;
            let gone = until(|| !alive(born)).await;
            signal(born as i32, libc::SIGKILL);
            child.wait().expect("reaped");
            assert!(gone, "{born} was left alive, and nobody said it");
        }

        /// `ps` never answers: the group is stopped all the same, what left it stays and is
        /// said, and no `ps` stays behind to hold the host open.
        ///
        /// @covers PROC-CLOCK-01
        #[tokio::test]
        async fn with_no_answer_the_group_is_stopped_and_the_rest_is_said() {
            let bench = Bench::new("silent", STUCK_PS, STUCK_PS);
            let (mut child, root) = command(&format!("set -m; sleep 60 & echo $! > {}; wait", bench.file("apart")));
            let apart = bench.pid("apart").await;
            let source = bench.source();
            let stopping = stop(root, &source);
            tokio::pin!(stopping);
            let over = tokio::time::timeout(READING_DEADLINE + Duration::from_secs(2), &mut stopping).await;
            assert!(over.is_err() && !alive(root), "the group was not stopped within the deadline of one reading");
            let said = stopping.await;
            let left = alive(apart);
            signal(apart as i32, libc::SIGKILL);
            child.wait().expect("reaped");
            assert!(left, "a process nobody recognised was killed");
            assert!(said.len() == 2 && said[0].contains("what left it was not") && said[1].contains("was not forced"), "{said:?}");
            let asked = std::fs::read_to_string(bench.0.join("asked")).expect("asked");
            let stuck: Vec<u32> = asked.lines().filter_map(|pid| pid.parse().ok()).collect();
            assert!(stuck.len() >= 2 && until(|| stuck.iter().all(|pid| !alive(*pid))).await, "a stuck ps is still there: {stuck:?}");
        }

        /// The first answer never comes and the second does: who left the group is stopped then.
        ///
        /// @covers PROC-CLOCK-01
        #[tokio::test]
        async fn who_is_found_only_after_the_first_signal_is_stopped_then() {
            let bench = Bench::new("second", STUCK_PS, TRUE_PS);
            let (mut child, root) = command(&format!("trap : TERM; set -m; sleep 60 & echo $! > {}; while :; do sleep 0.2; done", bench.file("apart")));
            let apart = bench.pid("apart").await;
            let said = stop(root, &bench.source()).await;
            assert!(until(|| !alive(root) && !alive(apart)).await, "{said:?}");
            child.wait().expect("reaped");
            assert_eq!(said.len(), 1, "{said:?}");
        }

        /// A command that does not leave by itself, and a child it starts on its way out, in a
        /// group of its own. With what this system asks, and with `ps`.
        ///
        /// @covers PROC-CLOCK-01
        #[tokio::test]
        async fn a_command_that_ignores_the_first_signal_is_forced_with_what_it_started_meanwhile() {
            for (name, source) in [("own", Source::of_this_system()), ("ps", Source::Ps("ps".into()))] {
                let bench = Bench::new(&format!("stubborn-{name}"), TRUE_PS, TRUE_PS);
                let (late, ready) = (bench.file("late"), bench.file("ready"));
                let (mut child, root) = command(&format!("trap 'set -m; sleep 60 & echo $! > {late}; set +m' TERM; echo 1 > {ready}; while :; do sleep 0.2; done"));
                bench.pid("ready").await;
                let said = stop(root, &source).await;
                let late = bench.pid("late").await;
                assert!(until(|| !alive(root) && !alive(late)).await, "{name}: {said:?}");
                child.wait().expect("reaped");
                assert!(said.is_empty(), "{name}: {said:?}");
            }
        }

        /// The pid, and the group, of a command that ended are another's by now.
        ///
        /// @covers PROC-CLOCK-01
        #[tokio::test]
        async fn a_process_that_took_the_pid_of_ours_is_left_alive_and_said() {
            let source = Source::of_this_system();
            let (mut stranger, pid) = command("sleep 60 & wait");
            let group = || async { tree_of(&source.fresh().await.expect("a reading"), pid) };
            let mut now = group().await;
            while now.len() < 2 {
                tokio::time::sleep(Duration::from_millis(50)).await;
                now = group().await;
            }
            let before: Reading = now.iter().map(|(pid, seen)| (*pid, Seen { started: "an earlier process".into(), ..seen.clone() })).collect();
            for known in [before, Reading::new()] {
                let (mut said, expected) = (Vec::new(), if known.is_empty() { 1 } else { 2 });
                force(pid, known, &source, &mut said).await;
                assert_eq!(said.len(), expected, "{said:?}");
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert!(now.keys().all(|pid| alive(*pid)), "a process that is not ours was killed");

            // Control: what is known for what it is does go.
            force(pid, now.clone(), &source, &mut Vec::new()).await;
            assert!(until(|| now.keys().all(|pid| !alive(*pid))).await);
            stranger.wait().expect("reaped");
        }

        /// The command is over and a child of its group is not: the child proves the group, and
        /// what it started there meanwhile goes too.
        ///
        /// @covers PROC-CLOCK-01
        #[tokio::test]
        async fn what_a_finished_command_left_in_its_group_is_forced() {
            let source = Source::of_this_system();
            let (mut child, root) = command("(trap '' TERM; sleep 1; sleep 60 & while :; do sleep 0.2; done) & sleep 0.5");
            tokio::time::sleep(Duration::from_millis(250)).await;
            let mut known = tree_of(&source.fresh().await.expect("a reading"), root);
            known.remove(&root);
            child.wait().expect("the command is over");
            tokio::time::sleep(Duration::from_millis(1_400)).await;
            let left = tree_of(&source.fresh().await.expect("a reading"), root);
            assert!(left.len() > 1 && !left.contains_key(&root), "{left:?}");
            force(root, known, &source, &mut Vec::new()).await;
            assert!(until(|| left.keys().all(|pid| !alive(*pid))).await, "{left:?}");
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
