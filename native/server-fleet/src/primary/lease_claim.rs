//! The side of the machine that takes over the primary lease
//! (`primary-lease-claim.ts`, MACHINE-26): `primary claim`. The holder side,
//! its clocks and its rules are in `lease.rs`.
//!
//! Not ported, because nothing outside the tests calls them: `adoptTransfer`
//! and `initializeLease`.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use super::clocks::ElapsedClocks;
use super::holder::process_nonce;
use super::lease::{
    call_store, elapsed_since, mark_now, window_passed, ClockMark, LeaseDeps, PrimaryLease, LEASE_MS, STORE_TIMEOUT_MS, TICK_MS,
};
use super::store::{lease_body, LeaseObject, LeaseRead, LeaseState, LeaseStore, LeaseWrite, WriteCondition};

/// Stop waiting for a still ETag after this long.
const GIVE_UP_AFTER_MS: f64 = 30.0 * 60_000.0;

pub type Sleep = Box<dyn Fn(u64) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

pub struct ClaimDeps {
    pub store: Arc<dyn LeaseStore>,
    pub clocks: Option<Arc<dyn ElapsedClocks>>,
    pub machine_id: String,
    /// The process that claims (default: the running one); written in every object it sends.
    pub nonce: Option<String>,
    /// Waits that many ms: a real sleep, or one that advances fake clocks.
    pub sleep: Sleep,
    pub poll_ms: u64,
    pub give_up_after_ms: f64,
    pub store_timeout_ms: u64,
}

impl ClaimDeps {
    pub fn new(store: Arc<dyn LeaseStore>, clocks: Option<Arc<dyn ElapsedClocks>>, machine_id: impl Into<String>) -> Self {
        Self {
            store,
            clocks,
            machine_id: machine_id.into(),
            nonce: None,
            sleep: Box::new(|ms| Box::pin(tokio::time::sleep(std::time::Duration::from_millis(ms)))),
            poll_ms: TICK_MS,
            give_up_after_ms: GIVE_UP_AFTER_MS,
            store_timeout_ms: STORE_TIMEOUT_MS,
        }
    }

    fn nonce(&self) -> String {
        self.nonce.clone().unwrap_or_else(|| process_nonce().to_string())
    }
}

/// Why the lease was not taken: `reason`, and the text of the store when it failed.
#[derive(Debug, Clone, PartialEq)]
pub struct NotTaken {
    pub reason: &'static str,
    pub detail: Option<String>,
}

fn not_taken(reason: &'static str) -> NotTaken {
    NotTaken { reason, detail: None }
}

/// `primary claim`: wait until the same ETag stayed still for lease + margin on
/// this machine's own elapsed time (unless `force`, by hand), then write the
/// next epoch in the in-progress state with `If-Match` on it. Of two claims on
/// the same ETag only one write lands. `min_epoch` keeps the lease epoch level
/// with the role's when the role is already ahead.
pub async fn claim_primary_lease(deps: ClaimDeps, force: bool, min_epoch: i64) -> Result<LeaseTransfer, NotTaken> {
    let Some(clocks) = deps.clocks.clone() else { return Err(not_taken("no_clock")) };
    let clocks = clocks.as_ref();
    let timeout = deps.store_timeout_ms;
    let begun = mark_now(clocks);
    let mut watch: Option<(String, LeaseObject, ClockMark)> = None;
    loop {
        if elapsed_since(clocks, begun).elapsed_ms > deps.give_up_after_ms {
            return Err(not_taken("gave_up"));
        }
        let res = call_store(clocks, timeout, deps.store.read()).await;
        match res.result {
            Ok(LeaseRead::Missing) => return Err(not_taken("missing_object")),
            Ok(LeaseRead::Found { etag, lease }) => {
                if lease.machine_id == deps.machine_id && lease.state == LeaseState::Done {
                    return Err(not_taken("already_holder"));
                }
                // First sight once the read answered: a slow read must not date the ETag before its own write.
                if watch.as_ref().is_none_or(|w| w.0 != etag) {
                    watch = Some((etag, lease, res.ended));
                }
            }
            Err(_) => {}
        }
        if let Some(seen) = watch.as_mut() {
            let still = elapsed_since(clocks, seen.2);
            // Own clocks that disagree cannot measure the wait: it starts over, which only makes it longer.
            if still.diverged {
                seen.2 = mark_now(clocks);
            } else if force || window_passed(&still) {
                break;
            }
        }
        (deps.sleep)(deps.poll_ms).await;
    }
    let Some((etag, prior, _)) = watch else { return Err(not_taken("gave_up")) };
    let stalled = prior.from.as_deref().is_some_and(|f| !f.is_empty()) && prior.state == LeaseState::InProgress;
    let from_nonce = if stalled { prior.from_nonce.clone() } else { prior.nonce.clone() };
    let next = LeaseObject {
        epoch: (prior.epoch + 1).max(min_epoch),
        machine_id: deps.machine_id.clone(),
        state: LeaseState::InProgress,
        seq: prior.seq + 1,
        nonce: Some(deps.nonce()),
        from: if stalled { prior.from.clone() } else { Some(prior.machine_id.clone()) },
        from_nonce: from_nonce.filter(|n| !n.is_empty()),
    };
    let mark = mark_now(clocks);
    let res = call_store(clocks, timeout, deps.store.write(&next, WriteCondition::IfMatch(etag))).await;
    match res.result {
        Err(detail) => Err(NotTaken { reason: "store_error", detail: Some(detail) }),
        Ok(LeaseWrite::Conflict) => Err(not_taken("lost_race")),
        Ok(LeaseWrite::Written { etag }) => {
            let held = Held { lease: next.clone(), etag, mark, unanswered: HashMap::new() };
            Ok(LeaseTransfer { epoch: next.epoch, nonce: deps.nonce(), deps, held: tokio::sync::Mutex::new(held) })
        }
    }
}

