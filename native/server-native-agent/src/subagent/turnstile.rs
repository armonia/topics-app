//! JavaScript runs one thing at a time: between two `await`s nothing else of the
//! TypeScript can look at or change a child. This is that rule. Every
//! synchronous stretch holds the turnstile; it lets the same thread in again,
//! because a port may call back (a delivered result that opens a turn). The
//! guard is not `Send`, so the compiler refuses to hold it across an `await`.

use std::marker::PhantomData;
use std::sync::{Condvar, Mutex, MutexGuard};
use std::thread::{self, ThreadId};

#[derive(Default)]
pub struct Turnstile {
    holder: Mutex<(Option<ThreadId>, usize)>,
    left: Condvar,
}

pub struct Turn<'a> {
    gate: &'a Turnstile,
    not_send: PhantomData<*const ()>,
}

impl Turnstile {
    fn holder(&self) -> MutexGuard<'_, (Option<ThreadId>, usize)> {
        self.holder.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn enter(&self) -> Turn<'_> {
        let me = thread::current().id();
        let mut holder = self.holder();
        while holder.0.is_some_and(|other| other != me) {
            holder = self.left.wait(holder).unwrap_or_else(|p| p.into_inner());
        }
        holder.0 = Some(me);
        holder.1 += 1;
        Turn { gate: self, not_send: PhantomData }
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
