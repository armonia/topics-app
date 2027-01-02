//! The forced stop of a command and of what it started (PROC-CLOCK-01), the one text of the
//! turn host and of the server.
//!
//! One rule commands it: a signal, the first one too, goes only to a process recognised as
//! the command's in ONE reading, to the command's group, or to the very process whoever asks
//! has named. Pid, parent, group and start come together: asked one after the other, a pid
//! that changed hands in between was taken for ours.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use tokio::time::Instant;

use crate::chat_procs::{seen_row, Seen, SEEN_COLUMNS};

/// What a stop waits for a reading, all its tries together.
const READING_DEADLINE: Duration = Duration::from_secs(5);
/// An answer older than this says who the processes were, not who they are.
const FRESH: Duration = Duration::from_secs(1);
/// For how long a reading is asked again when none comes: a loaded Mac answers late for minutes.
const PATIENCE: Duration = Duration::from_secs(if cfg!(test) { 8 } else { 240 });
/// The wait before the second try. It doubles at each one, up to the longest.
const PAUSE: Duration = Duration::from_millis(if cfg!(test) { 100 } else { 2_000 });
const LONGEST_PAUSE: Duration = Duration::from_secs(30);
/// How often the number of a stop is looked at, and after how long without a look nobody can
/// say any more that it was never free: far less than the system takes to go round its numbers.
const LOOK: Duration = Duration::from_millis(250);
const BLINK: Duration = Duration::from_secs(2);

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

    /// The same, asked again at growing distances until `until`, while one of `numbers` is there.
    async fn patient(&self, until: Instant, numbers: &[i32]) -> Option<Reading> {
        let mut pause = PAUSE;
        loop {
            if let Some(reading) = self.fresh().await {
                return Some(reading);
            }
            if !numbers.iter().any(|number| exists(*number)) || Instant::now() + pause >= until {
                return None;
            }
            tokio::time::sleep(pause).await;
            pause = (pause * 2).min(LONGEST_PAUSE);
        }
    }
}

fn signal(pid: u32, sig: i32) {
    send(i32::try_from(pid).unwrap_or(0), sig);
}

/// A negative `target` is a group. 0, 1 and -1 would reach this process's group, init or everything.
fn send(target: i32, sig: i32) {
    if target.unsigned_abs() > 1 {
        // SAFETY: a plain signal; a target that is gone is an error nobody needs.
        unsafe { libc::kill(target, sig) };
    }
}

/// Whether a process, or for a negative `target` a group, is there and ours to signal.
fn exists(target: i32) -> bool {
    // SAFETY: signal 0 only asks.
    target.unsigned_abs() > 1 && unsafe { libc::kill(target, 0) } == 0
}

/// The name of the program a pid runs, asked without `ps`.
fn command_of(pid: u32) -> String {
    #[cfg(target_os = "linux")]
    let name = std::fs::read_to_string(format!("/proc/{pid}/comm")).ok();
    #[cfg(target_os = "macos")]
    let name = {
        let mut text = [0u8; 64];
        // SAFETY: the system writes at most the length it is given.
        let long = unsafe { libc::proc_name(pid as libc::c_int, text.as_mut_ptr().cast(), text.len() as u32) };
        usize::try_from(long).ok().filter(|long| *long > 0).map(|long| String::from_utf8_lossy(&text[..long.min(text.len())]).into_owned())
    };
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let name = None::<String>;
    name.map(|name| name.trim().to_owned()).filter(|name| !name.is_empty()).unwrap_or_else(|| "?".to_owned())
}

