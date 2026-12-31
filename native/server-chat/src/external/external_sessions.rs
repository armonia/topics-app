//! `server/services/external-sessions.ts`: the cached census of the sessions
//! Topics did not start, and the guard the dispatcher asks.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::Serialize;
use topics_server_core::{js, paths};

use super::external_jcode_sessions::{DEFAULT_ACTIVE_MS, DEFAULT_WINDOW_MS};
use crate::ports::{ExternalSession, ScanOptions};

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    pub project_id: String,
    pub project_path: String,
    pub total: u32,
    pub active: u32,
    pub last_activity_ms: f64,
}

/// What the census reads from its owner.
pub trait CensusHost: Send + Sync {
    /// Session ids Topics owns.
    fn known_session_ids(&self) -> Result<Vec<String>, String>;
    fn candidate_paths(&self) -> Result<Vec<String>, String>;
    fn project_id(&self, path: &str) -> String;
    /// The scan of every provider (`scan_all_external_sessions`).
    fn scan(&self, opts: &ScanOptions) -> Result<Vec<ExternalSession>, String>;
    fn now_ms(&self) -> i64 {
        js::now_ms()
    }
    fn log(&self, message: &str, error: &str) {
        eprintln!("[external-sessions] {message} {error}");
    }
}

#[derive(Debug, Clone, Default)]
pub struct CensusOptions {
    /// Cache TTL. Default 10 s.
    pub ttl_ms: Option<i64>,
    pub projects_dir: PathBuf,
    pub worktree_root: PathBuf,
    pub window_ms: Option<f64>,
    pub active_ms: Option<f64>,
}

#[derive(Default)]
struct Cache {
    census: Vec<ExternalSession>,
    own: Vec<ExternalSession>,
    at: i64,
    in_flight: bool,
}

struct Inner {
    host: Box<dyn CensusHost>,
    opts: CensusOptions,
    cache: Mutex<Cache>,
}

#[derive(Clone)]
pub struct ExternalSessionsService {
    inner: Arc<Inner>,
}

fn under(cwd: &str, path: &Path) -> bool {
    !cwd.is_empty() && !path.as_os_str().is_empty() && paths::is_inside(Path::new(cwd), path)
}

impl Inner {
    fn cache(&self) -> MutexGuard<'_, Cache> {
        self.cache.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn ttl_ms(&self) -> i64 {
        self.opts.ttl_ms.unwrap_or(10_000)
    }

    fn scan(&self, t: i64, force: bool) -> Result<Vec<ExternalSession>, String> {
        let opts = ScanOptions {
            projects_dir: Some(self.opts.projects_dir.clone()),
            known_session_ids: self.host.known_session_ids()?.into_iter().collect(),
            candidate_paths: self.host.candidate_paths()?,
            worktree_root: Some(String::new()),
            window_ms: Some(self.opts.window_ms.unwrap_or(DEFAULT_WINDOW_MS)),
            active_ms: Some(self.opts.active_ms.unwrap_or(DEFAULT_ACTIVE_MS)),
            now_ms: Some(t as f64),
            // Half of its life: of two censuses on the same beat, however far apart they
            // fall, one always finds what the other has just read.
            listing_max_age: if force { Duration::ZERO } else { Duration::from_millis((self.ttl_ms() / 2).max(0) as u64) },
        };
        let mut found = self.host.scan(&opts)?;
        for session in &mut found {
            session.project_id = session.project_path.as_deref().map(|p| self.host.project_id(p));
        }
        Ok(found)
    }

    /// A failed scan keeps the previous census: never "the repo is free" by mistake.
    fn refresh_now(&self, t: i64, force: bool) {
        match self.scan(t, force) {
            Ok(found) => {
                let own = found
                    .iter()
                    .filter(|s| !(paths::is_inside(Path::new(&s.transcript_path), &self.opts.projects_dir) && under(&s.cwd, &self.opts.worktree_root)))
                    .cloned()
                    .collect();
                let mut cache = self.cache();
                cache.census = found;
                cache.own = own;
                cache.at = t;
            }
            Err(error) => self.host.log("scan failed, keeping previous census", &error),
        }
    }
}

