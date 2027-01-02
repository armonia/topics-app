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
#[path = "forced_stop_tests.rs"]
mod tests;
