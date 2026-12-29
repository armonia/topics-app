//! Which browser builds a context: the one on the PC, or the one on this machine
//! (`remote_pc.rs`).

use std::sync::atomic::Ordering;
use std::sync::Arc;

use super::ChromiumEngine;
use crate::cdp::lock;
use crate::engine::EngineResult;
use crate::launch::{self, Launched};
use crate::remote_pc::needs_local_engine;
use crate::sweep;
use crate::context::now_ms;

/// No `navigator.webdriver` (`lib/headless-chromium-stealth.ts`).
const AUTOMATION_ARG: &str = "--disable-blink-features=AutomationControlled";

impl ChromiumEngine {
    /// `local` asks for the second engine; without a PC there is only one.
    pub(super) async fn ensure_browser(&self, local: bool) -> EngineResult<Arc<Launched>> {
        let second = local && self.cfg.remote_pc.is_some();
        let mut slot = if second { self.local_browser.lock().await } else { self.browser.lock().await };
        if let Some(b) = slot.as_ref().filter(|b| b.is_connected()) {
            return Ok(b.clone());
        }
        if let Some(dead) = slot.take() {
            dead.close().await;
        }
        let on_pc = match self.cfg.remote_pc.as_ref().filter(|_| !second) {
            Some(pc) => pc.connect(&["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", AUTOMATION_ARG]).await,
            None => None,
        };
        let browser = match on_pc {
            Some((connection, holder)) => Launched::remote(connection, holder),
            None => self.launch_here(second).await?,
        };
        self.watch_downloads(&browser.connection);
        lock(&self.inner).last_activity = now_ms();
        self.launched.store(true, Ordering::SeqCst);
        *slot = Some(browser.clone());
        drop(slot);
        // A fresh process starts in the normal band whatever the previous one was.
        if !second {
            self.qos.reset();
            self.refresh_background_priority("launch");
        }
        Ok(browser)
    }

    async fn launch_here(&self, second: bool) -> EngineResult<Arc<Launched>> {
        let path = launch::chromium_path(self.cfg.chromium_path.as_deref())?;
        let mark = sweep::mark_arg(sweep::Role::Agent, std::process::id());
        // The second engine has no port of its own: the first one holds it.
        let args = |port: u16| {
            let mut args = vec![mark.clone(), AUTOMATION_ARG.to_owned()];
            if !second {
                args.push(format!("--remote-debugging-port={port}"));
            }
            args
        };
        match Launched::start(&path, &args(self.cfg.cdp_port)).await {
            Ok(b) => Ok(b),
            // Without the pipe a busy port is fatal: take any free one.
            Err(_) if cfg!(windows) => Launched::start(&path, &args(0)).await,
            Err(e) => Err(e),
        }
    }

    /// Before a context is created: an address the PC cannot reach picks this machine.
    pub(super) fn expect(&self, id: &str, url: &str) {
        if self.cfg.remote_pc.as_ref().is_some_and(|pc| needs_local_engine(url, &pc.exposed)) {
            lock(&self.inner).local.insert(id.to_owned());
        }
    }

    /// A loopback address moves its context to the engine on this machine, where
    /// it is rebuilt. True when there was a page to rebuild.
    pub(super) async fn move_to_local(&self, id: &str, url: &str) -> bool {
        let Some(pc) = &self.cfg.remote_pc else { return false };
        if !needs_local_engine(url, &pc.exposed) || !lock(&self.inner).local.insert(id.to_owned()) {
            return false;
        }
        // A creation still in flight finishes on the PC: wait for it first.
        let gate = self.creation_lock(id).await;
        let _held = gate.lock().await;
        let open = self.get(id).is_some_and(|c| !c.is_sidecar());
        if open {
            self.destroy(id).await;
        }
        open
    }
}