impl ExternalSessionsService {
    pub fn new(host: Box<dyn CensusHost>, opts: CensusOptions) -> Self {
        Self { inner: Arc::new(Inner { host, opts, cache: Mutex::default() }) }
    }

    /// An expired census is served as it is while the next one is read on a
    /// thread; the first read and a forced one wait.
    fn refresh(&self, force: bool) {
        let t = self.inner.host.now_ms();
        {
            let mut cache = self.inner.cache();
            if !force && cache.at != 0 {
                if t - cache.at < self.inner.ttl_ms() || cache.in_flight {
                    return;
                }
                cache.in_flight = true;
                drop(cache);
                let inner = self.inner.clone();
                let spawned = std::thread::Builder::new().name("external-census".into()).spawn(move || {
                    // Cleared however the scan ends, or the census would freeze.
                    struct Done(Arc<Inner>);
                    impl Drop for Done {
                        fn drop(&mut self) {
                            self.0.cache().in_flight = false;
                        }
                    }
                    let done = Done(inner);
                    done.0.refresh_now(t, false);
                });
                if let Err(error) = spawned {
                    self.inner.host.log("census thread failed", &error.to_string());
                    self.inner.cache().in_flight = false;
                    self.inner.refresh_now(t, false);
                }
                return;
            }
        }
        self.inner.refresh_now(t, force);
    }

    pub fn list(&self, force: bool) -> Vec<ExternalSession> {
        self.refresh(force);
        self.inner.cache().own.clone()
    }

    pub fn by_project(&self) -> Vec<ProjectSummary> {
        let mut order: Vec<ProjectSummary> = Vec::new();
        let mut at: HashMap<String, usize> = HashMap::new();
        for s in self.list(false) {
            let (Some(id), Some(path)) = (s.project_id.filter(|i| !i.is_empty()), s.project_path.filter(|p| !p.is_empty())) else { continue };
            let i = *at.entry(id.clone()).or_insert_with(|| {
                order.push(ProjectSummary { project_id: id, project_path: path, total: 0, active: 0, last_activity_ms: s.last_activity_ms });
                order.len() - 1
            });
            if let Some(summary) = order.get_mut(i) {
                summary.total += 1;
                summary.active += u32::from(s.state == "active");
                summary.last_activity_ms = summary.last_activity_ms.max(s.last_activity_ms);
            }
        }
        order.sort_by(|a, b| b.last_activity_ms.total_cmp(&a.last_activity_ms));
        order
    }

    fn active_under(&self, sessions: Vec<ExternalSession>, path: &str) -> Vec<ExternalSession> {
        sessions.into_iter().filter(|s| s.state == "active" && under(&s.cwd, Path::new(path))).collect()
    }

    /// Active sessions at or under `path`, Topics' worktrees left out.
    pub fn active_at(&self, path: &str) -> Vec<ExternalSession> {
        // As Node's `isAbsolute`: on Windows a path with a root and no drive counts.
        if !Path::new(path).has_root() {
            return Vec::new();
        }
        self.active_under(self.list(false), path)
    }

    /// The same with the worktree root included.
    pub fn active_inside(&self, path: &str) -> Vec<ExternalSession> {
        // As Node's `isAbsolute`: on Windows a path with a root and no drive counts.
        if !Path::new(path).has_root() {
            return Vec::new();
        }
        self.refresh(false);
        let census = self.inner.cache().census.clone();
        self.active_under(census, path)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};

    use super::*;

    #[derive(Default)]
    struct Fake {
        now: AtomicI64,
        scans: AtomicUsize,
        broken: AtomicBool,
        ages: Mutex<Vec<Duration>>,
    }

