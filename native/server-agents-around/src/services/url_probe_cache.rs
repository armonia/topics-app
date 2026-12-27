//! Server-side probe of the `output_url` of tasks in review
//! (`server/services/url-probe-cache.ts`).

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const CACHE_TTL_MS: u64 = 5 * 60 * 1_000;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum UrlProbeStatus {
    Live,
    Dead,
}

#[derive(Debug, Clone, PartialEq)]
pub struct UrlProbeResult {
    pub status: UrlProbeStatus,
    pub checked_at_ms: u64,
}

/// `Ok(true)` for a 2xx or 3xx answer.
pub trait ProbeFetch {
    fn probe(&self, url: &str, timeout: Duration) -> Result<bool, String>;
}

/// A HEAD that follows redirects.
pub struct HeadProbe;

impl ProbeFetch for HeadProbe {
    fn probe(&self, url: &str, timeout: Duration) -> Result<bool, String> {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(timeout))
            .max_redirects(20)
            .http_status_as_error(false)
            .build()
            .into();
        Ok(agent.head(url).call().is_ok_and(|r| (200..400).contains(&r.status().as_u16())))
    }
}

/// In-process cache: one per server.
#[derive(Default)]
pub struct UrlProbeCache {
    entries: Mutex<HashMap<String, UrlProbeResult>>,
}

impl UrlProbeCache {
    fn entries(&self) -> std::sync::MutexGuard<'_, HashMap<String, UrlProbeResult>> {
        self.entries.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// `now_ms` is the clock of the caller (`Date.now()`).
    pub fn probe_url(&self, url: &str, now_ms: u64, fetch: &dyn ProbeFetch) -> Result<UrlProbeResult, String> {
        if let Some(hit) = self.entries().get(url).filter(|e| now_ms.saturating_sub(e.checked_at_ms) < CACHE_TTL_MS) {
            return Ok(hit.clone());
        }
        let live = fetch.probe(url, PROBE_TIMEOUT)?;
        let status = if live { UrlProbeStatus::Live } else { UrlProbeStatus::Dead };
        let result = UrlProbeResult { status, checked_at_ms: now_ms };
        self.entries().insert(url.to_owned(), result.clone());
        Ok(result)
    }

    pub fn invalidate(&self, url: &str) {
        self.entries().remove(url);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    struct Counting(Cell<u32>, bool);
    impl ProbeFetch for Counting {
        fn probe(&self, _: &str, _: Duration) -> Result<bool, String> {
            self.0.set(self.0.get() + 1);
            Ok(self.1)
        }
    }

    #[test]
    fn five_minutes_of_cache() {
        let cache = UrlProbeCache::default();
        let fetch = Counting(Cell::new(0), false);
        assert_eq!(cache.probe_url("u", 0, &fetch).map(|r| r.status), Ok(UrlProbeStatus::Dead));
        cache.probe_url("u", CACHE_TTL_MS - 1, &fetch).ok();
        assert_eq!(fetch.0.get(), 1);
        cache.probe_url("u", CACHE_TTL_MS, &fetch).ok();
        cache.invalidate("u");
        cache.probe_url("u", CACHE_TTL_MS, &fetch).ok();
        assert_eq!(fetch.0.get(), 3);
    }

    #[test]
    fn a_real_head_to_a_closed_port_is_dead() {
        assert_eq!(HeadProbe.probe("http://127.0.0.1:1/", Duration::from_millis(500)), Ok(false));
    }
}
