//! The side that takes over the primary lease (`primary-lease-claim.ts`,
//! MACHINE-26): `primary claim`, the receiving end of a planned transfer, and
//! the first object a person creates. The holder side lives in `lease.rs`.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use super::clocks::ElapsedClocks;
use super::holder::process_nonce;
use super::lease::{
    call_store, elapsed_since, mark_now, window_passed, ClockMark, LeaseDeps, PrimaryLease, LEASE_MS, STORE_TIMEOUT_MS, TICK_MS,
};
use super::store::{LeaseObject, LeaseRead, LeaseState, LeaseStore, LeaseWrite, WriteCondition};

pub const GIVE_UP_AFTER_MS: f64 = 30.0 * 60_000.0;

pub type Sleep = Arc<dyn Fn(u64) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

#[derive(Clone)]
pub struct ClaimDeps {
    pub store: Arc<dyn LeaseStore>,
    /// `None` where no clock counts a suspend: nothing is ever claimed.
    pub clocks: Option<Arc<dyn ElapsedClocks>>,
    pub machine_id: String,
    /// The process that claims (default: the running one).
    pub nonce: Option<String>,
    /// Waits that many ms; tests advance fake clocks.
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
            sleep: Arc::new(|ms| Box::pin(tokio::time::sleep(Duration::from_millis(ms)))),
            poll_ms: TICK_MS,
            give_up_after_ms: GIVE_UP_AFTER_MS,
            store_timeout_ms: STORE_TIMEOUT_MS,
        }
    }

    fn nonce(&self) -> String {
        self.nonce.clone().unwrap_or_else(|| process_nonce().to_string())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refused {
    NoClock,
    MissingObject,
    AlreadyHolder,
    LostRace,
    GaveUp,
    StoreError(String),
}

impl Refused {
    pub fn reason(&self) -> &'static str {
        match self {
            Refused::NoClock => "no_clock",
            Refused::MissingObject => "missing_object",
            Refused::AlreadyHolder => "already_holder",
            Refused::LostRace => "lost_race",
            Refused::GaveUp => "gave_up",
            Refused::StoreError(_) => "store_error",
        }
    }

    pub fn detail(&self) -> Option<&str> {
        match self {
            Refused::StoreError(detail) => Some(detail),
            _ => None,
        }
    }
}

/// `primary claim`: wait until the same ETag stayed still for lease + margin on
/// this machine's own elapsed time (unless `force`, by hand), then write the
/// next epoch in progress with `If-Match` on it. Of two claims on one ETag only
/// one write lands. `min_epoch` keeps the lease level with a role already ahead.
pub async fn claim_primary_lease(deps: &ClaimDeps, force: bool, min_epoch: i64) -> Result<LeaseTransfer, Refused> {
    let clocks = deps.clocks.clone().ok_or(Refused::NoClock)?;
    let clocks = clocks.as_ref();
    let begun = mark_now(clocks);
    let mut watch: Option<(String, LeaseObject, ClockMark)> = None;
    loop {
        if elapsed_since(clocks, begun).elapsed_ms > deps.give_up_after_ms {
            return Err(Refused::GaveUp);
        }
        let res = call_store(clocks, deps.store_timeout_ms, deps.store.read()).await;
        match res.result {
            Ok(LeaseRead::Missing) => return Err(Refused::MissingObject),
            Ok(LeaseRead::Found { etag, lease }) => {
                if lease.machine_id == deps.machine_id && lease.state == LeaseState::Done {
                    return Err(Refused::AlreadyHolder);
                }
                // First sight once the read answered: a slow read must not date the ETag early.
                if watch.as_ref().is_none_or(|w| w.0 != etag) {
                    watch = Some((etag, lease, res.ended));
                }
            }
            Err(_) => {}
        }
        if let Some(w) = &mut watch {
            let still = elapsed_since(clocks, w.2);
            // Own clocks that disagree cannot measure the wait: it starts over.
            if still.diverged {
                w.2 = mark_now(clocks);
            } else if force || window_passed(&still) {
                break;
            }
        }
        (deps.sleep)(deps.poll_ms).await;
    }
    let (etag, prior, _) = watch.ok_or(Refused::MissingObject)?;
    let stalled = prior.from.as_deref().is_some_and(|f| !f.is_empty()) && prior.state == LeaseState::InProgress;
    let next = LeaseObject {
        epoch: (prior.epoch + 1).max(min_epoch),
        machine_id: deps.machine_id.clone(),
        state: LeaseState::InProgress,
        seq: prior.seq + 1,
        nonce: Some(deps.nonce()),
        from: if stalled { prior.from.clone() } else { Some(prior.machine_id.clone()) },
        from_nonce: if stalled { prior.from_nonce.clone() } else { prior.nonce.clone() },
    };
    begin_transfer(deps, etag, next).await
}

/// The receiver of a planned switch picks up the in-progress state the holder
/// wrote for it, renewing it at once.
pub async fn adopt_transfer(deps: &ClaimDeps) -> Result<LeaseTransfer, Refused> {
    let clocks = deps.clocks.clone().ok_or(Refused::NoClock)?;
    let res = call_store(clocks.as_ref(), deps.store_timeout_ms, deps.store.read()).await;
    let (etag, lease) = match res.result.map_err(Refused::StoreError)? {
        LeaseRead::Missing => return Err(Refused::MissingObject),
        LeaseRead::Found { etag, lease } => (etag, lease),
    };
    if lease.machine_id != deps.machine_id || lease.state != LeaseState::InProgress {
        return Err(Refused::LostRace);
    }
    let next = LeaseObject { seq: lease.seq + 1, nonce: Some(deps.nonce()), ..lease };
    begin_transfer(deps, etag, next).await
}

