//! `lib/warm-lister.ts`: one child kept alive between readings, asked for a listing
//! by a line on its stdin and answering until an end marker.
//!
//! On Windows a fresh `powershell.exe` costs 0.4-1.4 s of CPU, mostly its own start;
//! the same listing in a shell already running costs about 16 ms. The child starts
//! on the first request, stops after `idle` without one, and by itself when the
//! server dies: its stdin closes. One that does not answer in time is killed; its first
//! answer has longer, since it carries the start of the shell. The reading it did not
//! answer is made by a child of its own, as before there was a warm one.

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

struct Running {
    child: Child,
    /// One whole answer at a time, cut at the marker by the reading thread.
    answers: Receiver<String>,
    answered: bool,
}

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Default)]
struct State {
    running: Option<Running>,
    used: Option<Instant>,
    /// A thread is waiting for the child to stay unused.
    watched: bool,
    /// A child kept alive never gave its first answer here: one per reading until the server restarts.
    given_up: bool,
    /// Nobody answered, a child of its own included: until then no reading starts another.
    silent_until: Option<Instant>,
}

#[derive(Clone)]
pub struct WarmLister {
    argv: Vec<String>,
    marker: String,
    idle: Duration,
    first: Duration,
    timeout: Duration,
    /// The limit of a child started for one reading.
    pub(crate) alone: Duration,
    /// How long a machine where nobody answers is left in peace.
    rest: Duration,
    state: Arc<Mutex<State>>,
}

fn lock(state: &Mutex<State>) -> MutexGuard<'_, State> {
    state.lock().unwrap_or_else(|p| p.into_inner())
}

impl WarmLister {
    pub fn new(argv: Vec<String>, marker: &str) -> Self {
        Self::with_times(argv, marker, Duration::from_secs(120), Duration::from_secs(30), Duration::from_secs(10))
    }

    /// `first` is the limit of a new child's first answer, `timeout` of the others.
    pub fn with_times(argv: Vec<String>, marker: &str, idle: Duration, first: Duration, timeout: Duration) -> Self {
        Self { argv, marker: marker.to_owned(), idle, first, timeout, alone: Duration::from_secs(60), rest: Duration::from_secs(300), state: Arc::default() }
    }

    /// The child alive right now.
    #[cfg(test)]
    pub fn pid(&self) -> Option<u32> {
        lock(&self.state).running.as_ref().map(|running| running.child.id())
    }

