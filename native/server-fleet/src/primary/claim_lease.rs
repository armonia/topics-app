//! The lease side of a claim (`primary-lease-claim.ts`): wait until the holder
//! stopped writing the object, take it at the next epoch, renew it while the
//! database is restored.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use super::clocks::ElapsedClocks;
use super::holder::process_nonce;
use super::lease::{call_store, elapsed_since, mark_now, window_passed, ClockMark, RENEW_EVERY_MS, STORE_TIMEOUT_MS, TICK_MS};
use super::store::{LeaseObject, LeaseRead, LeaseState, LeaseStore, LeaseWrite, WriteCondition};

const GIVE_UP_AFTER_MS: f64 = 30.0 * 60_000.0;

/// Present only when the lease is configured.
pub struct ClaimLease {
    pub store: Arc<dyn LeaseStore>,
    /// `None` where no clock counts a suspend: the lease cannot be taken.
    pub clocks: Option<Arc<dyn ElapsedClocks>>,
    /// Where the restarted server finds that it held the lease, and takes it back at once.
    pub holder_file: PathBuf,
    pub poll: Duration,
    pub renew_every: Duration,
}

impl ClaimLease {
    pub fn new(store: Arc<dyn LeaseStore>, clocks: Option<Arc<dyn ElapsedClocks>>, holder_file: PathBuf) -> Self {
        Self { store, clocks, holder_file, poll: Duration::from_millis(TICK_MS as u64), renew_every: Duration::from_millis(RENEW_EVERY_MS as u64) }
    }
}

/// A transfer under way on this machine: the in-progress state.
pub(super) struct Transfer {
    store: Arc<dyn LeaseStore>,
    clocks: Arc<dyn ElapsedClocks>,
    lease: LeaseObject,
    etag: String,
}

impl Transfer {
    pub(super) fn epoch(&self) -> i64 {
        self.lease.epoch
    }

    /// True when the write landed: by its answer, or by the exact body found on
    /// the store after an answer that never came.
    async fn write(&mut self, next: LeaseObject) -> bool {
        let clocks = self.clocks.clone();
        let condition = WriteCondition::IfMatch(self.etag.clone());
        let written = call_store(clocks.as_ref(), STORE_TIMEOUT_MS, self.store.write(&next, condition)).await.result;
        let etag = match written {
            Ok(LeaseWrite::Written { etag }) => Some(etag),
            _ => match call_store(clocks.as_ref(), STORE_TIMEOUT_MS, self.store.read()).await.result {
                Ok(LeaseRead::Found { etag, lease }) if lease == next => Some(etag),
                _ => None,
            },
        };
        let Some(etag) = etag else { return false };
        self.etag = etag;
        self.lease = next;
        true
    }

    pub(super) async fn renew(&mut self) {
        let next = LeaseObject { seq: self.lease.seq + 1, ..self.lease.clone() };
        self.write(next).await;
    }

    /// Writes the done state; false when the object moved (the old primary resumed).
    pub(super) async fn finish(&mut self) -> bool {
        let next = LeaseObject { state: LeaseState::Done, seq: self.lease.seq + 1, from: None, from_nonce: None, ..self.lease.clone() };
        self.write(next).await
    }
}

