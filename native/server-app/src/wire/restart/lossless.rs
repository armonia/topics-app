//! Whether a restart right now loses no turn (LOSSLESS-09): `losslessRestart` of
//! `/__daemon/healthz`, which a node pool trusts to restart with turns in flight.

use topics_server_claude_code::engine::ai_bridge_enabled;
use topics_server_claude_code::bridge::client::AiBridgeClient;
use topics_server_native_agent::session::detached::native_detached_enabled;
use topics_server_native_agent::session::provider::NativeProvider;
use topics_server_providers::registry::Registry;

use crate::wire::landing::open_turn_sessions;
use crate::wire::chat::resume::Resume;
use crate::App;

/// The engines whose turns run in a process the broker keeps. Any other turn (an
/// endpoint, Codex, Muse, an ACP agent) ends with the server and is asked again.
const IN_THE_BROKER: [&str; 2] = ["claude-code", NativeProvider::NAME];

/// Asks the dispatcher on its own thread: it blocks. What cannot be told is a loss.
pub fn lossless(app: &App) -> bool {
    let env = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect();
    if !ai_bridge_enabled() || !native_detached_enabled(&env) || app.services.find::<AiBridgeClient>().is_none() {
        return false;
    }
    let Ok(open) = open_turn_sessions(app) else { return false };
    open.iter().all(|session| outlives(app, session))
}

fn outlives(app: &App, session: &str) -> bool {
    if app.services.find::<Resume>().is_some_and(|resume| resume.is_kept_by_broker(session)) {
        return true;
    }
    // The owner may be a past engine of the chat: only a live process is this turn's.
    app.services
        .find::<Registry>()
        .and_then(|registry| registry.session_owner(session))
        .is_some_and(|owner| IN_THE_BROKER.contains(&owner.name()) && owner.is_turn_process_alive(session) == Some(true))
}
