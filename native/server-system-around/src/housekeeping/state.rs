//! `lib/state-file.ts`, `lib/reload-deferred.ts`, `lib/stale-cache.ts`.

use std::collections::HashMap;
use std::hash::Hash;
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use serde_json::Value;
use topics_server_core::js::now_ms;

pub const RELOAD_DEFERRED_FILE: &str = "reload-deferred";

/// A JSON state file: `None` when absent or unusable. A file that does not hold
/// an object (or an array) is moved aside to `<file>.corrupt-<ms>` and reported.
pub fn read_json_state_file(file: &Path, label: &str, now: i64) -> Option<Value> {
    if !file.exists() {
        return None;
    }
    let raw = match std::fs::read(file) {
        Ok(raw) => String::from_utf8_lossy(&raw).into_owned(),
        Err(error) => {
            eprintln!("[{label}] cannot read {}; starting empty: {error}", file.display());
            return None;
        }
    };
    let problem = match serde_json::from_str::<Value>(&raw) {
        Ok(data @ (Value::Object(_) | Value::Array(_))) => return Some(data),
        Ok(_) => format!("not an object ({} bytes)", raw.len()),
        Err(error) => error.to_string(),
    };
    let aside = format!("{}.corrupt-{now}", file.display());
    let kept = match std::fs::rename(file, &aside) {
        Ok(()) => format!(" Kept as {aside}."),
        Err(_) => " Could not move it aside.".into(),
    };
    eprintln!("[{label}] {} is unreadable ({} bytes); what it held is lost.{kept} {problem}", file.display(), raw.len());
    None
}

/// The heartbeat that says a restart is deferred on purpose. Failures are ignored.
pub fn touch_reload_deferred(topics_home: &Path) {
    let _ = std::fs::write(topics_home.join(RELOAD_DEFERRED_FILE), now_ms().to_string());
}

pub fn clear_reload_deferred(topics_home: &Path) {
    let _ = std::fs::remove_file(topics_home.join(RELOAD_DEFERRED_FILE));
}

#[derive(Debug, Clone, PartialEq)]
pub struct StaleRead<V> {
    pub value: V,
    pub stale: bool,
    /// `None` for a cold-start fallback.
    pub age_ms: Option<i64>,
}

pub struct StaleOptions<K, V> {
    /// Runs on a thread of its own: a slow source never holds a reader past `first_wait`.
    pub load: Arc<dyn Fn(&K) -> Result<V, String> + Send + Sync>,
    pub ttl_ms: i64,
    pub timeout: Duration,
    pub first_wait: Duration,
    pub fallback: Option<Arc<dyn Fn(&K) -> V + Send + Sync>>,
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
}

type Flight = tokio::sync::watch::Receiver<bool>;

struct Entries<K, V> {
    values: HashMap<K, (i64, V)>,
    in_flight: HashMap<K, Flight>,
}

/// Stale-while-revalidate, keyed, single-flight. Needs a tokio runtime.
pub struct StaleCache<K, V> {
    options: StaleOptions<K, V>,
    entries: Arc<Mutex<Entries<K, V>>>,
}

impl<K: Clone + Eq + Hash + Send + 'static, V: Clone + Send + 'static> StaleCache<K, V> {
    pub fn new(options: StaleOptions<K, V>) -> Self {
        Self { options, entries: Arc::new(Mutex::new(Entries { values: HashMap::new(), in_flight: HashMap::new() })) }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Entries<K, V>> {
        self.entries.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn refresh(&self, key: &K) -> Flight {
        let mut entries = self.lock();
        if let Some(running) = entries.in_flight.get(key) {
            return running.clone();
        }
        let (done, flight) = tokio::sync::watch::channel(false);
        entries.in_flight.insert(key.clone(), flight.clone());
        drop(entries);
        let (load, shared, now, timeout, key) = (self.options.load.clone(), self.entries.clone(), self.options.now.clone(), self.options.timeout, key.clone());
        tokio::spawn(async move {
            let loaded = {
                let key = key.clone();
                tokio::time::timeout(timeout, tokio::task::spawn_blocking(move || load(&key))).await
            };
            let mut entries = shared.lock().unwrap_or_else(PoisonError::into_inner);
            // A failed or late load keeps the previous value.
            if let Ok(Ok(Ok(value))) = loaded {
                entries.values.insert(key.clone(), (now(), value));
            }
            entries.in_flight.remove(&key);
            drop(entries);
            let _ = done.send(true);
        });
        flight
    }

    fn hit(&self, key: &K) -> Option<(i64, V)> {
        self.lock().values.get(key).cloned()
    }

    pub async fn get(&self, key: &K) -> Result<StaleRead<V>, String> {
        if let Some((at, value)) = self.hit(key) {
            let age = ((self.options.now)() - at).max(0);
            let stale = age >= self.options.ttl_ms;
            if stale {
                self.refresh(key);
            }
            return Ok(StaleRead { value, stale, age_ms: Some(age) });
        }
        let mut flight = self.refresh(key);
        let wait = flight.wait_for(|done| *done);
        if self.options.fallback.is_some() {
            let _ = tokio::time::timeout(self.options.first_wait, wait).await;
        } else {
            let _ = wait.await;
        }
        if let Some((at, value)) = self.hit(key) {
            return Ok(StaleRead { value, stale: false, age_ms: Some(((self.options.now)() - at).max(0)) });
        }
        match &self.options.fallback {
            Some(fallback) => Ok(StaleRead { value: fallback(key), stale: true, age_ms: None }),
            None => Err("stale-cache: no value".into()),
        }
    }

    pub fn delete(&self, key: &K) {
        self.lock().values.remove(key);
    }
}
