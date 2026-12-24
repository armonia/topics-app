//! What the viewers hear about a navigation: loading, failed, back/forward.
//! `browser-nav-flight.ts` and `browser-nav-history.ts`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde_json::{json, Value};
use tokio::sync::watch;

use crate::cdp::{err, lock};
use crate::engine::{EngineResult, NavResult};

type Outcome = Option<EngineResult<NavResult>>;

struct Flight {
    serial: u64,
    url: String,
    started: Instant,
    done: watch::Receiver<Outcome>,
}

#[derive(Default)]
struct Inner {
    serial: u64,
    flights: HashMap<String, Flight>,
    failures: HashMap<String, (String, String)>,
}

pub type Publish = Arc<dyn Fn(&str, Value) + Send + Sync>;

/// One navigation per url at a time, and its outcome to every viewer.
pub struct NavFlights {
    inner: Mutex<Inner>,
    publish: Publish,
}

impl NavFlights {
    pub fn new(publish: Publish) -> Self {
        Self { inner: Mutex::default(), publish }
    }

    pub async fn run<F>(&self, id: &str, url: &str, go: F) -> EngineResult<NavResult>
    where
        F: std::future::Future<Output = EngineResult<NavResult>>,
    {
        let (tx, rx) = watch::channel(None);
        let joined = {
            let mut inner = lock(&self.inner);
            match inner.flights.get(id) {
                Some(f) if f.url == url => Err(f.done.clone()),
                _ => {
                    inner.serial += 1;
                    let serial = inner.serial;
                    inner.failures.remove(id);
                    inner.flights.insert(id.to_owned(), Flight { serial, url: url.to_owned(), started: Instant::now(), done: rx });
                    Ok(serial)
                }
            }
        };
        let serial = match joined {
            Ok(serial) => serial,
            Err(mut running) => {
                let outcome = running.wait_for(Option::is_some).await.ok().and_then(|o| o.clone());
                return outcome.unwrap_or_else(|| Err(err("Navigation failed")));
            }
        };
        (self.publish)(id, json!({ "type": "nav", "phase": "loading", "url": url, "elapsedMs": 0 }));
        let result = go.await;
        let failure = match &result {
            Ok(r) => r.error.clone(),
            Err(e) => Some(e.0.lines().next().filter(|l| !l.is_empty()).unwrap_or("Navigation failed").to_owned()),
        };
        let current = {
            let mut inner = lock(&self.inner);
            let current = inner.flights.get(id).is_some_and(|f| f.serial == serial);
            if current {
                inner.flights.remove(id);
                match &failure {
                    Some(e) => inner.failures.insert(id.to_owned(), (url.to_owned(), e.clone())),
                    None => inner.failures.remove(id),
                };
            }
            current
        };
        if let Some(error) = failure.filter(|_| current) {
            (self.publish)(id, json!({ "type": "nav", "phase": "error", "url": url, "error": error }));
        }
        let _ = tx.send(Some(result.clone()));
        result
    }

    pub fn in_flight(&self, id: &str) -> bool {
        lock(&self.inner).flights.contains_key(id)
    }

    pub fn replay(&self, id: &str) -> Option<Value> {
        let inner = lock(&self.inner);
        if let Some(f) = inner.flights.get(id) {
            return Some(json!({ "type": "nav", "phase": "loading", "url": f.url, "elapsedMs": f.started.elapsed().as_millis() as u64 }));
        }
        inner.failures.get(id).map(|(url, error)| json!({ "type": "nav", "phase": "error", "url": url, "error": error }))
    }

    pub fn note_loaded(&self, id: &str) {
        lock(&self.inner).failures.remove(id);
    }

    pub fn forget(&self, id: &str) {
        let mut inner = lock(&self.inner);
        inner.flights.remove(id);
        inner.failures.remove(id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_failure_is_published_and_replayed_until_a_load() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let flights = NavFlights::new(Arc::new(move |_, v| lock(&log).push(v)));
        let out = flights.run("c", "u", async { Ok(NavResult { url: "a".into(), title: String::new(), error: Some("boom".into()) }) }).await;
        assert_eq!(out.map(|r| r.error), Ok(Some("boom".into())));
        assert_eq!(lock(&seen).len(), 2);
        assert_eq!(flights.replay("c").map(|v| v["phase"].clone()), Some(json!("error")));
        flights.note_loaded("c");
        assert!(flights.replay("c").is_none());
    }
}