/// Those of `of` that are still there, each with its command.
fn named(of: impl Iterator<Item = u32>) -> String {
    let mut all: Vec<u32> = of.filter(|pid| i32::try_from(*pid).is_ok_and(exists)).collect();
    all.sort_unstable();
    all.dedup();
    all.iter().map(|pid| format!("{pid} ({})", command_of(*pid))).collect::<Vec<_>>().join(", ")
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

/// Those of `known` that are still the same process now.
fn same(known: &HashMap<u32, String>, now: &Reading) -> HashSet<u32> {
    known.iter().filter(|(pid, started)| now.get(pid).is_some_and(|now| now.started == **started)).map(|(pid, _)| *pid).collect()
}

fn marks(reading: &Reading) -> HashMap<u32, String> {
    reading.iter().map(|(pid, seen)| (*pid, seen.started.clone())).collect()
}

/// What runs under each of `roots`, the root apart: pid to start mark, all in one reading.
/// `None` when no good one came: who asked keeps what it knew.
#[allow(dead_code)]
pub async fn started_under(roots: &[u32]) -> Option<HashMap<u32, HashMap<u32, String>>> {
    under(roots, &Source::of_this_system()).await
}

async fn under(roots: &[u32], source: &Source) -> Option<HashMap<u32, HashMap<u32, String>>> {
    let now = source.fresh().await?;
    let of = |root: u32| {
        let mut tree = marks(&with_descendants(&now, std::iter::once(root)));
        tree.remove(&root);
        tree
    };
    Some(roots.iter().map(|root| (*root, of(*root))).collect())
}

/// Stops what a command that is over left running: those of `known` that are still the same
/// process, and what they started. SIGTERM, then SIGKILL after the grace. Nothing names them
/// but their marks: a reading is asked again for minutes, and if none comes nobody gets a
/// signal, and that is said.
#[allow(dead_code)]
pub async fn stop_left(known: HashMap<u32, String>, grace: Duration) -> Vec<String> {
    left(known, &Source::of_this_system(), grace).await
}

async fn left(mut known: HashMap<u32, String>, source: &Source, grace: Duration) -> Vec<String> {
    let mut said = Vec::new();
    for (sig, word) in [(libc::SIGTERM, "asked to stop"), (libc::SIGKILL, "forced")] {
        let numbers: Vec<i32> = known.keys().filter_map(|pid| i32::try_from(*pid).ok()).collect();
        let Some(now) = source.patient(Instant::now() + PATIENCE, &numbers).await else {
            let still = named(known.keys().copied());
            if !still.is_empty() {
                say(&mut said, format!("nobody answered what runs here, asked again for {} s: {still}, left by a finished command, was not {word}", PATIENCE.as_secs()));
            }
            return said;
        };
        let ours = with_descendants(&now, same(&known, &now).into_iter());
        if ours.is_empty() {
            return said;
        }
        ours.keys().for_each(|pid| signal(*pid, sig));
        known = marks(&ours);
        if sig == libc::SIGTERM {
            tokio::time::sleep(grace).await;
        }
    }
    said
}

/// What a stop was asked for.
#[derive(Clone, Copy)]
struct Target {
    root: u32,
    /// The command leads a group of its own, which is stopped with it.
    group: bool,
}

impl Target {
    /// The command and everything it started; with a group, also who is in it with its
    /// parent gone, and what they started.
    fn tree_in(self, reading: &Reading) -> Reading {
        with_descendants(reading, self.members(reading).chain([self.root]))
    }

    /// What the number of the target stands for now: its group, or the one process.
    fn present(self, reading: &Reading) -> Vec<u32> {
        if self.group {
            self.members(reading).collect()
        } else {
            reading.contains_key(&self.root).then_some(self.root).into_iter().collect()
        }
    }

    /// As a signal takes it.
    fn number(self) -> i32 {
        let root = i32::try_from(self.root).unwrap_or(0);
        if self.group { -root } else { root }
    }

    fn numbers(self) -> Vec<i32> {
        vec![self.number(), i32::try_from(self.root).unwrap_or(0)]
    }

    fn members(self, reading: &Reading) -> impl Iterator<Item = u32> + '_ {
        reading.iter().filter(move |(_, seen)| self.holds(seen)).map(|(pid, _)| *pid)
    }

    fn holds(self, seen: &Seen) -> bool {
        self.group && seen.group == self.root
    }

    /// To those of `tree` the signal of the group does not reach.
    fn signal_apart(self, tree: &Reading, sig: i32) {
        for (pid, _) in tree.iter().filter(|(_, seen)| !self.holds(seen)) {
            signal(*pid, sig);
        }
    }

    fn signal_group(self, sig: i32) {
        if self.group {
            send(i32::try_from(self.root).map_or(0, |root| -root), sig);
        }
    }

    fn name(self) -> String {
        format!("{} {}", if self.group { "the group" } else { "the process" }, self.root)
    }
}

