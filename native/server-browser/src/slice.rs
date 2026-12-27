//! Where the engine plugs into the server: built from the server's [`Ctx`], one
//! per process. This is the only file that knows `topics-server-core`.
//!
//! The engine claims no route of its own: the routes and tools of the pane call
//! it through [`BrowserEngine`](crate::BrowserEngine). Nothing is launched and
//! no timer runs until the first of them asks for it, so while the pane is still
//! Bun's there is exactly one reaper and one browser, Bun's.

use std::sync::{Arc, OnceLock};

use topics_server_core::{dirs, Ctx};

use crate::remote_pc::RemotePc;
use crate::sidecar::{EngineRegistry, Sidecar};
use crate::{ChromiumEngine, EngineConfig, EngineHooks};

pub fn config(ctx: &Ctx) -> EngineConfig {
    EngineConfig::new(ctx.data_dir.clone(), dirs::app_data_dir())
}

/// The process's engine. The first caller's hooks stay; it needs a tokio runtime.
///
/// Whoever takes it takes the pane over from Bun: `/ws/browser` has to move in
/// the same step, or viewers would watch one browser while agents drive another.
pub fn engine(ctx: &Ctx, hooks: EngineHooks, remote_pc: Option<RemotePc>) -> Arc<ChromiumEngine> {
    static ENGINE: OnceLock<Arc<ChromiumEngine>> = OnceLock::new();
    ENGINE
        .get_or_init(|| {
            let engine = ChromiumEngine::new(EngineConfig { remote_pc, ..config(ctx) }, hooks);
            engine.sweep_orphans_at_boot();
            engine
        })
        .clone()
}

/// Which panes run on the user's own Chromium, and the process they share.
pub fn engine_registry() -> Arc<EngineRegistry> {
    static REGISTRY: OnceLock<Arc<EngineRegistry>> = OnceLock::new();
    REGISTRY.get_or_init(|| Arc::new(EngineRegistry::new(Sidecar::new(dirs::app_data_dir().join("chromium-sidecar"))))).clone()
}
