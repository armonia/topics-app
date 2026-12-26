//! Every port of `server_dispatcher::ports::Ports` but the card store and the
//! host (`host_ports`), answered by the neighbour crates.
//!
//! These run on the dispatcher's own thread, inside its current-thread runtime:
//! nothing here may `block_on` from it. Database writes go through
//! [`DispatcherHost::off_runtime`], which waits on a plain thread.
//!
//! The remote lane (`ports_remote`) has no implementation: the node client and
//! its lookups are not wired, so `HostPorts::node_ports` stays `None`.

mod admission;
mod board;
mod overflow;
mod rules;

use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

use topics_server_agents_around::agents::wake_breaker::{system_clock, WakeBreaker, WakeProbe};
use topics_server_capacity::api::{BlockSignal, SentLedger};
use topics_server_core::rusqlite::Connection;
use topics_server_dispatcher::ports::{PortError, PortResult};
use topics_server_fleet::nodes::run_rules::PublishBlocks;
use topics_server_prompt::memory_gate::MemoryQueuePublisher;
use topics_server_shared::server::provider_hold::ProviderHolds;
use topics_server_shared::services::app_settings::{self, AppSettings};

use super::super::tasks::Board;
use super::DispatcherHost;
use crate::App;

/// What the ports keep between calls: Bun's module-level state.
pub(crate) struct EngineState {
    /// The server's runtime, for the writes. Set by `start` before the engine exists.
    pub runtime: OnceLock<tokio::runtime::Handle>,
    /// Used only while capacity has registered no [`BlockSignal`] of its own.
    signal: Arc<BlockSignal>,
    pub publish_blocks: Mutex<PublishBlocks>,
    pub wake_breaker: Mutex<WakeBreaker>,
    pub hang_breaker: Mutex<WakeBreaker>,
    pub wake_probe: Mutex<WakeProbe>,
    pub sent: Mutex<SentLedger>,
    pub memory_queue: Mutex<MemoryQueuePublisher>,
}

impl Default for EngineState {
    fn default() -> Self {
        Self {
            runtime: OnceLock::new(),
            signal: Arc::default(),
            publish_blocks: Mutex::default(),
            wake_breaker: Mutex::new(WakeBreaker::new("wake", system_clock(), None)),
            hang_breaker: Mutex::new(WakeBreaker::new("hang", system_clock(), None)),
            wake_probe: Mutex::new(WakeProbe::new(system_clock())),
            sent: Mutex::default(),
            memory_queue: Mutex::default(),
        }
    }
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// One log line per missing neighbour: most of these are asked at every round.
pub(crate) fn not_wired_once(what: &'static str) {
    static SAID: Mutex<Vec<&'static str>> = Mutex::new(Vec::new());
    let mut said = lock(&SAID);
    if !said.contains(&what) {
        said.push(what);
        eprintln!("[dispatcher] not wired: {what}");
    }
}

pub(crate) fn failed(error: impl std::fmt::Display) -> PortError {
    PortError::new(error.to_string())
}

impl DispatcherHost {
    pub(crate) fn state(&self) -> Arc<EngineState> {
        // Put by `install`, before any engine can exist.
        self.app.services.get::<EngineState>()
    }

    pub(crate) fn app_settings(&self) -> AppSettings {
        self.app.ctx.db.read_blocking(|c| Ok(app_settings::get_app_settings(c))).unwrap_or_default()
    }

    pub(crate) fn signal(&self) -> Arc<BlockSignal> {
        self.app.services.find::<BlockSignal>().unwrap_or_else(|| {
            not_wired_once("server-capacity::BlockSignal (the card mapper does not see the blocks)");
            self.state().signal.clone()
        })
    }

    pub(crate) fn holds(&self) -> Option<Arc<ProviderHolds>> {
        let found = self.app.services.find::<ProviderHolds>();
        if found.is_none() {
            not_wired_once("server-shared::ProviderHolds (no provider hold stops a launch)");
        }
        found
    }

    pub(crate) fn task_board(&self) -> PortResult<Arc<Board>> {
        self.app.services.find::<Board>().ok_or_else(|| PortError::new("not wired: server-tasks::TaskService"))
    }

    /// Runs `f` on a plain thread that may `block_on` the server's runtime
    /// (`Board::write` does), and waits for it.
    pub(crate) fn off_runtime<T: Send>(&self, f: impl FnOnce(&tokio::runtime::Handle) -> T + Send) -> PortResult<T> {
        let runtime = self.state().runtime.get().cloned().ok_or_else(|| PortError::new("dispatcher not started"))?;
        std::thread::scope(|scope| {
            scope
                .spawn(|| {
                    let _entered = runtime.enter();
                    f(&runtime)
                })
                .join()
                .map_err(|_| PortError::new("a database job panicked"))
        })
    }

    pub(crate) fn read_db<T>(&self, f: impl FnOnce(&Connection) -> PortResult<T>) -> PortResult<T> {
        self.app.ctx.db.read_blocking(|c| Ok(f(c))).map_err(failed)?
    }

    pub(crate) fn write_db<T: Send + 'static>(&self, f: impl FnOnce(&Connection) -> PortResult<T> + Send + 'static) -> PortResult<T> {
        let db = self.app.ctx.db.clone();
        self.off_runtime(move |runtime| runtime.block_on(db.write(move |c| Ok(f(c)))))?.map_err(failed)?
    }
}

pub(super) fn install(app: &Arc<App>) {
    app.services.put(Arc::new(EngineState::default()));
}