fn pids(of: impl Iterator<Item = u32>) -> String {
    let mut all: Vec<u32> = of.collect();
    all.sort_unstable();
    all.iter().map(u32::to_string).collect::<Vec<_>>().join(", ")
}

fn say(said: &mut Vec<String>, line: String) {
    eprintln!("[forced-stop] {line}");
    said.push(line);
}

/// How long a command of an agent has to leave by itself before it is forced.
const GRACE: Duration = Duration::from_secs(5);

/// The command `root`, which leads its group, and all it started.
pub async fn stop_tree(root: u32) {
    ask(root, true, GRACE).await.force().await;
}

/// The number a stop was asked for, looked at without a break since then. The system gives no
/// process a number that a process or a group still has: one that was never free is still of
/// whoever had it when the stop was asked. It takes no reading, so it holds when `ps` does not answer.
struct Hold {
    target: Target,
    /// The last look that found it in use; `None` once one did not, or came too late to tell.
    seen: Option<Instant>,
}

impl Hold {
    fn of(target: Target) -> Hold {
        Hold { target, seen: exists(target.number()).then(Instant::now) }
    }

    fn look(&mut self) {
        let unbroken = self.seen.is_some_and(|at| at.elapsed() <= BLINK) && exists(self.target.number());
        self.seen = unbroken.then(Instant::now);
    }

    /// Waits for `what`, and looks meanwhile.
    async fn during<T>(&mut self, what: impl std::future::Future<Output = T>) -> T {
        tokio::pin!(what);
        loop {
            self.look();
            tokio::select! {
                out = &mut what => {
                    self.look();
                    return out;
                }
                () = tokio::time::sleep(LOOK) => {}
            }
        }
    }
}

/// A stop whose first signal is out.
pub struct Stop {
    target: Target,
    source: Source,
    /// Who was the command's in the reading the first signal went by; `None`: no good one came.
    known: Option<Reading>,
    hold: Hold,
    grace: Duration,
    forced_at: Instant,
    /// What the command was, for the log: later nobody may be able to say.
    command: String,
    said: Vec<String>,
}

/// SIGTERM to the command and all it started. With `group` it leads a group of its own.
pub async fn ask(root: u32, group: bool, grace: Duration) -> Stop {
    Stop::ask(Target { root, group }, Source::of_this_system(), grace).await
}

impl Stop {
    async fn ask(target: Target, source: Source, grace: Duration) -> Stop {
        let (mut hold, command) = (Hold::of(target), command_of(target.root));
        let known = hold.during(source.fresh()).await.map(|reading| target.tree_in(&reading));
        let mut said = Vec::new();
        if let Some(tree) = &known {
            target.signal_apart(tree, libc::SIGTERM);
        } else {
            // Who asks has named it: that needs no reading.
            signal(target.root, libc::SIGTERM);
            say(&mut said, format!("nobody answers in time what runs here: only {} was asked to stop, what it started elsewhere was not", target.name()));
        }
        target.signal_group(libc::SIGTERM);
        Stop { target, source, known, hold, grace, forced_at: Instant::now() + grace, command, said }
    }