    fn start(&self) -> std::io::Result<Running> {
        let (program, args) = self.argv.split_first().ok_or_else(|| std::io::Error::other("no command"))?;
        let mut command = Command::new(program);
        command.args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // CREATE_NO_WINDOW: a console of its own would stay on the screen as long as the child.
            command.creation_flags(0x0800_0000);
        }
        let mut child = command.spawn()?;
        let stdout = child.stdout.take().ok_or_else(|| std::io::Error::other("no stdout"))?;
        let (send, answers) = mpsc::channel();
        let marker = self.marker.clone();
        std::thread::Builder::new().name("warm-lister".into()).spawn(move || {
            let mut answer = String::new();
            let mut lines = BufReader::new(stdout);
            let mut line = Vec::new();
            while lines.read_until(b'\n', &mut line).is_ok_and(|n| n > 0) {
                let text = String::from_utf8_lossy(&line);
                if text.trim_end_matches(['\r', '\n']) == marker {
                    if send.send(std::mem::take(&mut answer)).is_err() {
                        return;
                    }
                } else {
                    answer.push_str(&text.replace("\r\n", "\n"));
                }
                line.clear();
            }
        })?;
        Ok(Running { child, answers, answered: false })
    }

    /// One listing by a child of its own. Its stdin closes after the request, so it also
    /// answers where the output of a program only comes out when it ends.
    fn read_alone(&self) -> Option<String> {
        let mut running = self.start().ok()?;
        let mut stdin = running.child.stdin.take()?;
        stdin.write_all(b"\n").ok()?;
        drop(stdin);
        running.answers.recv_timeout(self.alone).ok()
    }

    /// One listing: what the child printed between the request and the marker. `None`
    /// when a child of its own did not answer either.
    pub fn read(&self) -> Option<String> {
        // The lock is held across the request: one child at a time, one answer at a time.
        let mut state = lock(&self.state);
        // A screen asks again every few seconds whether it was answered or not: behind a wait
        // of a minute those requests would pile up, a thread each.
        if state.silent_until.is_some_and(|until| Instant::now() < until) {
            return None;
        }
        let warm = if state.given_up { None } else { self.read_warm(&mut state) };
        let answer = warm.or_else(|| self.read_alone());
        state.silent_until = answer.is_none().then(|| Instant::now() + self.rest);
        answer
    }

    fn read_warm(&self, state: &mut State) -> Option<String> {
        if state.running.is_none() {
            state.running = self.start().ok();
        }
        let running = state.running.as_mut()?;
        let asked = running.child.stdin.as_mut().is_some_and(|stdin| stdin.write_all(b"\n").and_then(|()| stdin.flush()).is_ok());
        let limit = if running.answered { self.timeout } else { self.first };
        let answer = asked.then(|| running.answers.recv_timeout(limit).ok()).flatten();
        if answer.is_some() {
            running.answered = true;
        } else {
            state.given_up = !running.answered;
            state.running = None;
            eprintln!("[warm-lister] {} gave no answer within {} s: this reading starts one of its own", self.argv[0], limit.as_secs());
        }
        state.used = Some(Instant::now());
        if state.running.is_some() && !state.watched {
            state.watched = true;
            let (shared, idle) = (self.state.clone(), self.idle);
            std::thread::spawn(move || loop {
                // Read and stopped under one lock: a request that comes in between keeps its child.
                let left = {
                    let mut state = lock(&shared);
                    let left = state.used.map_or(Duration::ZERO, |used| idle.saturating_sub(used.elapsed()));
                    if left.is_zero() {
                        state.running = None;
                        state.watched = false;
                        return;
                    }
                    left
                };
                std::thread::sleep(left);
            });
        }
        answer
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn sh(script: &str, idle: u64, timeout: u64) -> WarmLister {
        let argv = ["/bin/sh", "-c", script].map(String::from).to_vec();
        let timeout = Duration::from_millis(timeout);
        WarmLister::with_times(argv, "__END__", Duration::from_millis(idle), timeout, timeout)
    }

    /// On a loaded Windows the start of the shell alone took more than the limit of an answer.
    ///
    /// @covers HUBBR-21
    #[test]
    fn the_first_answer_is_waited_for_longer_than_the_next() {
        let argv = ["/bin/sh", "-c", "sleep 0.4; read x; echo ok; echo __END__; read x; sleep 5"].map(String::from).to_vec();
        let (idle, first, timeout) = (Duration::from_secs(60), Duration::from_secs(5), Duration::from_millis(100));
        let lister = WarmLister::with_times(argv, "__END__", idle, first, timeout);
        assert_eq!(lister.read().as_deref(), Some("ok\n"));
        assert!(lister.pid().is_some(), "the one kept alive answered");
        assert_eq!(lister.read().as_deref(), Some("ok\n"));
        assert_eq!(lister.pid(), None, "it hung: that reading had a child of its own");
        assert_eq!(lister.read().as_deref(), Some("ok\n"));
        assert!(lister.pid().is_some(), "and the next one is warm again");
    }

    /// A child that says nothing while its stdin is open: the reading is made all the same, and
    /// the next ones do not wait for the silent one again.
    ///
    /// @covers HUBBR-21
    #[test]
    fn a_reading_nobody_answered_is_made_by_a_child_of_its_own() {
        let lister = sh("cat >/dev/null; echo listed; echo __END__", 60_000, 2_000);
        assert_eq!(lister.read().as_deref(), Some("listed\n"));
        assert_eq!(lister.pid(), None);
        let again = Instant::now();
        assert_eq!(lister.read().as_deref(), Some("listed\n"));
        assert!(again.elapsed() < Duration::from_millis(1_900), "{:?}", again.elapsed());
    }

    /// `warm-lister.test.ts`: one child answers many requests, stops when unused and comes back.
    #[test]
    fn one_child_answers_every_request_and_stops_when_unused() {
        let lister = sh("n=0; while read x; do n=$((n+1)); echo $$ $n; echo __END__; done", 300, 5_000);
        let (first, second) = (lister.read().unwrap(), lister.read().unwrap());
        let pid = |answer: &str| answer.split(' ').next().unwrap().to_owned();
        assert!(first.ends_with(" 1\n") && second.ends_with(" 2\n") && pid(&first) == pid(&second), "{first:?} {second:?}");
        assert!((0..100).any(|_| lister.pid().is_none() || (std::thread::sleep(Duration::from_millis(50)), false).1));
        let again = lister.read().unwrap();
        assert!(again.ends_with(" 1\n") && pid(&again) != pid(&first), "{again:?}");
    }

    #[test]
    fn a_child_that_does_not_answer_or_dies_is_no_listing() {
        let silent = sh("while read x; do sleep 1; done", 60_000, 100);
        assert_eq!(silent.read(), None);
        assert_eq!(silent.pid(), None);
        let asked_again = Instant::now();
        assert_eq!(silent.read(), None);
        assert!(asked_again.elapsed() < Duration::from_millis(500), "nobody is waited for again so soon: {:?}", asked_again.elapsed());
        let dies = sh("read x; echo half; exit 0", 60_000, 5_000);
        assert_eq!(dies.read(), None);
    }
}
