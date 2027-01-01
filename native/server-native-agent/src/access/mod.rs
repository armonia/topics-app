//! Credentials, the API's address, the model catalog and the plan's windows.
//!
//! The pieces are instances so tests can give them a fake world. The free
//! functions of the public surface work on the one the host [`install`]s.

pub mod auth;
pub mod base_url;
pub mod cli_user_agent;
mod env;
pub mod login_source;
pub mod model_catalog;
pub mod usage_window;

use std::sync::{Arc, OnceLock};

pub use auth::{Auth, AuthError};
pub use env::Env;
pub(crate) use env::{pretty, truthy};

use crate::ports::{AtomicFiles, ClaudeModels, ProviderHolds, SecurityCli, SessionHost};

/// What the host gives this part of the crate.
pub struct AccessPorts {
    pub files: Arc<dyn AtomicFiles>,
    pub security: Arc<dyn SecurityCli>,
    pub holds: Arc<dyn ProviderHolds>,
    pub models: Arc<dyn ClaudeModels>,
}

pub struct Access {
    pub env: Env,
    pub auth: Auth,
    pub usage: usage_window::UsageWindows,
    pub catalog: model_catalog::ModelCatalog,
    pub user_agent: Arc<cli_user_agent::CliUserAgent>,
}

impl Access {
    pub fn new(env: Env, ports: AccessPorts) -> Self {
        let user_agent = Arc::new(cli_user_agent::CliUserAgent::under(env.home()));
        let auth = Auth::new(env.clone(), user_agent.clone(), ports.files, ports.security);
        let usage = usage_window::UsageWindows::new(&env, ports.holds);
        let catalog = model_catalog::ModelCatalog::new(env.clone(), ports.models, auth.clone(), user_agent.clone());
        Self { env, auth, usage, catalog, user_agent }
    }

    /// The model a turn really runs on, from the one asked for.
    pub fn served_model(&self, asked: Option<String>, host: &dyn SessionHost, configured: Option<&str>) -> String {
        let requested = asked
            .filter(|m| !m.is_empty())
            .or_else(|| host.resolve_claude_model())
            .or_else(|| configured.map(str::to_owned))
            .unwrap_or_else(|| self.catalog.newest_claude_id("sonnet"));
        self.catalog.served_model_id(&host.native_model_id(&requested), None, None)
    }
}

static INSTALLED: OnceLock<Access> = OnceLock::new();

/// Once, at boot. A second call is ignored.
pub fn install(ports: AccessPorts) -> &'static Access {
    INSTALLED.get_or_init(|| Access::new(Env::process(), ports))
}

pub fn installed() -> Option<&'static Access> {
    INSTALLED.get()
}

/// `Ok(None)` is "not connected" (also before [`install`]).
pub async fn get_access_token() -> Result<Option<String>, AuthError> {
    match installed() {
        Some(access) => access.auth.access_token().await,
        None => Ok(None),
    }
}

pub async fn recover_after_401(stale: &str) -> Result<Option<String>, AuthError> {
    match installed() {
        Some(access) => access.auth.recover_after_401(stale).await,
        None => Ok(None),
    }
}

pub fn anthropic_messages_url() -> String {
    base_url::messages_url(&Env::process())
}

/// The family itself before [`install`].
pub fn newest_claude_id(family: &str) -> String {
    installed().map_or_else(|| family.to_string(), |a| a.catalog.newest_claude_id(family))
}
