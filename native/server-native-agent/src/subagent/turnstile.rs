//! JavaScript runs one thing at a time: between two `await`s nothing else of the
//! TypeScript can look at or change a child. This is that rule. Every
//! synchronous stretch holds the turnstile; it lets the same thread in again,
//! because a port may call back (a delivered result that opens a turn). The
//! guard is not `Send`, so the compiler refuses to hold it across an `await`.
//!
//! Whoever finds it taken waits off the async threads. The server has two of
//! them: two sub-agents waiting here on both stopped every answer, `healthz`
//! included, for as long as the holder waited.

use std::marker::PhantomData;
use std::panic::Location;
use std::sync::{Condvar, Mutex, MutexGuard};
use std::thread::{self, ThreadId};

use topics_server_core::{off_the_loop, OpenPath};

#[derive(Default)]
pub struct Turnstile {
    holder: Mutex<(Option<ThreadId>, usize)>,
    left: Condvar,
}

pub struct Turn<'a> {
    gate: &'a Turnstile,
    /// Names the holder in the line a silent runtime leaves.
    _open: OpenPath,
    not_send: PhantomData<*const ()>,
}

impl Turnstile {
    fn holder(&self) -> MutexGuard<'_, (Option<ThreadId>, usize)> {
        self.holder.lock().unwrap_or_else(|p| p.into_inner())
    }

    #[track_caller]
    pub fn enter(&self) -> Turn<'_> {
        let at = Location::caller();
        if !self.take(false) {
            off_the_loop(|| self.take(true));
        }
        Turn { gate: self, _open: OpenPath::note(at), not_send: PhantomData }
    }

    /// `false`: another thread holds it, and `wait` was not asked for.
    fn take(&self, wait: bool) -> bool {
        let me = thread::current().id();
        let mut holder = self.holder();
        while holder.0.is_some_and(|other| other != me) {
            if !wait {
                return false;
            }
            holder = self.left.wait(holder).unwrap_or_else(|p| p.into_inner());
        }
        holder.0 = Some(me);
        holder.1 += 1;
        true
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        let mut holder = self.gate.holder();
        holder.1 -= 1;
        if holder.1 == 0 {
            holder.0 = None;
            self.gate.left.notify_one();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{mpsc, Arc};
    use std::time::Duration;

    /// The server's own shape: two async threads. One sub-agent holds the turnstile
    /// and waits for something the runtime has to deliver, two more arrive.
    ///
    /// @covers RUSTSRV-10
    #[test]
    fn sub_agents_waiting_for_their_turn_do_not_stop_the_runtime() {
        const SOON: Duration = Duration::from_secs(20);
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        let gate = Arc::new(Turnstile::default());
        let (release, released) = tokio::sync::oneshot::channel::<()>();
        let (told, heard) = mpsc::channel();
        runtime.spawn({
            let (gate, told) = (gate.clone(), told.clone());
            async move {
                let _turn = gate.enter();
                told.send("held").unwrap();
                let _ = tokio::task::block_in_place(|| tokio::runtime::Handle::current().block_on(released));
            }
        });
        assert_eq!(heard.recv_timeout(SOON), Ok("held"));
        for _ in 0..2 {
            let (gate, told) = (gate.clone(), told.clone());
            runtime.spawn(async move {
                told.send("arrived").unwrap();
                let _turn = gate.enter();
                told.send("passed").unwrap();
            });
        }
        (0..2).for_each(|_| assert_eq!(heard.recv_timeout(SOON), Ok("arrived")));
        // What `healthz` is to the server: a task that asks for nothing.
        let (answer, answered) = mpsc::channel();
        runtime.spawn(async move { answer.send(()) });
        let alive = answered.recv_timeout(Duration::from_secs(3)).is_ok();
        // Freed from outside the runtime, so that a red run ends too.
        let _ = release.send(());
        (0..2).for_each(|_| assert_eq!(heard.recv_timeout(SOON), Ok("passed")));
        assert!(alive, "no task ran while the sub-agents waited for their turn");
    }
}
