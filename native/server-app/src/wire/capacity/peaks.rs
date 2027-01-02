//! The measured weight of the cards (`server/lib/card-memory-peaks.ts`): one
//! ledger, in the registry, over the file Bun keeps under the same name.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError, Weak};

use topics_server_core::js;
use topics_server_fleet::machine::host;
use topics_server_prompt::memory_gate::CardPeaks;
use topics_server_prompt::ports::CardPeakPorts;
use topics_server_tasks::side::cards::live_weight::CardLiveWeights;

use crate::App;

pub(crate) type Peaks = CardPeaks<PeakPorts>;

pub(crate) struct PeakPorts {
    app: Weak<App>,
    /// `procFootprintKB`: only macOS answers.
    footprint: fn(i64) -> Option<f64>,
}

impl PeakPorts {
    fn weights<T>(&self, ask: impl FnOnce(&mut CardLiveWeights) -> T) -> Option<T> {
        let weights = self.app.upgrade()?.services.find::<Mutex<CardLiveWeights>>()?;
        let mut weights = weights.lock().unwrap_or_else(PoisonError::into_inner);
        Some(ask(&mut weights))
    }
}

impl CardPeakPorts for PeakPorts {
    fn total_mem_bytes(&self) -> f64 {
        host::memory_bytes().map_or(0.0, |(total, _)| total)
    }
    fn note_check_tree(&self, task_id: &str, mb: Option<f64>) {
        self.weights(|w| w.note_check_tree(task_id, mb));
    }
    fn check_peak_mb(&self, task_id: &str) -> Option<f64> {
        self.weights(|w| w.check_peak_mb(task_id)).flatten()
    }
    fn check_tree_mb(&self, task_id: &str) -> Option<f64> {
        self.weights(|w| w.check_tree_mb(task_id)).flatten()
    }
    /// Blocks on the runtime of the caller: not for async threads.
    fn descendant_pids(&self, pid: i64) -> Vec<i64> {
        let (Ok(root), Ok(runtime)) = (u32::try_from(pid), tokio::runtime::Handle::try_current()) else { return Vec::new() };
        runtime.block_on(topics_server_fleet::processes::tree::descendant_pids(root, false)).into_iter().map(i64::from).collect()
    }
    fn proc_footprint_kb(&self, pid: i64) -> Option<f64> {
        (self.footprint)(pid)
    }
}

/// `resolveAppDataDir`, with the home of this server.
pub(crate) fn app_data_dir(app: &App) -> PathBuf {
    app_data_dir_of(&app.ctx.home)
}

pub(crate) fn app_data_dir_of(home: &std::path::Path) -> PathBuf {
    let set = |name: &str| std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from);
    set("APP_DATA_DIR").or_else(|| set("TOPICS_HOME")).unwrap_or_else(|| home.join(".topics"))
}

pub(super) fn install(app: &Arc<App>) {
    let peaks = ledger(app, topics_server_metering::machine::fleet::proc_footprint_kb);
    // A restart must not send the gate back to the list price.
    peaks.load_file(app_data_dir(app).join("card-memory-peaks.json"), js::now_ms());
    app.services.put(Arc::new(peaks));
}

pub(crate) fn ledger(app: &Arc<App>, footprint: fn(i64) -> Option<f64>) -> Peaks {
    CardPeaks::new(PeakPorts { app: Arc::downgrade(app), footprint })
}
