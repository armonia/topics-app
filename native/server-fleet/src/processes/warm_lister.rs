//! A WARM LISTER (`server/lib/warm-lister.ts`): one child process kept alive
//! between readings, asked for a listing by a line on its stdin and answering
//! until an end marker.
//!
//! WHY. On the Windows PC a fresh `powershell.exe` per reading costs 0.4-1.4 s
//! of CPU, because most of it is PowerShell starting up. The same `Get-Process`
//! in a shell already running costs about 16 ms. The load screen reads every
//! 20 s, so a cold shell was a steady 2-7% of a core on the machine whose sleep
//! keeper must not see the screen as work.
//!
//! LIFETIME. The child starts on the first request and stops after `idle`
//! without one. It also stops by itself when this server dies: its stdin closes,
//! its read returns end of file, its loop ends. A request that does not answer
//! within `timeout` kills the child; the next one starts a fresh child.

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

pub struct WarmListerOptions {
    /// The child: a loop that prints a listing and then `end_marker` for every
    /// line it reads.
    pub argv: Vec<String>,
    pub end_marker: String,
    pub idle: Duration,
    pub timeout: Duration,
}

impl WarmListerOptions {
    pub fn new(argv: Vec<String>, end_marker: &str) -> Self {
        Self { argv, end_marker: end_marker.to_string(), idle: Duration::from_secs(120), timeout: Duration::from_secs(10) }
    }
}

struct Warm {
    child: Child,
    stdin: ChildStdin,
    lines: Receiver<String>,
    used: Instant,
}

impl Drop for Warm {
    fn drop(&mut self) {
        // Already gone is as good.
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

type Slot = Arc<Mutex<Option<Warm>>>;

/// One request at a time: the child answers in order and the marker splits the
/// answers. The lock of the slot is that queue.
pub struct WarmLister {
    options: WarmListerOptions,
    slot: Slot,
}

fn locked(slot: &Slot) -> MutexGuard<'_, Option<Warm>> {
    slot.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Kills the child once it has been left alone for `idle`. Ends with the child,
/// or with the lister.
fn reap_when_idle(slot: &Slot, pid: u32, idle: Duration) {
    let slot = Arc::downgrade(slot);
    std::thread::spawn(move || {
        let mut wait = idle;
        loop {
            std::thread::sleep(wait);
            let Some(slot) = slot.upgrade() else { return };
            let mut held = locked(&slot);
            let Some(warm) = held.as_ref().filter(|w| w.child.id() == pid) else { return };
            match idle.checked_sub(warm.used.elapsed()).filter(|left| !left.is_zero()) {
                Some(left) => wait = left,
                None => {
                    held.take();
                    return;
                }
            }
        }
    });
}

impl WarmLister {
    pub fn new(options: WarmListerOptions) -> Self {
        Self { options, slot: Slot::default() }
    }

    fn start(&self) -> Result<Warm, String> {
        let (program, args) = self.options.argv.split_first().ok_or("lister has no command")?;
        let mut child = Command::new(program).args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|e| e.to_string())?;
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else { return Err("lister has no pipes".into()) };
        let (tx, lines) = channel();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = Vec::new();
            while matches!(reader.read_until(b'\n', &mut line), Ok(n) if n > 0) {
                if tx.send(String::from_utf8_lossy(&line).replace("\r\n", "\n")).is_err() {
                    return;
                }
                line.clear();
            }
        });
        reap_when_idle(&self.slot, child.id(), self.options.idle);
        Ok(Warm { child, stdin, lines, used: Instant::now() })
    }

    /// One listing: the child's output between the request and the end marker.
    /// Blocks while the child lists.
    pub fn read(&self) -> Result<String, String> {
        let mut held = locked(&self.slot);
        if held.is_none() {
            *held = Some(self.start()?);
        }
        let answer = held.as_mut().map_or_else(|| Err("lister exited".into()), |warm| ask(warm, &self.options));
        if answer.is_err() {
            held.take();
        }
        answer
    }

    /// Stops the child now.
    pub fn stop(&self) {
        locked(&self.slot).take();
    }

    /// Whether a child is alive right now.
    pub fn running(&self) -> bool {
        locked(&self.slot).is_some()
    }
}

impl Drop for WarmLister {
    fn drop(&mut self) {
        self.stop();
    }
}

fn ask(warm: &mut Warm, options: &WarmListerOptions) -> Result<String, String> {
    // What an earlier listing left behind is not this answer.
    while warm.lines.try_recv().is_ok() {}
    warm.stdin.write_all(b"\n").and_then(|()| warm.stdin.flush()).map_err(|e| e.to_string())?;
    let marker = format!("{}\n", options.end_marker);
    let deadline = Instant::now() + options.timeout;
    let mut text = String::new();
    loop {
        match warm.lines.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(line) => match line.strip_suffix(&marker) {
                Some(last) => {
                    text.push_str(last);
                    warm.used = Instant::now();
                    return Ok(text);
                }
                None => text.push_str(&line),
            },
            Err(RecvTimeoutError::Timeout) => return Err("lister timed out".into()),
            Err(RecvTimeoutError::Disconnected) => return Err("lister exited".into()),
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    //! The cases of `warm-lister.test.ts`, with a shell loop standing in for the
    //! PowerShell one: one listing, with its own pid to prove reuse, per line.
    use super::*;

    fn lister(script: &str, set: impl FnOnce(&mut WarmListerOptions)) -> WarmLister {
        let mut options = WarmListerOptions::new(["sh", "-c", script].map(String::from).to_vec(), "__END__");
        set(&mut options);
        WarmLister::new(options)
    }

    const LOOP: &str = "while read -r _; do echo \"pid $$\"; echo row; echo __END__; done";

    #[test]
    fn each_request_is_answered_up_to_the_marker_by_one_child() {
        let warm = lister(LOOP, |_| {});
        let first = warm.read().expect("first");
        assert!(first.starts_with("pid ") && first.ends_with("\nrow\n"), "{first:?}");
        assert_eq!(warm.read().expect("second"), first);
        assert!(warm.running());
    }

    #[test]
    fn concurrent_requests_each_get_their_own_answer() {
        let warm = lister(LOOP, |_| {});
        std::thread::scope(|scope| {
            let all: Vec<_> = (0..3).map(|_| scope.spawn(|| warm.read())).collect();
            for one in all {
                assert!(one.join().unwrap().expect("answered").ends_with("row\n"));
            }
        });
    }

    #[test]
    fn it_stops_after_the_idle_time_and_the_next_request_starts_a_new_child() {
        let warm = lister(LOOP, |o| o.idle = Duration::from_millis(50));
        let first = warm.read().expect("first");
        std::thread::sleep(Duration::from_millis(200));
        assert!(!warm.running());
        assert_ne!(warm.read().expect("second"), first);
    }

    #[test]
    fn a_child_that_never_answers_is_killed_and_the_next_request_recovers() {
        let warm = lister("while read -r _; do :; done", |o| o.timeout = Duration::from_millis(100));
        assert_eq!(warm.read(), Err("lister timed out".into()));
        assert!(!warm.running());
    }

    #[test]
    fn a_child_that_exits_fails_the_request_in_flight() {
        let warm = lister("read -r _; exit 0", |_| {});
        assert_eq!(warm.read(), Err("lister exited".into()));
    }
}
