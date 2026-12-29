//! A bucket with ETags and one machine's clocks, for the claim side of the
//! lease (`primary-lease-test-support.ts`).

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use topics_server_fleet::primary::clocks::ElapsedClocks;
use topics_server_fleet::primary::lease::STORE_TIMEOUT_MS;
use topics_server_fleet::primary::lease_claim::ClaimDeps;
use topics_server_fleet::primary::store::{LeaseObject, LeaseRead, LeaseState, LeaseStore, LeaseWrite, StoreFuture, WriteCondition};

/// Time passing is what the test says; the wall clock can also jump.
#[derive(Default)]
pub struct Machine {
    boot: AtomicU64,
    jumped: AtomicU64,
}

impl Machine {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }
    pub fn run(&self, ms: u64) {
        self.boot.fetch_add(ms, Ordering::SeqCst);
    }
    pub fn jump_wall(&self, ms: u64) {
        self.jumped.fetch_add(ms, Ordering::SeqCst);
    }
    pub fn now(&self) -> u64 {
        self.boot.load(Ordering::SeqCst)
    }
}

impl ElapsedClocks for Machine {
    fn suspend_aware_ms(&self) -> f64 {
        self.now() as f64
    }
    fn wall_ms(&self) -> f64 {
        (self.now() + self.jumped.load(Ordering::SeqCst)) as f64
    }
}

/// What the next call of an operation does on the way.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Mode {
    Ok,
    Down,
    /// Lands, and answers after the timeout.
    Slow,
}

type Network = Box<dyn FnMut(&'static str) -> Mode + Send>;

#[derive(Default)]
pub struct Bucket {
    held: Mutex<(u32, Option<LeaseObject>)>,
    network: Mutex<Option<Network>>,
    /// The clock a slow call moves.
    clock: Mutex<Option<Arc<Machine>>>,
}

impl Bucket {
    pub fn done(epoch: i64, machine_id: &str, seq: i64) -> LeaseObject {
        LeaseObject { epoch, machine_id: machine_id.into(), state: LeaseState::Done, seq, from: None, nonce: None, from_nonce: None }
    }
    pub fn holding(epoch: i64, machine_id: &str, seq: i64) -> Self {
        let bucket = Self::default();
        bucket.put(Self::done(epoch, machine_id, seq));
        bucket
    }
    pub fn put(&self, lease: LeaseObject) {
        let mut held = self.held.lock().unwrap();
        *held = (held.0 + 1, Some(lease));
    }
    pub fn object(&self) -> LeaseObject {
        self.held.lock().unwrap().1.clone().unwrap()
    }
    pub fn etag(&self) -> u32 {
        self.held.lock().unwrap().0
    }
    pub fn network(&self, network: impl FnMut(&'static str) -> Mode + Send + 'static) {
        *self.network.lock().unwrap() = Some(Box::new(network));
    }

    /// Claim deps whose sleep is the machine's time passing.
    pub fn claim_deps(self: &Arc<Self>, machine: &Arc<Machine>, machine_id: &str) -> ClaimDeps {
        *self.clock.lock().unwrap() = Some(machine.clone());
        let mut deps = ClaimDeps::new(self.clone(), Some(machine.clone()), machine_id);
        let machine = machine.clone();
        deps.sleep = Arc::new(move |ms| {
            machine.run(ms);
            Box::pin(tokio::task::yield_now())
        });
        deps
    }

    fn pass(&self, op: &'static str) -> Result<(), String> {
        let mode = self.network.lock().unwrap().as_mut().map_or(Mode::Ok, |n| n(op));
        match mode {
            Mode::Down => Err("unreachable".into()),
            Mode::Slow => {
                if let Some(clock) = self.clock.lock().unwrap().as_ref() {
                    clock.run(STORE_TIMEOUT_MS + 1_000);
                }
                Ok(())
            }
            Mode::Ok => Ok(()),
        }
    }
}

impl LeaseStore for Bucket {
    fn read(&self) -> StoreFuture<'_, LeaseRead> {
        Box::pin(async move {
            self.pass("read")?;
            let held = self.held.lock().unwrap();
            Ok(match &held.1 {
                Some(lease) => LeaseRead::Found { etag: held.0.to_string(), lease: lease.clone() },
                None => LeaseRead::Missing,
            })
        })
    }
    fn write<'a>(&'a self, lease: &'a LeaseObject, condition: WriteCondition) -> StoreFuture<'a, LeaseWrite> {
        Box::pin(async move {
            // Two claims reach the store together.
            tokio::task::yield_now().await;
            self.pass("write")?;
            let mut held = self.held.lock().unwrap();
            let matches = match condition {
                WriteCondition::IfMatch(etag) => held.1.is_some() && etag == held.0.to_string(),
                WriteCondition::IfNoneMatch => held.1.is_none(),
            };
            if !matches {
                return Ok(LeaseWrite::Conflict);
            }
            *held = (held.0 + 1, Some(lease.clone()));
            Ok(LeaseWrite::Written { etag: held.0.to_string() })
        })
    }
}
