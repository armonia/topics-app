//! The memory history on disk, opt-in (`machineHealth.historyDays`): the sampler
//! of `server-prompt` with the readings of this machine (`memory-history-read.ts`).

use std::sync::Arc;
use std::time::Duration;

use topics_server_capacity::api::{parse_vm_stat, SYSCTL_BIN, VM_STAT_BIN};
use topics_server_core::{js, Db};
use topics_server_fleet::machine::security::PROBE_TIMEOUT;
use topics_server_fleet::machine::settings::parse_machine_health_settings;
use topics_server_fleet::machine::host;
use topics_server_fleet::nodes::mem_signal::parse_swap_used_mb;
use topics_server_fleet::ports::machine::BoundedRunner;
use topics_server_fleet::wiring::Processes;
use topics_server_prompt::memory_gate::{memory_history_path, read_memory, MemoryHistory};
use topics_server_prompt::ports::{DarwinVmStat, MemoryReadPorts, RunResult};

use super::ports;
use super::services::Machines;

const STEP: Duration = Duration::from_secs(5 * 60);

/// The real sources, read from a blocking thread.
struct Readings(tokio::runtime::Handle);

impl MemoryReadPorts for Readings {
    fn platform(&self) -> &str {
        match std::env::consts::OS {
            "macos" => "darwin",
            "windows" => "win32",
            other => other,
        }
    }

    fn run(&self, argv: &[&str]) -> Option<RunResult> {
        let argv = argv.iter().map(|a| a.to_string()).collect();
        let done = self.0.block_on(Processes.run(argv, PROBE_TIMEOUT));
        Some(RunResult { missing: done.missing, timed_out: done.timed_out, code: done.code.map(i64::from), stdout: done.stdout })
    }

    fn read_file(&self, path: &str) -> Option<String> {
        std::fs::read(path).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
    }

    /// `os.loadavg()`: `/proc/loadavg`, or `{ 1.0 2.0 3.0 }` of macOS.
    fn loadavg(&self) -> Vec<f64> {
        let text = match self.platform() {
            "linux" => self.read_file("/proc/loadavg"),
            "darwin" => self.run(&[SYSCTL_BIN, "-n", "vm.loadavg"]).map(|r| r.stdout),
            _ => None,
        };
        text.unwrap_or_default().split_whitespace().filter_map(|word| word.parse().ok()).take(3).collect()
    }

    fn total_mem_bytes(&self) -> f64 {
        host::memory_bytes().map_or(0.0, |(total, _)| total)
    }

    fn vm_stat_bin(&self) -> String {
        VM_STAT_BIN.into()
    }

    fn sysctl_bin(&self) -> String {
        SYSCTL_BIN.into()
    }

    fn parse_vm_stat(&self, text: &str) -> DarwinVmStat {
        let read = parse_vm_stat(text);
        DarwinVmStat { avail_gb: read.avail_gb, page_size: read.page_size, compressor_pages: read.compressor_pages, swapins: read.swapins }
    }

    fn parse_swap_used_mb(&self, text: &str) -> Option<f64> {
        parse_swap_used_mb(text)
    }
}

/// How many days of readings the settings ask to keep; 0 keeps none.
fn history_days(db: &Db) -> u32 {
    parse_machine_health_settings(ports::setting(db, "machine_health_json").as_deref()).history_days
}

/// Every five minutes; with the setting off a round reads the setting and returns.
pub fn start(m: &Arc<Machines>, first: Duration) {
    let history = Arc::new(MemoryHistory::new(memory_history_path(&m.app_data_dir)));
    let db = m.db.clone();
    tokio::spawn(async move {
        let mut beat = tokio::time::interval_at(tokio::time::Instant::now() + first, STEP);
        beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            beat.tick().await;
            let (history, db, runtime) = (history.clone(), db.clone(), tokio::runtime::Handle::current());
            let round = tokio::task::spawn_blocking(move || {
                history.tick(f64::from(history_days(&db)), || read_memory(&Readings(runtime)), js::now_ms());
            });
            if let Err(error) = round.await {
                eprintln!("[memory-history] round stopped: {error}");
            }
        }
    });
}

#[cfg(test)]
mod setting_tests {
    use super::*;

    #[test]
    fn the_history_keeps_the_days_the_settings_ask() {
        let path = std::env::temp_dir().join(format!("memory-settings-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let raw = topics_server_core::rusqlite::Connection::open(&path).unwrap();
        raw.execute_batch("CREATE TABLE app_settings (id INTEGER PRIMARY KEY, machine_health_json TEXT); INSERT INTO app_settings VALUES (1, NULL);").unwrap();
        let db = Db::new(Some(path.clone()), []);
        let unset = history_days(&db);
        raw.execute("UPDATE app_settings SET machine_health_json = ?1", [r#"{"historyDays":3}"#]).unwrap();
        assert_eq!((history_days(&db), unset != 3), (3, true));
        let _ = std::fs::remove_file(path);
    }
}
