//! Letture native (traccia R3): Mac, macchine, servizi, PC e attendibilità dei processi (passo B); avvisi, previsione e
//! riepilogo delle automazioni (`board`).
//! Prima le calcolava `bin/hub-read.mjs`, un processo Node per lettura; qui stanno in Rust, con la stessa risposta.
//! Il censimento dei processi (`/api/mac/procs`) e `/api/mac` restano dietro al ponte: vedi `system::System::serve`.
pub mod alerts;
pub mod automations;
pub mod board;
pub mod footprint;
pub mod forecast;
pub mod census;
pub mod census_read;
pub mod hetzner;
pub mod machines;
pub mod macstate;
pub mod pc;
pub mod clock;
pub mod services;
pub mod system;
pub mod trust;

pub use board::Reads;

use hub_core::conf::Conf;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

/// Where the reads look for their files and tools. Every path comes from the instance configuration
/// (`hub_core::conf::Conf`), never from one written in the code; the tests point it at a temporary folder.
#[derive(Clone, Debug)]
pub struct Paths {
    pub home: PathBuf,
    /// The hub's own folder (`services.json`, the Node modules).
    pub hub_dir: PathBuf,
    /// The cache folder the brake, the trust round and the node probe share with the Node modules.
    pub cache: PathBuf,
    /// The same folder under its newer name (footprint copy and the fixed node's copy).
    pub cache_new: PathBuf,
    /// The owner's command line tools (pc-state, cloud-server-state).
    pub tools: PathBuf,
    /// The PC's day-long history, in the usage archive the channels service writes.
    pub pc_history: PathBuf,
    pub offload: PathBuf,
    pub node_pool: PathBuf,
    pub node_key: PathBuf,
    pub user_config: PathBuf,
    /// The launchd names of this instance (renamed jobs, timer prefixes): empty unless the config sets them.
    pub service_names: services::Names,
    /// The registry of Topics commands the census reads (`paths.topicsScripts`): none unless the instance names it.
    pub topics_scripts: Option<PathBuf>,
    /// The log of the MCP gateway (`paths.gatewayLog`): none unless the instance names it.
    pub gateway_log: Option<PathBuf>,
    /// The local certificate of Topics (`paths.topicsCa`): without it the card titles are not read.
    pub topics_ca: Option<PathBuf>,
}

impl Paths {
    pub fn from_conf(c: &Conf) -> Paths {
        Paths {
            home: c.home.clone(),
            hub_dir: c.hub_dir.clone(),
            cache: c.cache_dir(),
            cache_new: c.cache_new_dir(),
            tools: c.tools_dir(),
            pc_history: c.pc_history_file(),
            offload: c.offload_dir(),
            node_pool: c.node_pool_dir(),
            node_key: c.node_key_file(),
            user_config: c.user_config_file(),
            topics_scripts: c.opt_path("topicsScripts"),
            gateway_log: c.opt_path("gatewayLog"),
            topics_ca: c.opt_path("topicsCa"),
            service_names: services::Names { legacy: c.service_legacy_labels(), timer_prefixes: c.service_timer_prefixes() },
        }
    }
    /// A tool of the owner's tools folder.
    pub fn bin(&self, name: &str) -> PathBuf {
        self.tools.join(name)
    }
}

/// A value kept for a while, stale-while-revalidate: once a value exists nobody waits for a read.
/// Past the ttl the old value is served at once and ONE read runs behind; only the very first
/// read (no value yet) is awaited, and concurrent first askers share it.
pub struct Ttl<T> {
    inner: Arc<TtlInner<T>>,
}

struct TtlInner<T> {
    slot: std::sync::Mutex<Option<(Instant, T)>>,
    refreshing: AtomicBool,
    first: Mutex<()>,
}

impl<T> Default for Ttl<T> {
    fn default() -> Self {
        Ttl { inner: Arc::new(TtlInner { slot: std::sync::Mutex::new(None), refreshing: AtomicBool::new(false), first: Mutex::new(()) }) }
    }
}

impl<T: Clone + Send + 'static> TtlInner<T> {
    fn peek(&self) -> Option<(Instant, T)> {
        self.slot.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
    fn store(&self, v: &T) {
        *self.slot.lock().unwrap_or_else(|e| e.into_inner()) = Some((Instant::now(), v.clone()));
    }
}

