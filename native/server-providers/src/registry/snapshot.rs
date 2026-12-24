//! `snapshot-manager.ts`: one row per registered provider for the picker and
//! the settings, cached, probed once at a time.

use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

use serde_json::{json, Map, Value};
use tokio::sync::watch;
use topics_server_core::js::{iso_time, now_ms};

use crate::api::{Capability, Provider, ProviderStatus};

use super::ports::DeclaredWindows;
use super::registry::{provider_preference_rank, Registry};

const TTL: Duration = Duration::from_secs(5 * 60);

/// The label of the picker (`shared/provider-labels.ts`).
pub fn label_for(name: &str) -> String {
    let known = match name {
        "claude" => "Claude API",
        "claude-code" => "Claude Code",
        "codex" => "Codex",
        "openai" => "OpenAI API",
        "gemini" => "Gemini CLI",
        "jcode" => "jcode",
        "muse" => "Muse",
        "topics" => "Topics",
        _ => "",
    };
    if !known.is_empty() {
        return known.into();
    }
    let mut chars = name.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

struct Row {
    name: String,
    fetched_ms: i64,
    entry: Map<String, Value>,
}

#[derive(Default)]
struct State {
    rows: Vec<Row>,
    inflight: Vec<(String, u64, watch::Receiver<bool>)>,
    revisions: std::collections::HashMap<String, u64>,
    tasks: u64,
}

impl State {
    fn row(&mut self, name: &str) -> Option<&mut Row> {
        self.rows.iter_mut().find(|r| r.name == name)
    }

    fn set(&mut self, name: &str, fetched_ms: i64, entry: Map<String, Value>) {
        match self.row(name) {
            Some(row) => (row.fetched_ms, row.entry) = (fetched_ms, entry),
            None => self.rows.push(Row { name: name.into(), fetched_ms, entry }),
        }
    }

    fn delete(&mut self, name: &str) -> bool {
        let before = self.rows.len();
        self.rows.retain(|r| r.name != name);
        before != self.rows.len()
    }
}

type Listener = Arc<dyn Fn() + Send + Sync>;
type Probe = std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>;

pub struct SnapshotManager {
    registry: Arc<Registry>,
    windows: Arc<dyn DeclaredWindows>,
    state: Mutex<State>,
    listeners: Mutex<Vec<Listener>>,
}

fn object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

fn loading_entry(name: &str, default: Option<&str>, at_ms: i64) -> Map<String, Value> {
    object(json!({
        "name": name, "label": label_for(name), "status": "loading", "isDefault": default == Some(name),
        "models": [], "capabilities": [], "requirements": [], "fetchedAt": iso_time(at_ms),
    }))
}

fn put<T: serde::Serialize>(entry: &mut Map<String, Value>, key: &str, value: Option<T>) {
    if let Some(value) = value.and_then(|v| serde_json::to_value(v).ok()).filter(|v| !v.is_null()) {
        entry.insert(key.into(), value);
    }
}

/// Runs the probes of one provider and writes its row.
async fn probe(name: &str, default: Option<&str>, provider: &Arc<dyn Provider>) -> Map<String, Value> {
    let (diagnosis, models, ()) = tokio::join!(
        provider.try_diagnose(),
        async { provider.list_models().await.and_then(Result::ok).unwrap_or_default() },
        provider.refresh_subscription(),
    );
    let capabilities: &[Capability] = provider.capabilities();
    let is_default = default == Some(name);
    let diagnosis = match diagnosis.transpose() {
        Ok(diagnosis) => diagnosis,
        Err(error) => {
            return object(json!({
                "name": name, "label": label_for(name), "status": "error", "isDefault": is_default, "models": [],
                "capabilities": capabilities, "requirements": [], "lastError": error.0, "fetchedAt": iso_time(now_ms()),
            }))
        }
    };
    let status = match &diagnosis {
        Some(d) => d.status,
        None if provider.connected() => ProviderStatus::Ready,
        None => ProviderStatus::Unavailable,
    };
    let mut entry = object(json!({
        "name": name, "label": provider.label().unwrap_or_else(|| label_for(name)), "status": status, "isDefault": is_default,
    }));
    put(&mut entry, "binaryPath", diagnosis.as_ref().and_then(|d| d.binary_path.as_ref()));
    put(&mut entry, "version", diagnosis.as_ref().and_then(|d| d.version.as_ref()));
    put(&mut entry, "models", Some(&models));
    put(&mut entry, "capabilities", Some(capabilities));
    put(&mut entry, "defaultModel", provider.default_model());
    put(&mut entry, "fastMode", provider.fast_mode());
    put(&mut entry, "languages", provider.languages());
    put(&mut entry, "modelContextWindows", provider.declared_context_windows());
    put(&mut entry, "modelInfo", provider.model_info(&models));
    put(&mut entry, "requirements", Some(diagnosis.as_ref().map(|d| d.requirements.clone()).unwrap_or_default()));
    put(&mut entry, "lastError", diagnosis.as_ref().and_then(|d| d.last_error.as_ref()));
    put(&mut entry, "effortTier", provider.effort_tier());
    put(&mut entry, "subscription", provider.subscription());
    put(&mut entry, "fetchedAt", Some(iso_time(now_ms())));
    entry
}

/// Resolves when the probe holding the other end has finished.
async fn finished(mut done: watch::Receiver<bool>) {
    let _ = done.wait_for(|finished| *finished).await;
}

impl SnapshotManager {
    pub fn new(registry: Arc<Registry>, windows: Arc<dyn DeclaredWindows>) -> Arc<Self> {
        let manager = Arc::new(Self { registry: registry.clone(), windows, state: Mutex::default(), listeners: Mutex::default() });
        let weak: Weak<Self> = Arc::downgrade(&manager);
        registry.on_invalidate(move |name| {
            if let Some(manager) = weak.upgrade() {
                manager.invalidate(name);
            }
        });
        manager
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// The `change` event.
    pub fn on_change(&self, listener: impl Fn() + Send + Sync + 'static) {
        self.listeners.lock().unwrap_or_else(|p| p.into_inner()).push(Arc::new(listener));
    }

    fn changed(&self) {
        let listeners = self.listeners.lock().unwrap_or_else(|p| p.into_inner()).clone();
        for listener in listeners {
            listener();
        }
    }

    /// What is known now; stale and missing rows are probed in the background.
    /// Needs a tokio runtime.
    pub fn snapshot(self: &Arc<Self>) -> Value {
        let all: Vec<String> = self.registry.list().into_iter().map(|p| p.name).collect();
        let default = self.registry.default_name();
        let now = now_ms();
        let mut stale = Vec::new();
        {
            let mut state = self.lock();
            for name in &all {
                match state.row(name).map(|r| r.fetched_ms) {
                    None => {
                        state.set(name, now, loading_entry(name, default.as_deref(), now));
                        stale.push(name.clone());
                    }
                    Some(at) if now - at > TTL.as_millis() as i64 => stale.push(name.clone()),
                    Some(_) => {}
                }
            }
            state.rows.retain(|r| all.contains(&r.name));
        }
        let probes: Vec<Probe> = stale.iter().filter_map(|name| self.begin(name).1).collect();
        // The answer is read before any probe can write: the rows it shows are
        // the ones marked above.
        let snapshot = self.assemble(default.as_deref());
        for probe in probes {
            tokio::spawn(probe);
        }
        snapshot
    }

    /// Probes one provider, or every one. The row is marked at once; the future
    /// settles when the probe has. Concurrent callers share the probe.
    pub fn refresh(self: &Arc<Self>, name: Option<&str>) -> impl std::future::Future<Output = ()> + Send + 'static {
        let names = match name {
            Some(name) => vec![name.to_string()],
            None => self.registry.list().into_iter().map(|p| p.name).collect(),
        };
        let pending: Vec<_> = names
            .iter()
            .filter_map(|n| {
                let (done, probe) = self.begin(n);
                probe.map(tokio::spawn);
                done
            })
            .collect();
        async move {
            for done in pending {
                finished(done).await;
            }
        }
    }

    /// Marks the row and hands back what settles with its probe, and the probe
    /// itself when this call is the one that has to run it.
    fn begin(self: &Arc<Self>, name: &str) -> (Option<watch::Receiver<bool>>, Option<Probe>) {
        if let Some((_, _, done)) = self.lock().inflight.iter().find(|(n, _, _)| n == name) {
            return (Some(done.clone()), None);
        }
        let revision = self.lock().revisions.get(name).copied().unwrap_or(0);
        let default = self.registry.default_name();
        let Ok(provider) = self.registry.get(Some(name)) else {
            self.lock().delete(name);
            self.changed();
            return (None, None);
        };
        let (finish, done) = watch::channel(false);
        let task = {
            let mut state = self.lock();
            // A routine probe does not revoke the last verified connection.
            let (at, entry) = match state.row(name) {
                Some(row) => {
                    let mut entry = row.entry.clone();
                    let ready = entry.get("status").is_some_and(|s| s == "ready");
                    entry.insert("status".into(), Value::from(if ready { "ready" } else { "loading" }));
                    entry.insert("isDefault".into(), Value::from(default.as_deref() == Some(name)));
                    (row.fetched_ms, entry)
                }
                None => {
                    let now = now_ms();
                    (now, loading_entry(name, default.as_deref(), now))
                }
            };
            state.set(name, at, entry);
            state.tasks += 1;
            let task = state.tasks;
            state.inflight.push((name.to_string(), task, done.clone()));
            task
        };
        self.changed();
        let (manager, name) = (self.clone(), name.to_string());
        let probe: Probe = Box::pin(async move {
            let entry = probe(&name, default.as_deref(), &provider).await;
            manager.publish(&name, revision, entry);
            manager.lock().inflight.retain(|(_, t, _)| *t != task);
            let _ = finish.send(true);
        });
        (Some(done), Some(probe))
    }

    fn publish(&self, name: &str, revision: u64, entry: Map<String, Value>) {
        // A credential replacement invalidates the probe that started before it.
        if self.lock().revisions.get(name).copied().unwrap_or(0) != revision {
            return;
        }
        if self.registry.get(Some(name)).is_err() {
            self.lock().delete(name);
            self.changed();
            return;
        }
        // The assembler reads the declared windows published here.
        self.windows.publish(name, entry.get("modelContextWindows"));
        self.lock().set(name, now_ms(), entry);
        self.changed();
    }

    /// Changes fields of a cached row without probing again.
    pub fn patch(&self, name: &str, patch: Map<String, Value>) {
        {
            let mut state = self.lock();
            let Some(row) = state.row(name) else { return };
            row.entry.extend(patch);
        }
        self.changed();
    }

    pub fn invalidate(&self, name: &str) {
        let removed = {
            let mut state = self.lock();
            *state.revisions.entry(name.to_string()).or_insert(0) += 1;
            state.inflight.retain(|(n, _, _)| n != name);
            state.delete(name)
        };
        self.windows.publish(name, None);
        if removed {
            self.changed();
        }
    }

    /// The rows in the order the server prefers them.
    fn assemble(&self, default: Option<&str>) -> Value {
        let state = self.lock();
        let mut rows: Vec<&Row> = state.rows.iter().collect();
        rows.sort_by_key(|r| provider_preference_rank(&r.name));
        let providers: Vec<Value> = rows
            .into_iter()
            .map(|r| {
                let mut entry = r.entry.clone();
                entry.insert("isDefault".into(), Value::from(default == Some(r.name.as_str())));
                Value::Object(entry)
            })
            .collect();
        json!({ "providers": providers, "defaultProvider": default, "generatedAt": iso_time(now_ms()) })
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use async_trait::async_trait;

    use super::*;
    use crate::api::{ChatMessage, CompletionOptions, CompletionResult, Handler, ProviderError, SendOptions, SendOutcome};
    use crate::registry::config::ProviderConfig;
    use crate::registry::ports::{ProviderFactory, ProviderHolds, RegistrySettings};

    #[derive(Default)]
    struct Slow(Arc<AtomicUsize>);

    #[async_trait]
    impl Provider for Slow {
        fn name(&self) -> &str {
            "codex"
        }
        fn capabilities(&self) -> &[Capability] {
            &[]
        }
        fn connected(&self) -> bool {
            true
        }
        fn start(&self) {}
        async fn send_chat(&self, _: &str, _: &str, _: Handler, _: SendOptions) -> Result<SendOutcome, ProviderError> {
            Ok(SendOutcome::default())
        }
        async fn complete(&self, _: Vec<ChatMessage>, _: CompletionOptions) -> Result<CompletionResult, ProviderError> {
            Ok(CompletionResult::default())
        }
        async fn list_models(&self) -> Option<Result<Vec<String>, ProviderError>> {
            self.0.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(30)).await;
            Some(Err(ProviderError("no list".into())))
        }
    }

    struct World(Arc<AtomicUsize>);

    impl ProviderFactory for World {
        fn create(&self, _: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
            Ok(Arc::new(Slow(self.0.clone())))
        }
        fn update(&self, _: &Arc<dyn Provider>, _: &ProviderConfig) -> Result<(), String> {
            Ok(())
        }
    }
    impl RegistrySettings for World {
        fn ai_provider(&self) -> Option<String> {
            None
        }
        fn agent_runtime(&self) -> String {
            "cli".into()
        }
    }
    impl ProviderHolds for World {
        fn is_held(&self, _: &str) -> bool {
            false
        }
    }
    impl DeclaredWindows for World {
        fn publish(&self, _: &str, _: Option<&Value>) {}
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_probe_is_shared_and_an_expired_ready_row_stays_ready() {
        let probes = Arc::new(AtomicUsize::new(0));
        let world = Arc::new(World(probes.clone()));
        let registry = Arc::new(Registry::new(world.clone(), world.clone(), world.clone()));
        let manager = SnapshotManager::new(registry.clone(), world);
        registry.register(&ProviderConfig::new("codex")).unwrap();
        let (first, second) = (manager.refresh(Some("codex")), manager.refresh(Some("codex")));
        tokio::join!(first, second);
        assert_eq!(probes.load(Ordering::SeqCst), 1);
        assert_eq!(manager.snapshot()["providers"][0]["status"], "ready");

        let mut old = Map::new();
        old.insert("fetchedAt".into(), "old".into());
        manager.patch("codex", old);
        manager.lock().rows[0].fetched_ms -= TTL.as_millis() as i64 + 1;
        let stale = manager.snapshot();
        assert_eq!((stale["providers"][0]["status"].as_str(), stale["providers"][0]["fetchedAt"].as_str()), (Some("ready"), Some("old")));
        manager.refresh(Some("codex")).await;
        assert_eq!(probes.load(Ordering::SeqCst), 2);
        assert_ne!(manager.snapshot()["providers"][0]["fetchedAt"], "old");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_probe_started_before_an_invalidation_writes_nothing() {
        let world = Arc::new(World(Arc::default()));
        let registry = Arc::new(Registry::new(world.clone(), world.clone(), world.clone()));
        let manager = SnapshotManager::new(registry.clone(), world);
        registry.register(&ProviderConfig::new("codex")).unwrap();
        let old = manager.refresh(Some("codex"));
        manager.invalidate("codex");
        old.await;
        assert_eq!(manager.lock().rows.len(), 0);
    }
}