async fn begin_transfer(deps: &ClaimDeps, if_match: String, next: LeaseObject) -> Result<LeaseTransfer, Refused> {
    let clocks = deps.clocks.clone().ok_or(Refused::NoClock)?;
    let mark = mark_now(clocks.as_ref());
    let write = deps.store.write(&next, WriteCondition::IfMatch(if_match));
    let res = call_store(clocks.as_ref(), deps.store_timeout_ms, write).await;
    match res.result.map_err(Refused::StoreError)? {
        LeaseWrite::Conflict => Err(Refused::LostRace),
        LeaseWrite::Written { etag } => Ok(LeaseTransfer { deps: deps.clone(), lease: next, etag, mark, unanswered: HashMap::new() }),
    }
}

/// A transfer under way on the receiving machine: the in-progress state, renewed
/// with `If-Match` while the DB is restored.
pub struct LeaseTransfer {
    deps: ClaimDeps,
    lease: LeaseObject,
    etag: String,
    mark: ClockMark,
    /// Per body, the mark of its FIRST send that got no answer: it may have
    /// landed then, and a lease that looks younger than it is lets a third node
    /// claim while this one still believes it is the primary.
    unanswered: HashMap<String, ClockMark>,
}

impl LeaseTransfer {
    pub fn epoch(&self) -> i64 {
        self.lease.epoch
    }

    pub fn nonce(&self) -> String {
        self.deps.nonce()
    }

    /// Renewed less than a lease ago, with clocks in agreement.
    pub fn is_alive(&self) -> bool {
        let Some(clocks) = &self.deps.clocks else { return false };
        let since = elapsed_since(clocks.as_ref(), self.mark);
        !since.diverged && since.elapsed_ms < LEASE_MS
    }

    pub async fn renew(&mut self) -> bool {
        let next = LeaseObject { seq: self.lease.seq + 1, ..self.lease.clone() };
        self.write(next).await.is_some()
    }

    /// Writes the done state; the returned holder is the primary. `None` when
    /// the ETag moved (the old primary resumed).
    pub async fn finish(&mut self) -> Option<PrimaryLease> {
        let done = LeaseObject {
            epoch: self.lease.epoch,
            machine_id: self.deps.machine_id.clone(),
            state: LeaseState::Done,
            seq: self.lease.seq + 1,
            nonce: Some(self.nonce()),
            from: None,
            from_nonce: None,
        };
        let mark = self.write(done).await?;
        let mut deps = LeaseDeps::new(Some(self.deps.store.clone()), self.deps.clocks.clone(), self.deps.machine_id.clone());
        deps.nonce = Some(self.nonce());
        deps.store_timeout_ms = self.deps.store_timeout_ms;
        PrimaryLease::from_transfer(deps, self.lease.epoch, self.lease.seq, self.etag.clone(), mark).ok()
    }

    async fn write(&mut self, next: LeaseObject) -> Option<ClockMark> {
        let clocks = self.deps.clocks.clone()?;
        let clocks = clocks.as_ref();
        let mark = mark_now(clocks);
        let timeout = self.deps.store_timeout_ms;
        let write = self.deps.store.write(&next, WriteCondition::IfMatch(self.etag.clone()));
        let res = call_store(clocks, timeout, write).await;
        let key = serde_json::to_string(&next).ok()?;
        let (failed, conflict, mut etag) = match res.result {
            Ok(LeaseWrite::Written { etag }) => (false, false, Some(etag)),
            Ok(LeaseWrite::Conflict) => (false, true, None),
            Err(_) => (true, false, None),
        };
        if failed {
            self.unanswered.entry(key.clone()).or_insert(mark);
        }
        // No answer, or a 412 on a retry of an unanswered body (that send landed and moved
        // the ETag): the exact body on the store means it landed and nobody wrote after.
        if failed || (conflict && self.unanswered.contains_key(&key)) {
            if let Ok(LeaseRead::Found { etag: found, lease }) = call_store(clocks, timeout, self.deps.store.read()).await.result {
                if lease == next {
                    etag = Some(found);
                }
            }
        }
        let etag = etag?;
        let started = self.unanswered.get(&key).copied().unwrap_or(mark);
        self.unanswered.clear();
        self.lease = next;
        self.etag = etag;
        self.mark = started;
        Some(started)
    }
}

/// The very first object, by hand only: `If-None-Match: *` never overwrites one.
pub async fn initialize_lease(store: &dyn LeaseStore, machine_id: &str, epoch: i64) -> Result<LeaseWrite, String> {
    let first = LeaseObject { epoch, machine_id: machine_id.into(), state: LeaseState::Done, seq: 0, from: None, nonce: None, from_nonce: None };
    tokio::time::timeout(Duration::from_millis(STORE_TIMEOUT_MS), store.write(&first, WriteCondition::IfNoneMatch))
        .await
        .map_err(|_| "store timeout".to_string())?
}
