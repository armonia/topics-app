//! What the rest of the server asks of this crate at run time: whether remote
//! access is on (`ctx.relayConfig` and `ctx.relayConnected` of
//! `server/boot/relay.ts`) and the phone test tool (`server/mcp/phone-tools.ts`).

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use serde_json::Value;

use crate::client::RelayClient;
use crate::config::RelayConfig;
use crate::phone::{self, Action, Params, RealPhoneEnv};

/// The configuration as the licence grants it, and the client once it runs.
pub struct RelayService {
    config: RelayConfig,
    /// Whether the licence grants remote access now.
    granted: Box<dyn Fn() -> bool + Send + Sync>,
    client: OnceLock<Arc<RelayClient>>,
}

impl RelayService {
    pub fn new(config: RelayConfig, granted: impl Fn() -> bool + Send + Sync + 'static) -> Self {
        RelayService { config, granted: Box::new(granted), client: OnceLock::new() }
    }

    /// The relay address as configured, whatever the licence says.
    pub fn configured_url(&self) -> Option<&str> {
        self.config.base_url.as_deref()
    }

    /// `None` is "relay not configured" for every caller: no address, or no licence for it.
    pub fn base_url(&self) -> Option<&str> {
        self.configured_url().filter(|_| (self.granted)())
    }

    pub fn installation_id(&self) -> &str {
        &self.config.installation_id
    }

    pub fn relay_id(&self) -> &str {
        &self.config.relay_id
    }

    /// The thread is open and the relay confirmed it.
    pub fn connected(&self) -> bool {
        self.client.get().is_some_and(|c| c.connected())
    }

    /// The one client of this process; a second one is ignored.
    pub fn attach(&self, client: Arc<RelayClient>) {
        let _ = self.client.set(client);
    }
}

/// `phone_test`, for the MCP fleet.
pub struct PhoneTool {
    base: PathBuf,
    playwright: Option<String>,
}

impl PhoneTool {
    /// `base`: `APP_DATA_DIR` or `~/.topics`. `root`: the checkout whose `node_modules` holds Playwright.
    pub fn new(base: PathBuf, root: &std::path::Path) -> Self {
        let module = root.join("node_modules").join("playwright-core").join("index.js");
        PhoneTool { base, playwright: module.is_file().then(|| module.to_string_lossy().into_owned()) }
    }

    /// The request as `callPhoneTest` reads it; the answer is the text for the agent.
    pub async fn run(&self, request: Value) -> Result<String, String> {
        let text = |k: &str| request.get(k).and_then(Value::as_str).filter(|v| !v.is_empty()).map(str::to_owned);
        let Some(action) = request.get("action").and_then(Value::as_str).and_then(Action::parse) else {
            return Err("phone_test: 'action' must be one of open, screenshot, record_start, record_stop, console, close, status".to_owned());
        };
        let params = Params {
            action: Some(action),
            url: text("url"),
            device: text("device"),
            backend: text("backend").filter(|b| b != "auto"),
            seconds: request.get("seconds").and_then(Value::as_f64),
        };
        let env = RealPhoneEnv { base: self.base.clone(), playwright: self.playwright.clone() };
        // Runs external tools and waits for them.
        tokio::task::spawn_blocking(move || phone::phone_test(&env, &params).map_err(|e| e.to_string()))
            .await
            .map_err(|e| e.to_string())?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(url: Option<&str>) -> RelayConfig {
        RelayConfig { base_url: url.map(str::to_owned), installation_id: "i".into(), relay_id: "r".into() }
    }

    #[test]
    fn without_a_licence_the_relay_reads_as_not_configured() {
        let off = RelayService::new(config(Some("https://relay.example.invalid")), || false);
        assert_eq!((off.base_url(), off.configured_url().is_some(), off.connected()), (None, true, false));
        let on = RelayService::new(config(Some("https://relay.example.invalid")), || true);
        assert_eq!(on.base_url(), Some("https://relay.example.invalid"));
        assert_eq!(RelayService::new(config(None), || true).base_url(), None);
    }
}
