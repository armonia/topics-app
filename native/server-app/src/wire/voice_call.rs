//! `native/server-voice-call` in the server without Bun: the phone calls, and the
//! voice routes of `server/routes/voice.ts` (dictation, speech, voice intent).
//!
//! `POST /api/stt/vuota` is not here: `server-agents` answers it.
//!
//! Nothing runs at boot, as in Bun: a call starts when a channel opens the
//! bridge, and only with `GEMINI_API_KEY`; every paid route needs its key.

mod bridge;
mod http;
mod routes;
mod stt;
#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex, MutexGuard};

use axum::Router;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_core::Ctx;
use topics_server_providers::api::Provider;
use topics_server_providers::registry::Registry;
use topics_server_providers::{ChatMessage, ChatRole, CompletionOptions};
use topics_server_voice_call::fillers::FillerGuard;
use topics_server_voice_call::memory::CallMemory;

use crate::App;

type Env = Arc<dyn Fn() -> HashMap<String, String> + Send + Sync>;

/// The provider that thinks for the voice (`tryGetProvider(..).complete` in Bun):
/// the providers' registry, asked when a call starts. A [`BrainPort`] put in the
/// services replaces it. With no provider Gemini thinks alone, as in Bun.
pub trait Brain: Send + Sync {
    fn available(&self, provider: &str) -> bool;
    fn complete(&self, provider: String, system: String, user: String, options: serde_json::Value) -> http::Boxed<Result<String, String>>;
}

pub struct BrainPort(pub Arc<dyn Brain>);

struct RegistryBrain(Arc<Registry>);

/// `tryGetProvider`: an unset name is the default provider.
fn named(registry: &Registry, provider: &str) -> Option<Arc<dyn Provider>> {
    registry.try_get(Some(provider).filter(|p| !p.is_empty()))
}

impl Brain for RegistryBrain {
    fn available(&self, provider: &str) -> bool {
        named(&self.0, provider).is_some()
    }

    fn complete(&self, provider: String, system: String, user: String, options: serde_json::Value) -> http::Boxed<Result<String, String>> {
        let found = named(&self.0, &provider);
        Box::pin(async move {
            let found = found.ok_or("no provider")?;
            complete_with(&*found, system, user, options).await
        })
    }
}

/// One turn of thought: `system` then `user`. Like Bun, only the content is read.
async fn complete_with(provider: &dyn Provider, system: String, user: String, options: serde_json::Value) -> Result<String, String> {
    let (messages, options) = request_of(system, user, options)?;
    provider.complete(messages, options).await.map(|r| r.content).map_err(|e| e.0)
}

fn request_of(system: String, user: String, options: serde_json::Value) -> Result<(Vec<ChatMessage>, CompletionOptions), String> {
    let messages = vec![ChatMessage { role: ChatRole::System, content: system }, ChatMessage { role: ChatRole::User, content: user }];
    let options = serde_json::from_value(options).map_err(|e| e.to_string())?;
    Ok((messages, options))
}

/// The brain of the next call, so a provider that comes up later is used then.
fn brain_of(app: &App) -> Option<Arc<BrainPort>> {
    app.services
        .find::<BrainPort>()
        .or_else(|| app.services.find::<Registry>().map(|r| Arc::new(BrainPort(Arc::new(RegistryBrain(r))))))
}

/// What Bun kept in the memory of this area.
pub struct VoiceCalls {
    http: Arc<dyn http::Http>,
    dialer: Arc<dyn bridge::LineDialer>,
    env: Env,
    keys: stt::KeyVerdicts,
    memory: Mutex<CallMemory>,
    filling: FillerGuard,
    /// the calls in progress: their device and how to end them
    live: Mutex<HashMap<u64, (Option<String>, bridge::Hangup)>>,
    next: AtomicU64,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl VoiceCalls {
    fn new(http: Arc<dyn http::Http>, dialer: Arc<dyn bridge::LineDialer>, env: Env) -> Self {
        Self {
            http,
            dialer,
            env,
            keys: Default::default(),
            memory: Default::default(),
            filling: Default::default(),
            live: Default::default(),
            next: Default::default(),
        }
    }

    /// `closeDeviceSockets` for the calls: the revoke of a device ends them at
    /// once. Each call also checks its own device every second, so a caller of
    /// this is only the shortcut.
    pub fn close_device(&self, device_id: &str) {
        for (device, hangup) in lock(&self.live).values() {
            if device.as_deref() == Some(device_id) {
                hangup.revoke();
            }
        }
    }
}

/// May this paired device still hold a call? The gate's rule for "owner"
/// (`native/gate/src/store.rs`): asked again while the call runs, because the
/// identity of a socket is stamped at the upgrade and never read again.
fn device_still_owner(db: &Connection, device_id: &str) -> topics_server_core::rusqlite::Result<bool> {
    let row = db
        .query_row(
            "SELECT d.person_id, p.revoked_at, d.revoked_at, (io.person_id IS NOT NULL)
               FROM devices d
               LEFT JOIN people p               ON p.id = d.person_id
               LEFT JOIN installation_owners io ON io.person_id = d.person_id AND d.access = 'full'
              WHERE d.id = ?",
            [device_id],
            |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<i64>>(1)?, r.get::<_, Option<i64>>(2)?, r.get::<_, bool>(3)?)),
        )
        .optional()?;
    Ok(matches!(row, Some((Some(person), None, None, true)) if !person.is_empty()))
}

pub fn install(app: &Arc<App>) {
    let env: Env = Arc::new(|| std::env::vars().collect());
    app.services.put(Arc::new(VoiceCalls::new(Arc::new(http::Net::default()), Arc::new(bridge::Gemini::default()), env)));
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    routes::router(app.clone())
}

pub fn start(_app: &Arc<App>) {}