    /// After the grace, SIGKILL to what is still a process of the command, to what those
    /// started meanwhile, and to the group while one of them is in it or its number was never
    /// free. In doubt a process is left alive, and said. What was said is also the answer.
    pub async fn force(mut self) -> Vec<String> {
        let until = self.forced_at + PATIENCE;
        if self.known.is_none() {
            // Asked again while the command leaves: who is found now is asked now.
            let Some(now) = self.hold.during(self.source.patient(until, &self.target.numbers())).await else { return self.gave_up() };
            if self.hold.seen.is_none() {
                force(self.target, &Reading::new(), &now, false, &mut self.said);
                return self.said;
            }
            let tree = self.target.tree_in(&now);
            tree.iter().filter(|(pid, seen)| **pid != self.target.root && !self.target.holds(seen)).for_each(|(pid, _)| signal(*pid, libc::SIGTERM));
            self.forced_at = self.forced_at.max(Instant::now() + self.grace);
            self.known = Some(tree);
        }
        self.hold.during(tokio::time::sleep_until(self.forced_at)).await;
        let Some(now) = self.hold.during(self.source.patient(until.max(self.forced_at), &self.numbers())).await else { return self.gave_up() };
        force(self.target, &self.known.unwrap_or_default(), &now, self.hold.seen.is_some(), &mut self.said);
        self.said
    }

    fn numbers(&self) -> Vec<i32> {
        let known = self.known.iter().flat_map(|tree| tree.keys()).filter_map(|pid| i32::try_from(*pid).ok());
        self.target.numbers().into_iter().chain(known).collect()
    }

    /// Nobody ever answered, or there is nobody left to ask about.
    fn gave_up(mut self) -> Vec<String> {
        let left = named(self.numbers().into_iter().filter_map(|number| u32::try_from(number).ok()));
        if !left.is_empty() {
            say(&mut self.said, format!("nobody answered what runs here, asked again for {} s: {left} of {} ({}) was not forced", PATIENCE.as_secs(), self.target.name(), self.command));
        }
        self.said
    }
}