impl<T: Clone + Send + 'static> Ttl<T> {
    pub async fn get<F, Fut>(&self, ttl: Duration, read: F) -> T
    where
        F: FnOnce() -> Fut + Send + 'static,
        Fut: std::future::Future<Output = T> + Send + 'static,
    {
        if let Some((at, v)) = self.inner.peek() {
            if at.elapsed() >= ttl && !self.inner.refreshing.swap(true, Ordering::AcqRel) {
                let inner = self.inner.clone();
                tokio::spawn(async move {
                    let v = read().await;
                    inner.store(&v);
                    inner.refreshing.store(false, Ordering::Release);
                });
            }
            return v;
        }
        let _g = self.inner.first.lock().await;
        if let Some((_, v)) = self.inner.peek() {
            return v;
        }
        let v = read().await;
        self.inner.store(&v);
        v
    }
}

/// A command with a time limit, off the reactor thread. `None` = not started, expired or killed by a signal.
pub async fn run(bin: impl Into<String>, args: &[&str], secs: u64) -> Option<(i32, String)> {
    let bin: String = bin.into();
    let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
    tokio::task::spawn_blocking(move || crate::shed_live::run_timeout(&bin, &args, Duration::from_secs(secs), None)).await.ok().flatten()
}

/// Same as `run` for a command whose exit code does not matter (lsof exits 1 with a full list).
pub async fn out(bin: &str, args: &[&str], secs: u64) -> String {
    run(bin, args, secs).await.map(|r| r.1).unwrap_or_default()
}

/// JS `Math.round`: halves go up.
pub fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

/// A JSON number the way JS prints it: whole values without a decimal point, NaN and infinity as null.
pub fn num(x: f64) -> Value {
    if !x.is_finite() {
        Value::Null
    } else if x.fract() == 0.0 && x.abs() < 1e15 {
        json!(x as i64)
    } else {
        json!(x)
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// `(x).toFixed(d)` with the decimal comma, after rounding as `Math.round(v * 10^d) / 10^d`.
pub fn fixed_it(v: f64, d: i32) -> String {
    let k = 10f64.powi(d);
    format!("{:.*}", d as usize, js_round(v * k) / k).replace('.', ",")
}

pub fn cap(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_print_like_js() {
        assert_eq!(num(3.0).to_string(), "3");
        assert_eq!(num(3.5).to_string(), "3.5");
        assert_eq!(num(f64::NAN), Value::Null);
        assert_eq!(js_round(2.5), 3.0);
        assert_eq!(fixed_it(1.25, 1), "1,3");
        assert_eq!(fixed_it(0.5, 1), "0,5");
        assert_eq!(cap("ciao"), "Ciao");
    }

    #[tokio::test]
    async fn ttl_keeps_the_value_until_it_expires() {
        let t: Ttl<u32> = Ttl::default();
        assert_eq!(t.get(Duration::from_secs(60), || async { 1 }).await, 1);
        assert_eq!(t.get(Duration::from_secs(60), || async { 2 }).await, 1);
    }

    #[tokio::test]
    async fn expired_value_is_served_while_one_read_runs_behind() {
        let t: Ttl<u32> = Ttl::default();
        let runs = Arc::new(std::sync::atomic::AtomicU32::new(0));
        assert_eq!(t.get(Duration::ZERO, || async { 1 }).await, 1);
        let slow = |n: u32, runs: Arc<std::sync::atomic::AtomicU32>| async move {
            runs.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(200)).await;
            n
        };
        let started = Instant::now();
        // expired: the old value comes back at once, twice, with a single read behind
        assert_eq!(t.get(Duration::ZERO, { let r = runs.clone(); move || slow(2, r) }).await, 1);
        assert_eq!(t.get(Duration::ZERO, { let r = runs.clone(); move || slow(3, r) }).await, 1);
        assert!(started.elapsed() < Duration::from_millis(100));
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(runs.load(Ordering::SeqCst), 1);
        assert_eq!(t.get(Duration::from_secs(60), || async { 9 }).await, 2);
    }
}
