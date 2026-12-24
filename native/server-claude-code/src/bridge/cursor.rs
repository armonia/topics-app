//! Where a broker session stands in its store, and the two rules that keep
//! that place honest (`server/providers/claude/broker-cursor.ts`): a byte is
//! folded once, and a child that exits while we are detached has its tail
//! fetched before its turn closes.

use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use tokio::sync::watch;

/// Resolves when the sender finishes, or goes away.
pub type Settled = watch::Receiver<bool>;

pub async fn settled(mut signal: Settled) {
    let _ = signal.wait_for(|done| *done).await;
}

/// The fields of a `PersistentProcess` these rules read and move.
#[derive(Debug, Default)]
pub struct BrokerCursor {
    pub session_key: String,
    pub consumed_offset: u64,
    pub alive: bool,
    /// The reattach's muted scan: a repeat costs nothing.
    pub replay_mute: bool,
    /// The one rewind asked for, below the cursor.
    pub rewind_from: Option<u64>,
    /// A rewind given up before it landed: the frames it dropped are owed.
    pub rewind_lost: bool,
    pub aborting: bool,
    pub stopped_exit: bool,
    pub attach_pending: bool,
    /// A scan cut short left the cursor inside the history.
    pub reattach_live: bool,
    /// The tail being fetched, until the turn is closed.
    pub exit_tail: Option<Settled>,
    /// The rewind in flight, settled once its replay is folded.
    pub rewinding: Option<Settled>,
}

/// Anything that holds a cursor.
pub trait HasCursor {
    fn cursor(&mut self) -> &mut BrokerCursor;
}

impl HasCursor for BrokerCursor {
    fn cursor(&mut self) -> &mut BrokerCursor {
        self
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Which part of a `data` frame may be folded, or `None`.
///
/// A re-attach replays from the cursor it was sent with, so frames in flight
/// arrive twice; only the muted scan may fold below the cursor. A rewind is
/// named by its offset: until a frame starts exactly there, every frame is one
/// its replay repeats. A rewind given up owes what it dropped, so a frame past
/// the cursor waits for one that starts at or below it.
pub fn admit_frame<'a>(c: &mut BrokerCursor, chunk: &'a [u8], offset: u64) -> Option<(&'a [u8], u64)> {
    if let Some(from) = c.rewind_from {
        if offset != from {
            return None;
        }
        c.rewind_from = None;
        return Some(folded(c, chunk, offset));
    }
    if c.rewind_lost && offset > c.consumed_offset {
        return None;
    }
    if offset < c.consumed_offset && !c.replay_mute {
        let seen = usize::try_from(c.consumed_offset - offset).ok()?;
        if seen >= chunk.len() {
            return None;
        }
        let at = c.consumed_offset;
        return Some(folded(c, chunk.get(seen..)?, at));
    }
    Some(folded(c, chunk, offset))
}

fn folded<'a>(c: &mut BrokerCursor, chunk: &'a [u8], offset: u64) -> (&'a [u8], u64) {
    c.reattach_live = false;
    c.rewind_lost = false;
    (chunk, offset)
}

/// Asks for the rewind from `from` and names it until its replay is folded. The
/// cursor is marked at the call; the result must be awaited for the attach.
pub fn rewind<T, C, F>(cursor: &Arc<Mutex<T>>, from: u64, attach: C) -> impl Future<Output = F::Output>
where
    T: HasCursor,
    C: FnOnce(u64) -> F,
    F: Future,
{
    let (done, signal) = watch::channel(false);
    {
        let mut held = lock(cursor);
        let c = held.cursor();
        c.rewind_from = Some(from);
        c.rewinding = Some(signal.clone());
    }
    let attached = attach(from);
    let cursor = cursor.clone();
    async move {
        let out = attached.await;
        {
            let mut held = lock(&cursor);
            let c = held.cursor();
            if c.rewinding.as_ref().is_some_and(|r| r.same_channel(&signal)) {
                c.rewinding = None;
            }
        }
        let _ = done.send(true);
        out
    }
}