struct Held {
    lease: LeaseObject,
    etag: String,
    mark: ClockMark,
    /// Per body, the mark of the FIRST send of it that got no answer. A retry of
    /// the same body that finds it on the store adopts it from this mark, never
    /// from its own later one: a lease that looks younger than it is lets a
    /// third node claim while this one still believes it is the primary.
    unanswered: HashMap<String, ClockMark>,
}

/// A transfer under way on the receiving machine: the in-progress state,
/// renewed with `If-Match` while the DB is restored. Nothing is written in the
/// DB before `finish` landed the done state. Writes are one at a time.
pub struct LeaseTransfer {
    deps: ClaimDeps,
    epoch: i64,
    nonce: String,
    held: tokio::sync::Mutex<Held>,
}

impl LeaseTransfer {
    pub fn epoch(&self) -> i64 {
        self.epoch
    }

    /// The process this transfer writes as; the holder `finish` returns keeps it.
    pub fn nonce(&self) -> &str {
        &self.nonce
    }

    /// The in-progress state is still ours and fresh: renewed less than a lease ago, clocks in agreement.
    pub async fn is_alive(&self) -> bool {
        let Some(clocks) = &self.deps.clocks else { return false };
        let since = elapsed_since(clocks.as_ref(), self.held.lock().await.mark);
        !since.diverged && since.elapsed_ms < LEASE_MS
    }

    pub async fn renew(&self) -> bool {
        let mut held = self.held.lock().await;
        let next = LeaseObject { seq: held.lease.seq + 1, ..held.lease.clone() };
        self.write(&mut held, next).await.is_some()
    }

    /// Writes the done state; on success (an answer, or the exact body found on
    /// the store after a late one) the returned holder is the primary. `None`
    /// when the ETag moved (the old primary resumed).
    pub async fn finish(&self) -> Option<PrimaryLease> {
        let mut held = self.held.lock().await;
        let seq = held.lease.seq + 1;
        let next = LeaseObject {
            epoch: held.lease.epoch,
            machine_id: self.deps.machine_id.clone(),
            state: LeaseState::Done,
            seq,
            from: None,
            nonce: Some(self.nonce.clone()),
            from_nonce: None,
        };
        let done = self.write(&mut held, next).await?;
        let mut deps = LeaseDeps::new(Some(self.deps.store.clone()), self.deps.clocks.clone(), self.deps.machine_id.clone());
        deps.nonce = Some(self.nonce.clone());
        deps.store_timeout_ms = self.deps.store_timeout_ms;
        PrimaryLease::from_transfer(deps, held.lease.epoch, held.lease.seq, held.etag.clone(), done).ok()
    }

    async fn write(&self, held: &mut Held, next: LeaseObject) -> Option<ClockMark> {
        let clocks = self.deps.clocks.as_deref()?;
        let mark = mark_now(clocks);
        let timeout = self.deps.store_timeout_ms;
        let res = call_store(clocks, timeout, self.deps.store.write(&next, WriteCondition::IfMatch(held.etag.clone()))).await.result;
        let mut etag = match &res {
            Ok(LeaseWrite::Written { etag }) => Some(etag.clone()),
            _ => None,
        };
        let key = lease_body(&next);
        if res.is_err() {
            held.unanswered.entry(key.clone()).or_insert(mark);
        }
        // No answer in time, or a 412 on a retry of a body an earlier send left unanswered (that send
        // landed and moved the ETag): the exact body we sent, at our epoch, machine and nonce, means it
        // landed and nobody wrote after it; anything else, it did not.
        if res.is_err() || (matches!(res, Ok(LeaseWrite::Conflict)) && held.unanswered.contains_key(&key)) {
            if let Ok(LeaseRead::Found { etag: found, lease }) = call_store(clocks, timeout, self.deps.store.read()).await.result {
                if lease_body(&lease) == key {
                    etag = Some(found);
                }
            }
        }
        let etag = etag?;
        // The mark taken before the write, or before the first unanswered send of this same body:
        // the lease started no later than that.
        let started = held.unanswered.get(&key).copied().unwrap_or(mark);
        held.unanswered.clear();
        held.lease = next;
        held.etag = etag;
        held.mark = started;
        Some(started)
    }
}
