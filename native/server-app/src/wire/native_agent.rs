//! `native/server-native-agent` in the server without Bun: the agent's services,
//! the "topics" provider and the permissions screen.
//!
//! In the registry: `NativeAgent` (provider, shared checkout locks, running
//! commands, provider hold), `Access`, `McpFleet` and `McpOAuth`. It asks for
//! `AiBridgeClient` (Claude Code area), `TurnSteer` and `StrayAnswers` (chat),
//! and the `ProviderHolds` that `wire/providers.rs` puts there.
//!
//! `/api/agent-permissions*` is answered by `server-agents` and mounted HERE:
//! whoever wires the rest of that crate must not register these two again.
//!
//! `subagents.rs` puts `NativeSubagents` there at start, over the runtime of
//! `server-subagents`.

use std::sync::{Arc, Weak};

use axum::extract::Request as Asked;
use axum::http::{header, HeaderName};
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use topics_server_agents::{Env, Request, Routes};
use topics_server_chat::api::{StrayAnswers, TurnSteer};
use topics_server_claude_code::bridge::client::AiBridgeClient;
use topics_server_core::{worktree_birth, Ctx, Reply, Role};
use topics_server_native_agent::access::Access;
use topics_server_metering::machine::job_quota::JobQuota;
use topics_server_native_agent::host::adapter::Contract;
use topics_server_native_agent::host::{NativeAgent, Neighbours};
use topics_server_native_agent::mcp::{McpFleet, McpOAuth};
use topics_server_native_agent::session::host_binary::{turn_host_binary, Lookup};
use topics_server_native_agent::session::ProviderConfig as NativeConfig;
use topics_server_providers::api::Provider;
use topics_server_providers::registry::config::ProviderConfig;
use topics_server_shared::server::provider_hold::ProviderHolds;

use crate::App;

mod subagents;
pub(super) use subagents::MovingChildren;

/// Weak: the registry holds the agent, which must not hold the app back.
struct Around(Weak<App>);

impl Around {
    fn find<T: std::any::Any + Send + Sync>(&self) -> Option<Arc<T>> {
        self.0.upgrade()?.services.find::<T>()
    }
}

impl Neighbours for Around {
    fn broker(&self) -> Option<AiBridgeClient> {
        self.find::<AiBridgeClient>().map(|s| (*s).clone())
    }
    fn steer(&self) -> Option<TurnSteer> {
        self.find::<TurnSteer>().map(|s| (*s).clone())
    }
    fn stray_answers(&self) -> Option<StrayAnswers> {
        self.find::<StrayAnswers>().map(|s| (*s).clone())
    }
    fn provider_holds(&self) -> Option<Arc<ProviderHolds>> {
        self.find::<ProviderHolds>()
    }
    fn build_env(&self, session_key: &str) -> Vec<(String, String)> {
        let (Some(app), Some(quota)) = (self.0.upgrade(), self.find::<JobQuota>()) else { return Vec::new() };
        let mut env = Vec::new();
        let asked = app.ctx.db.read_blocking(|db| {
            quota.share_cargo(db, session_key, &mut env);
            Ok(())
        });
        if let Err(error) = asked {
            eprintln!("[native-agent] what {session_key} builds with was not read: {error}");
        }
        env
    }
}

pub fn install(app: &Arc<App>) {
    let agent = NativeAgent::new(app.ctx.db.clone(), app.root.clone(), app.port, Arc::new(Around(Arc::downgrade(app))));
    app.services.put::<Access>(agent.access.clone());
    app.services.put::<McpFleet>(Arc::new(agent.fleet.clone()));
    app.services.put::<McpOAuth>(Arc::new(agent.oauth()));
    app.services.put(agent);
    app.services.put(Arc::new(MovingChildren::default()));
}

/// The engine of `app` on an environment of the test's own: its account and its API.
#[cfg(test)]
pub(super) fn agent_on(app: &Arc<App>, env: topics_server_native_agent::access::Env) -> Arc<NativeAgent> {
    NativeAgent::with_env(app.ctx.db.clone(), app.root.clone(), app.port, Arc::new(Around(Arc::downgrade(app))), env)
}

async fn permissions(routes: Arc<Routes>, ctx: Ctx, req: Asked) -> Response {
    let guest = ctx.caller.role == Some(Role::Guest);
    let (parts, _) = req.into_parts();
    // Files and SQLite: off the threads that move bytes.
    let answered = tokio::task::spawn_blocking(move || {
        let said = |name: HeaderName| parts.headers.get(name).and_then(|v| v.to_str().ok());
        routes.answer(&Request {
            method: parts.method.as_str(),
            path: parts.uri.path(),
            query: parts.uri.query(),
            authorization: said(header::AUTHORIZATION),
            daemon_token: said(HeaderName::from_static("x-daemon-token")),
            guest,
            user_agent: said(header::USER_AGENT),
            body: &[],
            links: &[],
        })
    })
    .await;
    match answered {
        Ok(Some(reply)) => reply,
        // Where Bun throws.
        _ => Reply::error(500, "Internal Server Error"),
    }
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let routes = Arc::new(Routes::new(Env::from_process(app.root.clone())));
    ["/api/agent-permissions", "/api/agent-permissions/stopped"].into_iter().fold(Router::new(), |router, path| {
        let routes = routes.clone();
        router.route(path, get(move |ctx: Ctx, req: Asked| permissions(routes, ctx, req)))
    })
}

/// `bootTurnHost`. The eviction of idle sessions, the keep-alive and the MCP
/// warm-up belong to the provider and start with it, as in Bun.
pub fn start(app: &Arc<App>) {
    // Worktrees are born through the turn host too: the same lookup as the turns.
    let env = std::env::vars().collect();
    worktree_birth::set_turn_host(Some(turn_host_binary(&env, &Lookup::here(app.root.clone())).into()));
    if let Some(agent) = app.services.find::<NativeAgent>() {
        agent.boot_turn_host();
    }
    subagents::start(app);
}

/// The sub-agents still `running` after the restart, once the boot's resume has
/// had its say (`survivingTurnsAdopted` then `adoptNativeChildrenAtBoot`).
pub(crate) fn adopt_children(app: &Arc<App>) {
    subagents::adopt_children(app);
}

/// What `wire/providers.rs` asks when it builds one of this area's providers.
pub(crate) fn build_provider(app: &Arc<App>, config: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
    let agent = app.services.find::<NativeAgent>().ok_or("the native agent is not installed")?;
    let text = |key: &str| config.text(key).map(str::to_string).filter(|v| !v.is_empty());
    let config = NativeConfig { default_workspace: text("defaultWorkspace"), model: text("model") };
    Ok(Arc::new(Contract(agent.provider(config))))
}

#[cfg(test)]
#[path = "native_agent/tests.rs"]
mod tests;