/// The rewind will not land: what it dropped is owed.
pub fn abandon_rewind(c: &mut BrokerCursor) {
    if c.rewind_from.take().is_some() {
        c.rewind_lost = true;
    }
}

/// What [`close_after_tail`] does once no rewind is in flight.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Tail {
    /// Nothing past the cursor.
    Now,
    /// A tail that is not ours to fetch: why.
    Skip { gap: u64, why: &'static str },
    Fetch { from: u64, gap: u64 },
}

/// The decision of [`close_after_tail`], for a caller that drives its own fetch.
pub fn tail_plan(c: &BrokerCursor, end_offset: Option<u64>) -> Tail {
    let gap = end_offset.map_or(0, |end| end.saturating_sub(c.consumed_offset));
    if gap == 0 {
        return Tail::Now;
    }
    let why = if !c.alive {
        "its process was already given up"
    } else if c.aborting || c.stopped_exit {
        "the turn was stopped, and a stopped child's tail is dropped"
    } else if c.attach_pending {
        "its first attach had not landed, so there is no cursor of ours to fetch from"
    } else if c.reattach_live {
        "its cursor was left inside the history by a scan cut short, and what follows it there is no new turn"
    } else {
        return Tail::Fetch { from: c.consumed_offset, gap };
    };
    Tail::Skip { gap, why }
}

/// The child exited: close its turn, after folding what it wrote past our
/// cursor if we were detached. `close` runs before this returns when nothing is
/// to be fetched; `fetch` answers whether the daemon still had the store.
///
/// `alive` drops before the fetch, so a send queued behind this turn spawns a
/// fresh child, after waiting for `exit_tail`.
pub fn close_after_tail<T, C, F, D>(cursor: &Arc<Mutex<T>>, end_offset: Option<u64>, fetch: C, close: D)
where
    T: HasCursor + Send + 'static,
    C: FnOnce(u64) -> F + Send + 'static,
    F: Future<Output = Result<bool, String>> + Send + 'static,
    D: FnOnce(bool) + Send + 'static,
{
    let mut held = lock(cursor);
    let c = held.cursor();
    // A rewind in flight drops the tail's frames and may still be arriving: it
    // folds first, then the gap is measured from where it left the cursor.
    if let Some(rewinding) = c.rewinding.clone() {
        let (done, signal) = watch::channel(false);
        c.exit_tail = Some(signal);
        drop(held);
        let cursor = cursor.clone();
        tokio::spawn(async move {
            settled(rewinding).await;
            lock(&cursor).cursor().exit_tail = None;
            close_after_tail(&cursor, end_offset, fetch, close);
            let _ = done.send(true);
        });
        return;
    }
    let was_alive = c.alive;
    let key = c.session_key.clone();
    let (gap, from) = match tail_plan(c, end_offset) {
        Tail::Now => {
            drop(held);
            return close(was_alive);
        }
        Tail::Skip { gap, why } => {
            drop(held);
            eprintln!("[claude-code] {key} exited {gap} byte(s) past what we folded, not fetched: {why}");
            return close(was_alive);
        }
        Tail::Fetch { from, gap } => (gap, from),
    };
    c.alive = false;
    let (done, signal) = watch::channel(false);
    c.exit_tail = Some(signal);
    drop(held);
    eprintln!("[claude-code] {key} exited while detached: {gap} byte(s) past offset {from} never reached us, fetching them before closing");
    let fetched = fetch(from);
    let cursor = cursor.clone();
    tokio::spawn(async move {
        match fetched.await {
            Ok(true) => eprintln!("[claude-code] {key}: its tail is lost, the daemon dropped its store (the child was killed)"),
            Ok(false) => {}
            Err(e) => eprintln!("[claude-code] {key}: could not fetch its tail ({e}), closing without it"),
        }
        // A rewind sent while the tail was on its way folds it itself.
        let rewinding = lock(&cursor).cursor().rewinding.clone();
        if let Some(rewinding) = rewinding {
            settled(rewinding).await;
        }
        lock(&cursor).cursor().exit_tail = None;
        close(was_alive);
        let _ = done.send(true);
    });
}
