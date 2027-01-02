//! How often a turn may rewrite its `blocks` column
//! (`server/lib/block-persist-throttle.ts`).
//!
//! The clock is a parameter and there is no timer inside: whoever owns the turn
//! sleeps until [`BlockPersistThrottle::next_due`] and calls
//! [`BlockPersistThrottle::tick`], and calls [`BlockPersistThrottle::flush`]
//! before closing the database (`onBeforeDatabaseClose` in Bun).

/// Each write is at least twice the previous one.
const GROWTH_FACTOR: f64 = 2.0;
/// The write budget: about 0.5 MB/s.
const BYTES_PER_MS: f64 = 512.0;
const MIN_DELAY_MS: f64 = 1_000.0;
const MAX_DELAY_MS: f64 = 15_000.0;

#[derive(Debug, Clone, PartialEq)]
pub struct WriteError {
    /// `isSqliteBusy`: the deferred write is tried again instead of failing.
    pub busy: bool,
    pub message: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct ThrottleStats {
    pub writes: u64,
    pub deferred: u64,
    pub busy_retries: u64,
}

pub struct BlockPersistThrottle<W: FnMut() -> Result<(), WriteError>> {
    write: W,
    last_size: Option<f64>,
    pending_size: Option<f64>,
    due: Option<i64>,
    pub stats: ThrottleStats,
}

impl<W: FnMut() -> Result<(), WriteError>> BlockPersistThrottle<W> {
    pub fn new(write: W) -> Self {
        Self { write, last_size: None, pending_size: None, due: None, stats: ThrottleStats::default() }
    }

    fn do_write(&mut self, size: f64) -> Result<(), WriteError> {
        self.due = None;
        self.pending_size = None;
        if let Err(error) = (self.write)() {
            // The row was not written: the change is still owed.
            self.pending_size = Some(size);
            return Err(error);
        }
        self.last_size = Some(size);
        self.stats.writes += 1;
        Ok(())
    }

    fn schedule(&mut self, now_ms: i64) {
        if self.due.is_some() {
            return;
        }
        let size = self.last_size.unwrap_or(0.0).max(0.0);
        let delay = (size / BYTES_PER_MS).floor().clamp(MIN_DELAY_MS, MAX_DELAY_MS);
        self.due = Some(now_ms + delay as i64);
    }

    /// Ask for the row to be persisted; `size_bytes` only decides when.
    pub fn persist(&mut self, size_bytes: f64, force: bool, now_ms: i64) -> Result<(), WriteError> {
        if force || self.last_size.is_none_or(|last| size_bytes >= last * GROWTH_FACTOR) {
            return self.do_write(size_bytes);
        }
        self.pending_size = Some(size_bytes);
        self.stats.deferred += 1;
        self.schedule(now_ms);
        Ok(())
    }

    /// When the deferred write is due.
    pub fn next_due(&self) -> Option<i64> {
        self.due
    }

    /// The timer: writes the pending change once it is due.
    pub fn tick(&mut self, now_ms: i64) -> Result<(), WriteError> {
        if self.due.is_none_or(|due| now_ms < due) {
            return Ok(());
        }
        self.due = None;
        let Some(size) = self.pending_size else { return Ok(()) };
        match self.do_write(size) {
            Err(error) if error.busy => {
                self.stats.busy_retries += 1;
                eprintln!("[block-persist] row locked by another writer, write retried later ({} so far)", self.stats.busy_retries);
                self.schedule(now_ms);
                Ok(())
            }
            other => other,
        }
    }

    /// Write now if something is pending.
    pub fn flush(&mut self) -> Result<(), WriteError> {
        match self.pending_size {
            Some(size) => self.do_write(size),
            None => {
                self.due = None;
                Ok(())
            }
        }
    }

    pub fn has_pending(&self) -> bool {
        self.pending_size.is_some()
    }

    /// Drop the pending timer without writing.
    pub fn dispose(&mut self) {
        self.due = None;
        self.pending_size = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn fixture(failures: &RefCell<Vec<WriteError>>) -> BlockPersistThrottle<impl FnMut() -> Result<(), WriteError> + '_> {
        BlockPersistThrottle::new(move || failures.borrow_mut().pop().map_or(Ok(()), Err))
    }

    #[test]
    fn the_first_write_goes_through_and_doubling_or_force_earn_the_next() {
        let failures = RefCell::default();
        let mut t = fixture(&failures);
        t.persist(100.0, false, 0).unwrap();
        t.persist(150.0, false, 0).unwrap();
        assert_eq!((t.stats.writes, t.stats.deferred, t.has_pending()), (1, 1, true));
        t.persist(200.0, false, 0).unwrap();
        assert_eq!((t.stats.writes, t.has_pending(), t.next_due()), (2, false, None));
        t.persist(10.0, true, 0).unwrap();
        t.flush().unwrap();
        assert_eq!(t.stats.writes, 3);
    }

    #[test]
    fn a_deferred_write_lands_on_time_and_dispose_drops_it() {
        let failures = RefCell::default();
        let mut t = fixture(&failures);
        t.persist(1024.0 * 1024.0, false, 0).unwrap();
        t.persist(1.0, false, 0).unwrap();
        assert_eq!(t.next_due(), Some(2048));
        t.tick(2047).unwrap();
        assert_eq!(t.stats.writes, 1);
        t.tick(2048).unwrap();
        assert_eq!(t.stats.writes, 2);
        t.persist(1.5, false, 0).unwrap();
        t.dispose();
        t.tick(1_000_000).unwrap();
        assert_eq!((t.stats.writes, t.has_pending()), (2, false));
    }

    /// @covers CHAT-PERSIST-02
    #[test]
    fn a_busy_row_is_retried_and_another_failure_stays_owed() {
        let failures = RefCell::default();
        let mut t = fixture(&failures);
        t.persist(100.0, false, 0).unwrap();
        t.persist(101.0, false, 0).unwrap();
        failures.borrow_mut().push(WriteError { busy: true, message: "database is locked".into() });
        t.tick(1000).unwrap();
        assert_eq!((t.stats.busy_retries, t.next_due(), t.has_pending()), (1, Some(2000), true));
        failures.borrow_mut().push(WriteError { busy: false, message: "broken".into() });
        assert!(t.flush().is_err());
        assert!(t.has_pending());
        t.flush().unwrap();
        assert_eq!((t.stats.writes, t.has_pending()), (2, false));
    }
}
