//! `lib/warm-lister.ts`: one child kept alive between readings, asked for a listing
//! by a line on its stdin and answering until an end marker.
//!
//! On Windows a fresh `powershell.exe` costs 0.4-1.4 s of CPU, mostly its own start;
//! the same listing in a shell already running costs about 16 ms. The child starts
//! on the first request, stops after `idle` without one, and by itself when the
//! server dies: its stdin closes. One that does not answer in time is killed.

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

struct Running {
    child: Child,
    /// One whole answer at a time, cut at the marker by the reading thread.
    answers: Receiver<String>,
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
}

#[derive(Clone)]
pub struct WarmLister {
    argv: Vec<String>,
    marker: String,
    idle: Duration,
    timeout: Duration,
    state: Arc<Mutex<State>>,
}

fn lock(state: &Mutex<State>) -> MutexGuard<'_, State> {
    state.lock().unwrap_or_else(|p| p.into_inner())
}

impl WarmLister {
    pub fn new(argv: Vec<String>, marker: &str) -> Self {
        Self::with_times(argv, marker, Duration::from_secs(120), Duration::from_secs(10))
    }

    pub fn with_times(argv: Vec<String>, marker: &str, idle: Duration, timeout: Duration) -> Self {
        Self { argv, marker: marker.to_owned(), idle, timeout, state: Arc::default() }
    }

    /// Whether a child is alive right now.
    pub fn running(&self) -> bool {
        lock(&self.state).running.is_some()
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
        Ok(Running { child, answers })
    }

    /// One listing: what the child printed between the request and the marker. `None`
    /// when it did not answer; the next request starts a fresh one.
    pub fn read(&self) -> Option<String> {
        // The lock is held across the request: the child answers one at a time.
        let mut state = lock(&self.state);
        if state.running.is_none() {
            state.running = self.start().ok();
        }
        let running = state.running.as_mut()?;
        let asked = running.child.stdin.as_mut().is_some_and(|stdin| stdin.write_all(b"\n").and_then(|()| stdin.flush()).is_ok());
        let answer = asked.then(|| running.answers.recv_timeout(self.timeout).ok()).flatten();
        if answer.is_none() {
            state.running = None;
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
        WarmLister::with_times(argv, "__END__", Duration::from_millis(idle), Duration::from_millis(timeout))
    }

    /// `warm-lister.test.ts`: one child answers many requests, stops when unused and comes back.
    #[test]
    fn one_child_answers_every_request_and_stops_when_unused() {
        let lister = sh("n=0; while read x; do n=$((n+1)); echo $$ $n; echo __END__; done", 300, 5_000);
        let (first, second) = (lister.read().unwrap(), lister.read().unwrap());
        let pid = |answer: &str| answer.split(' ').next().unwrap().to_owned();
        assert!(first.ends_with(" 1\n") && second.ends_with(" 2\n") && pid(&first) == pid(&second), "{first:?} {second:?}");
        assert!((0..100).any(|_| !lister.running() || (std::thread::sleep(Duration::from_millis(50)), false).1));
        let again = lister.read().unwrap();
        assert!(again.ends_with(" 1\n") && pid(&again) != pid(&first), "{again:?}");
    }

    #[test]
    fn a_child_that_does_not_answer_or_dies_is_replaced() {
        let silent = sh("while read x; do sleep 5; done", 60_000, 100);
        assert_eq!(silent.read(), None);
        assert!(!silent.running());
        let dies = sh("read x; echo half; exit 0", 60_000, 5_000);
        assert_eq!(dies.read(), None);
        assert_eq!(dies.read(), None);
    }
}