/// `held`: the number of the target was never free since the stop was asked.
fn force(target: Target, known: &Reading, now: &Reading, held: bool, said: &mut Vec<String>) {
    let same = same(&marks(known), now);
    let present = target.present(now);
    let ours = with_descendants(now, same.iter().chain(present.iter().filter(|_| held)).copied());
    target.signal_apart(&ours, libc::SIGKILL);
    if ours.values().any(|seen| target.holds(seen)) {
        target.signal_group(libc::SIGKILL);
    } else if target.group || known.is_empty() {
        let left = pids(present.into_iter().filter(|pid| !ours.contains_key(pid)));
        if !left.is_empty() {
            say(said, format!("{} is left alone: nobody can say that {left} are still the command's", target.name()));
        }
    }
    let another = pids(known.keys().copied().filter(|pid| now.contains_key(pid) && !ours.contains_key(pid)));
    if !another.is_empty() {
        say(said, format!("{another} of {} are other processes by now: left alone", target.name()));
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

    /// The stop of a command that leads its group, with the answers of `source`.
    async fn stop(root: u32, source: Source) -> Vec<String> {
        Stop::ask(Target { root, group: true }, source, GRACE).await.force().await
    }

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
            let text = format!("#!/bin/bash\n{TRUE_PS_BODY}\necho $$ >> {at}/asked\nif [ $(wc -l < {at}/asked) -eq 1 ]; then\n{first}\nelse\n{others}\nfi\n");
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

    const TRUE_PS: &str = "true_ps";
    /// What runs, as `ps` tells it. On Linux the start comes from the kernel: the date of `ps`
    /// follows the clock there, and where the clock is corrected a test would fall by chance.
    #[cfg(target_os = "linux")]
    const TRUE_PS_BODY: &str = r#"true_ps() { ps -axo pid=,ppid=,pgid=,stat= | awk '{ f = "/proc/" $1 "/stat"; if ((getline line < f) > 0) { sub(/.*\) /, "", line); split(line, at, " "); print $1, $2, $3, $4, at[20] } close(f) }'; }"#;
    #[cfg(not(target_os = "linux"))]
    const TRUE_PS_BODY: &str = "true_ps() { ps -axo pid=,ppid=,pgid=,stat=,lstart=; }";
    const STUCK_PS: &str = "exec sleep 290";

    /// The answer comes late, and the pid it gives to a child of ours is a stranger's by
    /// now: no signal reaches it, not even the first.
    ///
    /// @covers PROC-CLOCK-01
    #[tokio::test]
    async fn a_pid_that_changed_hands_while_ps_answered_gets_no_signal() {
        let (mut stranger, other) = command("sleep 60; :");
        let (mut child, root) = command("sleep 60; :");
        let late = format!("real=$(true_ps); sleep 1.5; echo \"$real\" | awk '$1 == {other} {{ print {other}, {root}, {other}, \"S Sat Jan 1 00:00:00 2000\"; next }} {{ print }}'");
        let bench = Bench::new("stranger", &late, TRUE_PS);
        stop(root, bench.source()).await;
        assert!(until(|| !alive(root)).await, "the command is still there");
        let spared = alive(other) && stranger.try_wait().expect("status").is_none();
        send(-(other as i32), libc::SIGKILL);
        stranger.wait().expect("reaped");
        child.wait().expect("reaped");
        assert!(spared, "a process that was never ours got a signal");
    }

    /// A child born, and gone to a group of its own, while `ps` was answering.
    ///
    /// @covers PROC-CLOCK-01
    #[tokio::test]
    async fn a_child_born_while_ps_answered_is_stopped_too() {
        let bench = Bench::new("newborn", "real=$(true_ps); sleep 2.5; echo \"$real\"", TRUE_PS);
        let (mut child, root) = command(&format!("set -m; sleep 1; sleep 60 & echo $! > {}; wait", bench.file("born")));
        stop(root, bench.source()).await;
        let born = bench.pid("born").await;
        let gone = until(|| !alive(born)).await;
        signal(born, libc::SIGKILL);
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
        let stopping = stop(root, bench.source());
        tokio::pin!(stopping);
        let over = tokio::time::timeout(READING_DEADLINE + Duration::from_secs(2), &mut stopping).await;
        assert!(over.is_err() && !alive(root), "the group was not stopped within the deadline of one reading");
        let said = stopping.await;
        let left = alive(apart);
        signal(apart, libc::SIGKILL);
        child.wait().expect("reaped");
        assert!(left, "a process nobody recognised was killed");
        assert!(said.len() == 2 && said[0].contains("what it started elsewhere was not") && said[1].contains("was not forced"), "{said:?}");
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
        let said = stop(root, bench.source()).await;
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
        for name in ["own", "ps"] {
            let bench = Bench::new(&format!("stubborn-{name}"), TRUE_PS, TRUE_PS);
            let source = if name == "own" { Source::of_this_system() } else { bench.source() };
            let (late, ready) = (bench.file("late"), bench.file("ready"));
            let (mut child, root) = command(&format!("trap 'set -m; sleep 60 & echo $! > {late}; set +m' TERM; echo 1 > {ready}; while :; do sleep 0.2; done"));
            bench.pid("ready").await;
            let said = stop(root, source).await;
            let late = bench.pid("late").await;
            assert!(until(|| !alive(root) && !alive(late)).await, "{name}: {said:?}");
            child.wait().expect("reaped");
            assert!(said.is_empty(), "{name}: {said:?}");
        }
    }

    /// What runs under a shell, asked while `ps` is late: the stranger that took the pid of
    /// a child is not one of its own, and no answer at all is not «nothing runs there».
    ///
    /// @covers BGSHELL-04
    #[tokio::test]
    async fn a_pid_that_changed_hands_is_not_under_the_shell() {
        let (mut stranger, other) = command("sleep 60; :");
        let (mut child, root) = command("sleep 60; :");
        let late = format!("real=$(true_ps); sleep 1.5; echo \"$real\" | awk '$1 == {other} {{ $2 = {root} }} {{ print }}'");
        let bench = Bench::new("under", &late, TRUE_PS);
        let found = under(&[root], &bench.source()).await.expect("a good answer");
        let nobody = Bench::new("under-silent", STUCK_PS, STUCK_PS);
        let unknown = under(&[root], &nobody.source()).await;
        for pid in [other, root] {
            send(-(pid as i32), libc::SIGKILL);
        }
        stranger.wait().expect("reaped");
        child.wait().expect("reaped");
        assert!(found[&root].len() == 1 && !found[&root].contains_key(&other), "{found:?}");
        assert!(unknown.is_none());
    }

    /// What a finished shell left: who is still the same goes with what it started, who took
    /// a pid of its own stays. With no answer nobody gets a signal, and it is said.
    ///
    /// @covers BGSHELL-04
    #[tokio::test]
    async fn only_what_the_shell_left_is_stopped() {
        let source = Source::of_this_system();
        let ((mut stranger, other), (mut orphan, ours)) = (command("sleep 60; :"), command("trap '' TERM; while :; do sleep 0.2; done"));
        tokio::time::sleep(Duration::from_millis(300)).await;
        let now = source.fresh().await.expect("a reading");
        let known = HashMap::from([(ours, now[&ours].started.clone()), (other, "an earlier process".to_owned())]);

        let nobody = Bench::new("left-silent", STUCK_PS, STUCK_PS);
        let said = left(known.clone(), &nobody.source(), Duration::from_millis(300)).await;
        let untouched = alive(ours) && alive(other);
        let quiet = left(known, &source, Duration::from_millis(300)).await;
        let (gone, spared) = (until(|| !alive(ours)).await, alive(other));
        for pid in [other, ours] {
            send(-(pid as i32), libc::SIGKILL);
        }
        stranger.wait().expect("reaped");
        orphan.wait().expect("reaped");
        assert!(untouched && said.len() == 1 && said[0].contains(&format!("{ours} (bash)")) && said[0].contains("was not asked to stop"), "{said:?}");
        assert!(gone, "what the shell left is still there");
        assert!(spared, "a process that was never ours got a signal");
        assert!(quiet.is_empty(), "{quiet:?}");
    }

    /// The pid, and the group, of a command that ended are another's by now.
    ///
    /// @covers PROC-CLOCK-01
    #[tokio::test]
    async fn a_process_that_took_the_pid_of_ours_is_left_alive_and_said() {
        let source = Source::of_this_system();
        let (mut stranger, pid) = command("sleep 60 & wait");
        let group = || async { Target { root: pid, group: true }.tree_in(&source.fresh().await.expect("a reading")) };
        let mut now = group().await;
        while now.len() < 2 {
            tokio::time::sleep(Duration::from_millis(50)).await;
            now = group().await;
        }
        let before: Reading = now.iter().map(|(pid, seen)| (*pid, Seen { started: "an earlier process".into(), ..seen.clone() })).collect();
        for known in [before, Reading::new()] {
            let (mut said, expected) = (Vec::new(), if known.is_empty() { 1 } else { 2 });
            force(Target { root: pid, group: true }, &known, &source.fresh().await.expect("a reading"), false, &mut said);
            assert_eq!(said.len(), expected, "{said:?}");
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(now.keys().all(|pid| alive(*pid)), "a process that is not ours was killed");

        // Control: what is known for what it is does go.
        force(Target { root: pid, group: true }, &now, &source.fresh().await.expect("a reading"), false, &mut Vec::new());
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
        let of = |root| Target { root, group: true };
        let (mut child, root) = command("(trap '' TERM; sleep 1; sleep 60 & while :; do sleep 0.2; done) & sleep 0.5");
        tokio::time::sleep(Duration::from_millis(250)).await;
        let mut known = of(root).tree_in(&source.fresh().await.expect("a reading"));
        known.remove(&root);
        child.wait().expect("the command is over");
        tokio::time::sleep(Duration::from_millis(1_400)).await;
        let left = of(root).tree_in(&source.fresh().await.expect("a reading"));
        assert!(left.len() > 1 && !left.contains_key(&root), "{left:?}");
        force(of(root), &known, &source.fresh().await.expect("a reading"), false, &mut Vec::new());
        assert!(until(|| left.keys().all(|pid| !alive(*pid))).await, "{left:?}");
    }

    /// A process that leads no group, named by who asks: it and its children go. When nobody
    /// answers it goes alone, if it obeys the first signal. Its neighbours stay.
    ///
    /// @covers PROC-CLOCK-01
    #[tokio::test]
    async fn a_process_with_no_group_of_its_own_is_stopped_by_its_name() {
        for (name, others) in [("true", TRUE_PS), ("stuck", STUCK_PS)] {
            let bench = Bench::new(&format!("alone-{name}"), others, others);
            // The command and its neighbour share the group of the shell that started them.
            let script = format!(
                "bash -c 'sleep 60 & echo $! > {}; exec sleep 60' & echo $! > {}; sleep 60 & echo $! > {}; wait",
                bench.file("child"),
                bench.file("named"),
                bench.file("neighbour")
            );
            let (mut shell, leader) = command(&script);
            let (named, child, neighbour) = (bench.pid("named").await, bench.pid("child").await, bench.pid("neighbour").await);
            let said = Stop::ask(Target { root: named, group: false }, bench.source(), Duration::from_millis(500)).await.force().await;
            let (gone, kept) = (until(|| !alive(named)).await, alive(neighbour) && alive(leader));
            let child_left = alive(child);
            send(-(leader as i32), libc::SIGKILL);
            shell.wait().expect("reaped");
            assert!(gone && kept, "{name}: {said:?}");
            assert_eq!((child_left, said.is_empty()), (name == "stuck", name == "true"), "{name}: {said:?}");
        }
    }

    /// Nobody answered when a process with no group was named, and it ignores the first signal.
    /// Its number was never free since: it is still the one that was named, and is forced.
    /// Once nobody can say so it is left alone, and that is said.
    ///
    /// @covers PROC-CLOCK-01
    #[tokio::test]
    async fn a_name_is_proof_only_while_its_number_was_never_free() {
        let bench = Bench::new("name", STUCK_PS, TRUE_PS);
        let (mut shell, leader) = command(&format!("bash -c \"trap : TERM; for i in {{1..300}}; do sleep 0.2; done\" & echo $! > {}; wait", bench.file("named")));
        let named = bench.pid("named").await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        let (target, mut doubt) = (Target { root: named, group: false }, Vec::new());
        force(target, &Reading::new(), &Source::of_this_system().fresh().await.expect("a reading"), false, &mut doubt);
        tokio::time::sleep(Duration::from_millis(300)).await;
        let left = alive(named);
        let said = Stop::ask(target, bench.source(), Duration::from_millis(500)).await.force().await;
        let gone = until(|| !alive(named)).await;
        send(-(leader as i32), libc::SIGKILL);
        shell.wait().expect("reaped");
        assert!(left && doubt.len() == 1 && doubt[0].contains("nobody can say"), "{doubt:?}");
        assert!(gone, "{said:?}");
    }

    const FOURTH_TIME: &str = "[ $(wc -l < \"$(dirname \"$0\")/asked\") -ge 4 ] || exit 1\ntrue_ps";

    /// Three questions with no answer and a fourth with one: a command that ignores the first
    /// signal is stopped all the same, with what it has in a group of its own.
    ///
    /// @covers PROC-CLOCK-01
    #[tokio::test]
    async fn a_reading_that_fails_three_times_is_asked_a_fourth() {
        let bench = Bench::new("fourth", "exit 1", FOURTH_TIME);
        let (mut child, root) = command(&format!("trap '' TERM; set -m; sleep 60 & echo $! > {}; while :; do sleep 0.2; done", bench.file("apart")));
        let apart = bench.pid("apart").await;
        let said = Stop::ask(Target { root, group: true }, bench.source(), Duration::from_millis(200)).await.force().await;
        let gone = until(|| !alive(root) && !alive(apart)).await;
        send(-(root as i32), libc::SIGKILL);
        signal(apart, libc::SIGKILL);
        child.wait().expect("reaped");
        assert!(gone, "{said:?}");

        // The same for what a finished shell left.
        let bench = Bench::new("fourth-left", "exit 1", FOURTH_TIME);
        let (mut orphan, ours) = command("trap '' TERM; while :; do sleep 0.2; done");
        let known = HashMap::from([(ours, started_by_ps(ours, &bench).await)]);
        let said = left(known, &bench.source(), Duration::from_millis(200)).await;
        let gone = until(|| !alive(ours)).await;
        send(-(ours as i32), libc::SIGKILL);
        orphan.wait().expect("reaped");
        assert!(gone && said.is_empty(), "{said:?}");
    }

    /// The mark as the `ps` of the bench tells it, without spending one of its answers.
    async fn started_by_ps(pid: u32, bench: &Bench) -> String {
        let other = Bench::new("mark", TRUE_PS, TRUE_PS);
        let mark = other.source().fresh().await.expect("a reading")[&pid].started.clone();
        assert!(!bench.0.join("asked").exists());
        mark
    }

    /// Nobody ever answers: what is left is in the log, with its pid and its command.
    ///
    /// @covers PROC-CLOCK-01
    #[tokio::test]
    async fn when_nobody_ever_answers_the_log_names_what_is_left() {
        let bench = Bench::new("never", "exit 1", "exit 1");
        let (mut child, root) = command("trap '' TERM; while :; do sleep 0.2; done");
        tokio::time::sleep(Duration::from_millis(300)).await;
        let said = Stop::ask(Target { root, group: true }, bench.source(), Duration::from_millis(200)).await.force().await;
        let left = alive(root);
        send(-(root as i32), libc::SIGKILL);
        child.wait().expect("reaped");
        assert!(left, "forced with no proof");
        assert!(said.last().is_some_and(|line| line.contains(&format!("{root} (bash)")) && line.contains("was not forced")), "{said:?}");
        let asked = std::fs::read_to_string(bench.0.join("asked")).expect("asked").lines().count();
        assert!(asked >= 4, "asked {asked} times");
    }

    /// A command that leaves at the first signal, and starts a child in its own group as it
    /// goes: nobody the first reading knew is left, and the number of the group was never free.
    ///
    /// @covers PROC-CLOCK-01
    #[tokio::test]
    async fn a_child_started_on_the_way_out_goes_with_its_group() {
        for name in ["own", "ps"] {
            let bench = Bench::new(&format!("way-out-{name}"), TRUE_PS, TRUE_PS);
            let source = if name == "own" { Source::of_this_system() } else { bench.source() };
            let (late, ready) = (bench.file("late"), bench.file("ready"));
            let (mut child, root) = command(&format!("trap 'sleep 60 & echo $! > {late}; exit' TERM; echo 1 > {ready}; while :; do sleep 0.2; done"));
            bench.pid("ready").await;
            let asked = Stop::ask(Target { root, group: true }, source, Duration::from_millis(1_500)).await;
            child.wait().expect("reaped");
            let late = bench.pid("late").await;
            let before = alive(late);
            let said = asked.force().await;
            let gone = until(|| !alive(late)).await;
            signal(late, libc::SIGKILL);
            assert!(before && gone && said.is_empty(), "{name}: {said:?}");
        }
    }
}
