//! Whether the cloud is switched on here: decided at boot and, while it is off,
//! read again by the heartbeat, since the login Keychain can be unavailable right
//! after a login and fine a minute later.

use std::sync::{Arc, Mutex};

use super::flight::Flight;
use super::keychain::CloudProbe;
use super::{lock, BoxFuture, Clock, Log};

/// No read for this long after a locked answer: a locked Keychain opens a
/// password dialog at every read.
pub const LOCKED_BACKOFF_MS: i64 = 60_000;

pub struct CloudGateDeps {
    /// The boot read, run once when the gate is built.
    pub read: Arc<dyn Fn() -> CloudProbe + Send + Sync>,
    /// The heartbeat's read, behind the call. Without it, `read` is used.
    pub read_async: Option<Arc<dyn Fn() -> BoxFuture<Result<CloudProbe, String>> + Send + Sync>>,
    pub log: Log,
    pub quiet: bool,
    pub now: Clock,
}

struct State {
    on: bool,
    locked_at: Option<i64>,
}

type Listener = Arc<dyn Fn() + Send + Sync>;

struct Inner {
    deps: CloudGateDeps,
    state: Mutex<State>,
    listeners: Mutex<Vec<Listener>>,
}

/// Clones share the same gate.
#[derive(Clone)]
pub struct CloudGate {
    inner: Arc<Inner>,
    reading: Flight,
}

impl Inner {
    /// True when this read switched the cloud on.
    fn take(&self, r: &CloudProbe) -> bool {
        let mut s = lock(&self.state);
        s.locked_at = r.locked.then(|| (self.deps.now)());
        let switched = r.present && !self.deps.quiet && !s.on;
        s.on |= switched;
        switched
    }

    fn back_off(&self) {
        lock(&self.state).locked_at = Some((self.deps.now)());
    }

    fn tell(&self) {
        let listeners = lock(&self.listeners).clone();
        for listener in listeners {
            listener();
        }
    }

    async fn read_later(&self, answer: BoxFuture<Result<CloudProbe, String>>) {
        match answer.await {
            Err(why) => {
                (self.deps.log)(&format!("cloud credential read failed: Error: {why}"));
                self.back_off();
            }
            // Treated like a locked answer: the machine is busy enough.
            Ok(r) if r.skipped => {
                (self.deps.log)(&format!(
                    "cloud credential read skipped: the system command did not answer in time (timeout); next try after {}s",
                    LOCKED_BACKOFF_MS / 1000
                ));
                self.back_off();
            }
            Ok(r) => {
                if self.take(&r) {
                    self.tell();
                }
            }
        }
    }
}

impl CloudGate {
    pub fn new(deps: CloudGateDeps) -> Self {
        let first = (deps.read)();
        let inner = Inner { deps, state: Mutex::new(State { on: false, locked_at: None }), listeners: Mutex::default() };
        inner.take(&first);
        Self { inner: Arc::new(inner), reading: Flight::default() }
    }

    pub fn enabled(&self) -> bool {
        lock(&self.inner.state).on
    }

    pub fn on_enabled(&self, listener: impl Fn() + Send + Sync + 'static) {
        lock(&self.inner.listeners).push(Arc::new(listener));
    }

    /// One read if the cloud is off and the Keychain did not say "locked" in the
    /// last minute. With `read_async` the answer is the state now and the next
    /// beat sees the new one; that path needs a tokio runtime.
    pub fn recheck(&self) -> bool {
        let inner = &self.inner;
        {
            let s = lock(&inner.state);
            if s.on || inner.deps.quiet {
                return s.on;
            }
            if s.locked_at.is_some_and(|at| (inner.deps.now)() - at < LOCKED_BACKOFF_MS) {
                return false;
            }
        }
        if let Some(read) = &inner.deps.read_async {
            self.reading.launch(|| {
                let (inner, answer) = (inner.clone(), read());
                Some(async move { inner.read_later(answer).await })
            });
            return false;
        }
        let r = (inner.deps.read)();
        if inner.take(&r) {
            inner.tell();
        }
        self.enabled()
    }

    /// Resolves when the read started by `recheck` is over.
    pub async fn settled(&self) {
        self.reading.settled().await;
    }
}