    impl CensusHost for Arc<Fake> {
        fn known_session_ids(&self) -> Result<Vec<String>, String> {
            Ok(Vec::new())
        }
        fn candidate_paths(&self) -> Result<Vec<String>, String> {
            Ok(Vec::new())
        }
        fn project_id(&self, path: &str) -> String {
            path.to_string()
        }
        fn scan(&self, opts: &ScanOptions) -> Result<Vec<ExternalSession>, String> {
            self.ages.lock().unwrap().push(opts.listing_max_age);
            self.scans.fetch_add(1, Ordering::SeqCst);
            if self.broken.load(Ordering::SeqCst) {
                return Err("fs gone".into());
            }
            Ok(vec![ExternalSession {
                session_id: "s1".into(),
                cwd: "/repo".into(),
                project_path: Some("/repo".into()),
                project_id: None,
                branch: None,
                entrypoint: None,
                last_activity_ms: 1.0,
                state: "active".into(),
                transcript_path: "/t/s1.jsonl".into(),
            }])
        }
        fn now_ms(&self) -> i64 {
            self.now.load(Ordering::SeqCst)
        }
        fn log(&self, _message: &str, _error: &str) {}
    }

    fn settle(service: &ExternalSessionsService) {
        while service.inner.cache().in_flight {
            std::thread::yield_now();
        }
    }

    #[test]
    fn the_census_is_cached_refreshed_off_the_caller_and_kept_on_failure() {
        let fake = Arc::new(Fake { now: AtomicI64::new(1000), ..Default::default() });
        let service = ExternalSessionsService::new(Box::new(fake.clone()), CensusOptions::default());
        service.list(false);
        service.list(false);
        assert_eq!(fake.scans.load(Ordering::SeqCst), 1);
        fake.broken.store(true, Ordering::SeqCst);
        fake.now.store(20_000, Ordering::SeqCst);
        assert_eq!(service.active_at("/repo").len(), 1);
        settle(&service);
        assert_eq!(fake.scans.load(Ordering::SeqCst), 2);
        assert_eq!(service.list(false).len(), 1);
    }

    #[test]
    fn only_a_forced_census_reads_every_date_by_itself() {
        let fake = Arc::new(Fake { now: AtomicI64::new(1000), ..Default::default() });
        let service = ExternalSessionsService::new(Box::new(fake.clone()), CensusOptions::default());
        service.list(false);
        service.list(true);
        assert_eq!(*fake.ages.lock().unwrap(), [Duration::from_secs(5), Duration::ZERO]);
    }

    /// The two censuses of the server over the same folder: the second asks no date again.
    #[test]
    fn a_second_census_uses_the_dates_the_first_one_read() {
        use crate::external::external_jcode_sessions::{JcodeScan, JcodeScanner};
        struct Nobody;
        impl crate::ports::SessionProjects for Nobody {
            fn owning_project(&self, _cwd: &str, _candidates: &[String]) -> Option<String> {
                None
            }
            fn project_id(&self, path: &str) -> String {
                path.to_string()
            }
            fn is_alive(&self, _pid: f64) -> bool {
                true
            }
        }
        let dir = std::env::temp_dir().join(format!("topics-two-censuses-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let write = |name: &str| std::fs::write(dir.join(name), format!(r#"{{"id":"{name}","working_dir":"/w","status":"active","last_pid":1}}"#)).unwrap();
        let ask = |age: Duration| {
            let scan = JcodeScan { sessions_dir: dir.clone(), now_ms: js::now_ms() as f64, listing_max_age: age, ..Default::default() };
            JcodeScanner::default().scan(&scan, &Nobody).len()
        };
        write("one.json");
        let shared = Duration::from_secs(60);
        assert_eq!(ask(shared), 1);
        write("two.json");
        assert_eq!(ask(shared), 1, "read again");
        assert_eq!(ask(Duration::ZERO), 2);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
