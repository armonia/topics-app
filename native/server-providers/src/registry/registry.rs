//! The registry of `index.ts`: every configured provider, the default one and
//! the probes that ask each of them.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

use crate::api::Provider;

use super::config::ProviderConfig;
use super::ports::{ProviderFactory, ProviderHolds, RegistrySettings};

/// The order of the fallback default among the providers known by name.
const PREFERENCE_ORDER: [&str; 5] = ["claude-code", "codex", "muse", "claude", "openai"];

/// Where a provider stands in that order; anything unlisted ranks after.
pub fn provider_preference_rank(name: &str) -> usize {
    PREFERENCE_ORDER.iter().position(|p| *p == name).unwrap_or(PREFERENCE_ORDER.len())
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedProvider {
    pub name: String,
    pub connected: bool,
    pub capabilities: Vec<crate::api::Capability>,
    pub is_default: bool,
}

#[derive(Default)]
struct State {
    /// In registration order, as a `Map`.
    providers: Vec<(String, Arc<dyn Provider>)>,
    default: Option<String>,
}

type Listener = Box<dyn Fn(&str) + Send + Sync>;

pub struct Registry {
    state: Mutex<State>,
    removed: Mutex<Vec<Listener>>,
    pub(crate) factory: Arc<dyn ProviderFactory>,
    settings: Arc<dyn RegistrySettings>,
    holds: Arc<dyn ProviderHolds>,
    /// Registrations of the boot still running, and who waits for them.
    booting: Mutex<usize>,
    booted: Condvar,
}

/// One registration of the boot: over when this is dropped, a panic included.
pub(crate) struct Booting(Arc<Registry>);

impl Drop for Booting {
    fn drop(&mut self) {
        *self.0.booting.lock().unwrap_or_else(|p| p.into_inner()) -= 1;
        self.0.booted.notify_all();
    }
}

impl Registry {
    pub fn new(factory: Arc<dyn ProviderFactory>, settings: Arc<dyn RegistrySettings>, holds: Arc<dyn ProviderHolds>) -> Self {
        Self { state: Mutex::default(), removed: Mutex::default(), factory, settings, holds, booting: Mutex::default(), booted: Condvar::new() }
    }

    pub(crate) fn begin_boot(self: &Arc<Self>) -> Booting {
        *self.booting.lock().unwrap_or_else(|p| p.into_inner()) += 1;
        Booting(self.clone())
    }

    /// Blocks until the providers of the boot are registered: before that a chat on one of them is
    /// refused as if it were not configured. At once when none is being registered; `false` when
    /// `at_most` went by.
    pub fn wait_booted(&self, at_most: Duration) -> bool {
        let booting = self.booting.lock().unwrap_or_else(|p| p.into_inner());
        let (_booting, waited) = self.booted.wait_timeout_while(booting, at_most, |left| *left > 0).unwrap_or_else(|p| p.into_inner());
        !waited.timed_out()
    }

    /// `attempt`, asked once more after the boot when it fails: an engine that
    /// is still being registered is not yet an engine this machine cannot serve.
    /// Blocks while a boot is at work.
    pub fn retry_after_boot<T, E>(&self, at_most: Duration, mut attempt: impl FnMut() -> Result<T, E>) -> Result<T, E> {
        attempt().or_else(|_| {
            self.wait_booted(at_most);
            attempt()
        })
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Called with the name of every provider replaced or removed.
    pub fn on_invalidate(&self, listener: impl Fn(&str) + Send + Sync + 'static) {
        self.removed.lock().unwrap_or_else(|p| p.into_inner()).push(Box::new(listener));
    }

    pub(crate) fn invalidate(&self, name: &str) {
        for listener in self.removed.lock().unwrap_or_else(|p| p.into_inner()).iter() {
            listener(name);
        }
    }

    pub(crate) fn entries(&self) -> Vec<(String, Arc<dyn Provider>)> {
        self.lock().providers.clone()
    }

    pub(crate) fn has(&self, name: &str) -> bool {
        self.lock().providers.iter().any(|(n, _)| n == name)
    }

    pub(crate) fn find(&self, name: &str) -> Option<Arc<dyn Provider>> {
        self.lock().providers.iter().find(|(n, _)| n == name).map(|(_, p)| p.clone())
    }

    /// `Map.set`: a key already there keeps its place.
    pub(crate) fn set(&self, name: &str, provider: Arc<dyn Provider>) {
        let mut state = self.lock();
        match state.providers.iter_mut().find(|(n, _)| n == name) {
            Some(entry) => entry.1 = provider,
            None => state.providers.push((name.to_string(), provider)),
        }
    }

    pub(crate) fn delete(&self, name: &str) -> Option<Arc<dyn Provider>> {
        let mut state = self.lock();
        let at = state.providers.iter().position(|(n, _)| n == name)?;
        Some(state.providers.remove(at).1)
    }

    pub(crate) fn default_is_unset(&self) -> bool {
        self.lock().default.as_deref().is_none_or(str::is_empty)
    }

    pub(crate) fn assign_default(&self, name: &str) {
        self.lock().default = Some(name.to_string());
    }

    pub(crate) fn create(&self, config: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
        if !config.is_known() {
            let kind = config.0.get("type").and_then(serde_json::Value::as_str).unwrap_or("undefined");
            return Err(format!("Unknown provider type: {kind}"));
        }
        self.factory.create(config)
    }

    fn available(&self) -> String {
        self.lock().providers.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>().join(", ")
    }

    /// `getProvider`: the provider must exist.
    pub fn get(&self, name: Option<&str>) -> Result<Arc<dyn Provider>, String> {
        let key = name.map(str::to_string).or_else(|| self.default_name()).filter(|k| !k.is_empty());
        let Some(key) = key else { return Err("No provider specified and no default set. Call initProviders() first.".into()) };
        self.find(&key).ok_or_else(|| format!("Provider \"{key}\" not found. Available: {}", self.available()))
    }

    /// `tryGetProvider`: ask, and cope with no.
    pub fn try_get(&self, name: Option<&str>) -> Option<Arc<dyn Provider>> {
        let key = name.map(str::to_string).or_else(|| self.default_name()).filter(|k| !k.is_empty())?;
        self.find(&key)
    }

    pub fn default_provider(&self) -> Result<Arc<dyn Provider>, String> {
        self.get(self.default_name().as_deref())
    }

    fn usable(&self, name: &str) -> bool {
        self.find(name).is_some_and(|p| p.connected()) && !self.holds.is_held(name)
    }

    fn ai_provider(&self) -> Option<String> {
        self.settings.ai_provider().map(|p| p.to_lowercase())
    }

    /// The stored default, unless it is under a hold and nobody asked for it by name.
    pub fn default_name(&self) -> Option<String> {
        let stored = self.lock().default.clone();
        let Some(name) = stored.as_deref().filter(|n| !n.is_empty() && self.holds.is_held(n)) else { return stored };
        if self.ai_provider().as_deref() == Some(name) {
            return stored;
        }
        let mut ranked: Vec<String> = self.entries().into_iter().map(|(n, _)| n).collect();
        ranked.sort_by_key(|n| provider_preference_rank(n));
        ranked.into_iter().find(|n| self.usable(n)).or(stored)
    }

    pub fn set_default(&self, name: &str) -> Result<(), String> {
        if !self.has(name) {
            return Err(format!("Provider \"{name}\" not registered"));
        }
        self.assign_default(name);
        Ok(())
    }

    /// Picks the default again from what is connected now. True when it changed.
    pub fn recompute_default(&self) -> bool {
        let previous = self.lock().default.clone();
        if let Some(explicit) = self.ai_provider().filter(|e| !e.is_empty() && self.has(e)) {
            let changed = previous.as_deref() != Some(&explicit);
            self.assign_default(&explicit);
            return changed;
        }
        let entries = self.entries();
        if entries.is_empty() {
            return false;
        }
        if previous.as_deref().and_then(|d| self.find(d)).is_some_and(|p| p.connected()) {
            return false;
        }
        // The runtime somebody chose comes before the order of the known.
        let runtime = self.settings.agent_runtime();
        let wanted = matches!(runtime.as_str(), "jcode" | "topics").then_some(runtime).filter(|w| self.usable(w));
        let preferred = || PREFERENCE_ORDER.iter().find(|n| self.usable(n)).map(|n| n.to_string());
        let unknown = || entries.iter().map(|(n, _)| n).find(|n| self.usable(n) && !PREFERENCE_ORDER.contains(&n.as_str())).cloned();
        let chosen = wanted.or_else(preferred).or_else(unknown);
        let next = chosen.or_else(|| previous.clone()).or_else(|| entries.first().map(|(n, _)| n.clone()));
        self.lock().default = next.clone();
        next != previous
    }

    pub fn list(&self) -> Vec<ListedProvider> {
        let default = self.lock().default.clone();
        self.entries()
            .into_iter()
            .map(|(name, p)| ListedProvider {
                connected: p.connected(),
                capabilities: p.capabilities().to_vec(),
                is_default: default.as_deref() == Some(&name),
                name,
            })
            .collect()
    }

    /// `registeredProviders()`.
    pub fn registered(&self) -> Vec<Arc<dyn Provider>> {
        self.entries().into_iter().map(|(_, p)| p).collect()
    }

    /// Stops a provider that left the registry, without waiting for it.
    pub(crate) fn retire(provider: Arc<dyn Provider>) {
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move { provider.stop().await });
        }
    }

    /// Registers and starts a provider at runtime. Deduplicates on the name.
    pub fn register(&self, config: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
        if let Some(existing) = self.delete(&config.provider_name()) {
            Self::retire(existing);
        }
        let provider = self.create(config)?;
        provider.start();
        let name = provider.name().to_string();
        self.set(&name, provider.clone());
        self.invalidate(&name);
        Ok(provider)
    }

    /// New API credentials for future requests.
    pub fn configure_direct(&self, config: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
        let Some(existing) = self.find(config.kind()) else {
            let provider = self.register(config)?;
            self.recompute_default();
            return Ok(provider);
        };
        self.factory.update(&existing, config)?;
        self.invalidate(config.kind());
        self.recompute_default();
        Ok(existing)
    }

    pub fn remove(&self, name: &str) {
        let Some(provider) = self.delete(name) else { return };
        Self::retire(provider);
        {
            let mut state = self.lock();
            if state.default.as_deref() == Some(name) {
                state.default = state.providers.first().map(|(n, _)| n.clone());
            }
        }
        self.invalidate(name);
    }

    /// Stops every provider and waits for their children, at most `grace`.
    pub async fn stop_all(&self, grace: Duration) {
        let stops: Vec<_> = self.registered().into_iter().map(|p| tokio::spawn(async move { p.stop().await })).collect();
        // One turn of the scheduler first: an aborted turn writes its notice.
        tokio::task::yield_now().await;
        let _ = tokio::time::timeout(grace, async {
            for stop in stops {
                let _ = stop.await;
            }
        })
        .await;
    }

    /// The provider running this session's turn, else the first that owns it.
    pub fn session_owner(&self, session_key: &str) -> Option<Arc<dyn Provider>> {
        let mut first = None;
        for provider in self.registered() {
            let probe = catch_unwind(AssertUnwindSafe(|| match provider.owns_session(session_key) {
                Some(true) => Some(provider.is_turn_process_alive(session_key) == Some(true)),
                _ => None,
            }));
            match probe {
                Err(_) => return None,
                Ok(Some(true)) => return Some(provider),
                Ok(Some(false)) => {
                    first.get_or_insert(provider);
                }
                Ok(None) => {}
            }
        }
        first
    }

    /// Alive, dead, or `None`: nobody can tell.
    pub fn turn_alive(&self, session_key: &str) -> Option<bool> {
        let mut answer = None;
        for provider in self.registered() {
            let probe = catch_unwind(AssertUnwindSafe(|| match provider.owns_session(session_key) {
                Some(true) => provider.is_turn_process_alive(session_key),
                _ => None,
            }));
            match probe {
                Err(_) => return None,
                Ok(Some(true)) => return Some(true),
                Ok(alive) => answer = answer.or(alive),
            }
        }
        answer
    }

    /// What the stale-stream sweeper asks: `None` is treated as dead there.
    pub fn child_alive_for_sweep(&self, session_key: &str) -> Option<bool> {
        self.turn_alive(session_key)
    }

    pub async fn session_has_pending_send(&self, session_key: &str) -> bool {
        for provider in self.registered() {
            if provider.has_pending_send(session_key).await {
                return true;
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Nothing;

    impl ProviderFactory for Nothing {
        fn create(&self, _: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
            Err("no provider".into())
        }
        fn update(&self, _: &Arc<dyn Provider>, _: &ProviderConfig) -> Result<(), String> {
            Ok(())
        }
    }

    impl RegistrySettings for Nothing {
        fn ai_provider(&self) -> Option<String> {
            None
        }
        fn agent_runtime(&self) -> String {
            "cli".into()
        }
    }

    impl ProviderHolds for Nothing {
        fn is_held(&self, _: &str) -> bool {
            false
        }
    }

    #[test]
    fn what_fails_during_the_boot_is_asked_again_after_it() {
        let registry = Arc::new(Registry::new(Arc::new(Nothing), Arc::new(Nothing), Arc::new(Nothing)));
        let booting = registry.begin_boot();
        let ready = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let registered = ready.clone();
        let boot = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            registered.store(true, std::sync::atomic::Ordering::SeqCst);
            drop(booting);
        });
        let asked = registry.retry_after_boot(Duration::from_secs(30), || if ready.load(std::sync::atomic::Ordering::SeqCst) { Ok(()) } else { Err("not yet") });
        assert_eq!(asked, Ok(()));
        boot.join().unwrap();

        // With no boot at work the refusal stands.
        assert_eq!(registry.retry_after_boot(Duration::from_secs(30), || Err::<(), _>("never")), Err("never"));
    }

    #[test]
    fn a_resume_waits_for_the_registrations_of_the_boot() {
        let registry = Arc::new(Registry::new(Arc::new(Nothing), Arc::new(Nothing), Arc::new(Nothing)));
        assert!(registry.wait_booted(Duration::ZERO), "nothing is being registered");

        let (first, second) = (registry.begin_boot(), registry.begin_boot());
        drop(first);
        assert!(!registry.wait_booted(Duration::from_millis(20)), "one is still at work");

        // A registration that panics is over too.
        let failing = std::thread::spawn(move || {
            let _booting = second;
            std::thread::sleep(Duration::from_millis(50));
            panic!("a broken adapter");
        });
        assert!(registry.wait_booted(Duration::from_secs(30)));
        assert!(failing.join().is_err());
    }
}
