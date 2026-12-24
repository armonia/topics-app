//! `native/server-remote-agents` in the server without Bun: the ACP agents and
//! the Claude cloud chat provider.
//!
//! No routes and no timers: Bun serves no route from this code, and the two
//! providers arm nothing until a turn. Their registration at boot, with Bun's
//! conditions, is `wire/providers.rs` (`acp::agents` and
//! `cloud::creds::credentials_present` of the crate are what it reads). The
//! cloud NODE of the task lane (`claude-cloud/node.ts`, its heartbeat gate and
//! `POST /api/test/claude-cloud`) is not in this crate.
//!
//! In the registry: `Arc<Endpoints>` (where the cloud API answers, for the e2e
//! route) and `Arc<EngineCommands>` (the command lists the ACP agents announce,
//! for the «/» menu).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use serde_json::Value;
use topics_server_core::Ctx;
use topics_server_providers::api::Provider;
use topics_server_providers::registry::config::ProviderConfig;
use topics_server_remote_agents::adapter;
use topics_server_remote_agents::cloud::creds::Endpoints;
use topics_server_remote_agents::commands::EngineCommands;
use topics_server_remote_agents::host::{BoxFuture, Command, Deps, Host, Output};

use crate::App;

struct Server;

impl Host for Server {
    fn run(&self, command: Command) -> BoxFuture<'_, Output> {
        use topics_server_fleet::api::processes::{run_bounded, SpawnOptions};
        use topics_server_review::api::ci::{github_gate, github_lane, is_github_call};

        Box::pin(async move {
            // The wait at GitHub's door happens before the call's own timeout starts.
            if is_github_call(&command.argv) {
                if let Err(why) = github_gate().acquire(github_lane(&command.argv)).await {
                    return Output { stderr: why, ..Default::default() };
                }
            }
            let env = (!command.env.is_empty()).then(|| {
                let mut all = process_env();
                all.extend(command.env.iter().cloned());
                all
            });
            let options = SpawnOptions { cwd: command.cwd, env, timeout: command.timeout, grace: Some(Duration::from_secs(2)), ..Default::default() };
            let result = run_bounded(&command.argv, options).await;
            Output {
                code: result.exit_code.filter(|_| !result.timed_out),
                stdout: result.stdout,
                stderr: result.stderr,
                timed_out: result.timed_out,
            }
        })
    }

    fn newest_claude_id(&self, family: &str) -> String {
        topics_server_native_agent::api::newest_claude_id(family)
    }
}

/// The variables that are text: the others cannot be read by any provider.
fn process_env() -> HashMap<String, String> {
    std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect()
}

struct Services {
    deps: Deps,
    endpoints: Arc<Endpoints>,
}

pub fn install(app: &Arc<App>) {
    let commands = Arc::new(EngineCommands::default());
    let endpoints = Arc::new(Endpoints::default());
    let deps = Deps { db: app.ctx.db.clone(), env: Arc::new(process_env()), host: Arc::new(Server), commands: commands.clone() };
    app.services.put(commands);
    app.services.put(endpoints.clone());
    app.services.put(Arc::new(Services { deps, endpoints }));
}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

pub fn start(_app: &Arc<App>) {}

/// What `wire/providers.rs` asks when it builds one of this area's providers.
pub(crate) fn build_provider(app: &Arc<App>, config: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
    let services = app.services.get::<Services>();
    adapter::build(&Value::Object(config.0.clone()), services.deps.clone(), services.endpoints.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use topics_server_core::{Bun, Caller, Db, Events};

    fn app() -> Arc<App> {
        let dir = std::env::temp_dir();
        let bun = Bun::new(0, "");
        let ctx = Ctx {
            db: Db::new(None, []),
            home: dir.clone(),
            data_dir: dir.clone(),
            caller: Caller::unknown(),
            events: Events::new(bun.clone()),
            bun,
        };
        let app = Arc::new(App { ctx, root: dir, port: 0, services: Default::default() });
        install(&app);
        app
    }

    #[tokio::test]
    async fn both_kinds_are_built_under_their_names() {
        let app = app();
        let mut acp = ProviderConfig::new("acp").with("name", Some("jcode".into())).with("command", Some("/nonexistent/jcode".into()));
        acp.0.insert("args".into(), serde_json::json!(["acp"]));
        let built = build_provider(&app, &acp).unwrap();
        assert_eq!((built.name(), built.connected()), ("jcode", false));
        let cloud = build_provider(&app, &ProviderConfig::new("claude-cloud")).unwrap();
        assert_eq!(cloud.name(), "claude-cloud");
        assert!(!cloud.connected());
        cloud.start();
        assert!(cloud.connected());
        assert!(build_provider(&app, &ProviderConfig::new("codex")).is_err());
    }
}
