//! A server whose async threads are all taken leaves no line: whoever would write
//! it is stopped too. A thread outside the runtime asks it for a sign of life, and
//! when none comes writes which stretches of work are open and since when.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::runtime::Handle;

const EVERY: Duration = Duration::from_secs(5);
/// Rounds in a row, not a clock: a Mac that slept is not a silent runtime.
const SILENT_ROUNDS: u32 = 3;

pub fn start(runtime: Handle) {
    let started = std::thread::Builder::new().name("sign-of-life".into()).spawn(move || watch(&runtime, EVERY, |line| eprintln!("{line}")));
    if let Err(error) = started {
        eprintln!("[runtime] nobody watches the async threads: {error}");
    }
}

fn watch(runtime: &Handle, every: Duration, mut say: impl FnMut(String)) {
    let answered = Arc::new(AtomicU64::new(0));
    let (mut asked, mut missed) = (0_u64, 0_u32);
    loop {
        // One question at a time: a stopped runtime does not pile them up.
        if answered.load(Ordering::Relaxed) == asked {
            if missed >= SILENT_ROUNDS {
                say(format!("[runtime] answers again after about {} s", every.as_secs() * u64::from(missed)));
            }
            missed = 0;
            asked += 1;
            let (answered, asked) = (answered.clone(), asked);
            // Dropped only while the server stops, with this thread.
            runtime.spawn(async move { answered.store(asked, Ordering::Relaxed) });
        } else {
            missed += 1;
            if missed == SILENT_ROUNDS {
                say(silence(runtime));
            }
        }
        std::thread::sleep(every);
    }
}

fn silence(runtime: &Handle) -> String {
    let metrics = runtime.metrics();
    let open: Vec<String> = topics_server_core::open_paths().iter().map(|(at, since)| format!("{}:{} for {} ms", at.file(), at.line(), since.as_millis())).collect();
    format!(
        "[runtime] no sign of life: {} async threads, {} tasks alive, {} waiting; blocking work open: {}",
        metrics.num_workers(),
        metrics.num_alive_tasks(),
        metrics.global_queue_depth(),
        if open.is_empty() { "none noted".to_string() } else { open.join(", ") },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    /// @covers RUSTSRV-10
    #[test]
    fn a_stopped_runtime_says_what_is_open_and_when_it_is_back() {
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        let (told, heard) = mpsc::channel();
        let handle = runtime.handle().clone();
        std::thread::spawn(move || watch(&handle, Duration::from_millis(50), |line| drop(told.send(line))));
        let open = topics_server_core::OpenPath::note(std::panic::Location::caller());
        let stops: Vec<_> = (0..2)
            .map(|_| {
                let (stop, stopped) = mpsc::channel::<()>();
                runtime.spawn(async move { stopped.recv() });
                stop
            })
            .collect();
        let line = heard.recv_timeout(Duration::from_secs(20)).unwrap();
        assert!(line.contains("no sign of life: 2 async threads") && line.contains("sign_of_life.rs:"), "{line}");
        drop((stops, open));
        assert!(heard.recv_timeout(Duration::from_secs(20)).unwrap().contains("answers again"));
    }
}