/// Waits until the same version of the lease stayed still for a whole window on
/// this machine's own elapsed time (unless `force`), then writes the next epoch
/// with `If-Match` on it: of two claims on one version only one lands.
pub(super) async fn begin_transfer(lease: &ClaimLease, machine_id: &str, force: bool, min_epoch: i64) -> Result<Transfer, (&'static str, Option<String>)> {
    let Some(clocks) = lease.clocks.clone() else { return Err(("no_clock", None)) };
    let begun = mark_now(clocks.as_ref());
    let mut watch: Option<(String, LeaseObject, ClockMark)> = None;
    loop {
        if elapsed_since(clocks.as_ref(), begun).elapsed_ms > GIVE_UP_AFTER_MS {
            return Err(("gave_up", None));
        }
        let call = call_store(clocks.as_ref(), STORE_TIMEOUT_MS, lease.store.read()).await;
        match call.result {
            Ok(LeaseRead::Missing) => return Err(("missing_object", None)),
            Ok(LeaseRead::Found { etag, lease: seen }) => {
                if seen.machine_id == machine_id && seen.state == LeaseState::Done {
                    return Err(("already_holder", None));
                }
                if watch.as_ref().is_none_or(|(held, ..)| *held != etag) {
                    watch = Some((etag, seen, call.ended));
                }
            }
            Err(_) => {}
        }
        if let Some((_, _, since)) = &mut watch {
            let still = elapsed_since(clocks.as_ref(), *since);
            // Clocks that disagree cannot measure the wait: it starts over.
            if still.diverged {
                *since = mark_now(clocks.as_ref());
            } else if force || window_passed(&still) {
                break;
            }
        }
        tokio::time::sleep(lease.poll).await;
    }
    let Some((etag, prior, _)) = watch else { return Err(("store_error", None)) };
    let stalled = prior.state == LeaseState::InProgress && prior.from.as_deref().is_some_and(|f| !f.is_empty());
    let next = LeaseObject {
        epoch: (prior.epoch + 1).max(min_epoch),
        machine_id: machine_id.to_string(),
        state: LeaseState::InProgress,
        seq: prior.seq + 1,
        nonce: Some(process_nonce().to_string()),
        from: if stalled { prior.from.clone() } else { Some(prior.machine_id.clone()) },
        from_nonce: if stalled { prior.from_nonce.clone() } else { prior.nonce.clone() },
    };
    let written = call_store(clocks.as_ref(), STORE_TIMEOUT_MS, lease.store.write(&next, WriteCondition::IfMatch(etag))).await.result;
    match written {
        Err(error) => Err(("store_error", Some(error.to_string()))),
        Ok(LeaseWrite::Conflict) => Err(("lost_race", None)),
        Ok(LeaseWrite::Written { etag }) => Ok(Transfer { store: lease.store.clone(), clocks, lease: next, etag }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::primary::store::StoreFuture;
    use std::sync::atomic::{AtomicI64, Ordering};
    use std::sync::Mutex;

    /// Both clocks move 2 s at every look.
    #[derive(Default)]
    struct Fast(AtomicI64);

    impl ElapsedClocks for Fast {
        fn suspend_aware_ms(&self) -> f64 {
            (self.0.fetch_add(1, Ordering::SeqCst) * 2_000) as f64
        }
        fn wall_ms(&self) -> f64 {
            (self.0.load(Ordering::SeqCst) * 2_000) as f64
        }
    }

    /// The holder writes again before each of the first `alive` reads.
    struct Holder {
        alive: i64,
        held: Mutex<(i64, i64, LeaseObject)>,
    }

    impl LeaseStore for Holder {
        fn read(&self) -> StoreFuture<'_, LeaseRead> {
            Box::pin(async move {
                let mut held = self.held.lock().unwrap();
                held.0 += 1;
                if held.0 <= self.alive {
                    held.1 += 1;
                }
                Ok(LeaseRead::Found { etag: held.1.to_string(), lease: held.2.clone() })
            })
        }
        fn write<'a>(&'a self, lease: &'a LeaseObject, _: WriteCondition) -> StoreFuture<'a, LeaseWrite> {
            Box::pin(async move {
                self.held.lock().unwrap().2 = lease.clone();
                Ok(LeaseWrite::Written { etag: "taken".into() })
            })
        }
    }

    fn lease_of(holder: Arc<Holder>) -> ClaimLease {
        let mut lease = ClaimLease::new(holder, Some(Arc::new(Fast::default())), PathBuf::new());
        lease.poll = Duration::from_millis(1);
        lease
    }

    fn held(alive: i64) -> Arc<Holder> {
        let gone = LeaseObject { epoch: 3, machine_id: "gone".into(), state: LeaseState::Done, seq: 1, from: None, nonce: None, from_nonce: None };
        Arc::new(Holder { alive, held: Mutex::new((0, 0, gone)) })
    }

    /// @covers RUSTSRV-31
    #[tokio::test]
    async fn a_holder_that_keeps_writing_is_not_taken_over_until_it_stops() {
        let holder = held(40);
        let taken = begin_transfer(&lease_of(holder.clone()), "me", false, 1).await.map(|t| t.epoch()).map_err(|e| e.0);
        assert_eq!(taken, Ok(4));
        let (reads, _, lease) = holder.held.lock().unwrap().clone();
        assert!(reads > 45, "taken after {reads} reads: the window never counted from the last write");
        assert_eq!((lease.machine_id.as_str(), lease.from.as_deref()), ("me", Some("gone")));

        // By hand there is no wait.
        let holder = held(40);
        assert!(begin_transfer(&lease_of(holder.clone()), "me", true, 1).await.is_ok());
        assert_eq!(holder.held.lock().unwrap().0, 1);
    }
}
