//! One file per crate. This list does not change: the work is inside the files.

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use crate::App;

mod agents;
mod agents_around;
pub(crate) mod attention;
pub(crate) mod browser;
mod browser_api;
mod capacity;
mod chat;
mod chat_api;
mod chat_around;
#[cfg(all(test, unix))]
mod archive_roads_tests;
#[cfg(test)]
mod chat_evidence_tests;
pub(crate) mod chat_wakes;
mod claude_code;
mod context;
mod db;
mod desktop_handoff;
mod dispatcher;
mod files;
mod fleet;
mod free_router;
mod hub;
mod landing;
mod machine;
mod mcp;
mod metering;
mod native_agent;
mod nodes;
mod people;
mod prefs;
mod project_reads;
mod projects;
mod prompt;
mod providers;
mod relay;
mod remote_agents;
mod request_log;
pub mod restart;
pub use chat_around::person_signed;
pub use fleet::machines::{primary_claim, primary_claim_preview, primary_order, primary_switch, switch_running};
mod review;
mod review_ci;
pub(crate) mod shared;
mod shutdown;
#[cfg(all(test, unix))]
mod anchored_tests;
#[cfg(all(test, unix))]
mod command_permit_tests;
#[cfg(all(test, unix))]
mod person_gates_tests;
#[cfg(all(test, unix))]
pub(crate) mod slow_git;
#[cfg(all(test, unix))]
mod project_allowlist_tests;
#[cfg(test)]
mod pairing_origin_tests;
#[cfg(test)]
mod automation_bell_tests;
#[cfg(test)]
pub(crate) mod switch_on_tests;
pub(crate) mod system_around;
mod tasks;
mod tasks_api;
mod terminals;
mod test_surface;
pub(crate) mod turn_ceiling;
mod usage;
mod voice_call;
mod worktrees;

pub fn install(app: &Arc<App>) {
    project_reads::install(app);
    agents::install(app);
    agents_around::install(app);
    attention::install(app);
    browser::install(app);
    browser_api::install(app);
    capacity::install(app);
    chat::install(app);
    chat_api::install(app);
    turn_ceiling::install(app);
    chat_around::install(app);
    chat_wakes::install(app);
    claude_code::install(app);
    context::install(app);
    db::install(app);
    dispatcher::install(app);
    files::install(app);
    fleet::install(app);
    free_router::install(app);
    hub::install(app);
    landing::install(app);
    machine::install(app);
    mcp::install(app);
    metering::install(app);
    native_agent::install(app);
    nodes::install(app);
    people::install(app);
    prefs::install(app);
    projects::install(app);
    prompt::install(app);
    providers::install(app);
    relay::install(app);
    remote_agents::install(app);
    review::install(app);
    shared::install(app);
    system_around::install(app);
    tasks::install(app);
    tasks_api::install(app);
    terminals::install(app);
    test_surface::install(app);
    usage::install(app);
    voice_call::install(app);
    worktrees::install(app);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    Router::new()
        .merge(agents::router(app))
        .merge(agents_around::router(app))
        .merge(attention::router(app))
        .merge(browser::router(app))
        .merge(browser_api::router(app))
        .merge(capacity::router(app))
        .merge(chat::router(app))
        .merge(chat_api::router(app))
        .merge(chat_around::router(app))
        .merge(claude_code::router(app))
        .merge(context::router(app))
        .merge(db::router(app))
        .merge(dispatcher::router(app))
        .merge(files::router(app))
        .merge(fleet::router(app))
        .merge(free_router::router(app))
        .merge(hub::router(app))
        .merge(landing::router(app))
        .merge(machine::router(app))
        .merge(mcp::router(app))
        .merge(metering::router(app))
        .merge(native_agent::router(app))
        .merge(nodes::router(app))
        .merge(people::router(app))
        .merge(prefs::router(app))
        .merge(projects::router(app))
        .merge(prompt::router(app))
        .merge(providers::router(app))
        .merge(relay::router(app))
        .merge(remote_agents::router(app))
        .merge(review::router(app))
        .merge(shared::router(app))
        .merge(desktop_handoff::router(app))
        .merge(system_around::router(app))
        .merge(tasks::router(app))
        .merge(tasks_api::router(app))
        .merge(terminals::router(app))
        .merge(test_surface::router(app))
        .merge(usage::router(app))
        .merge(voice_call::router(app))
        .merge(worktrees::router(app))
        .merge(worktrees::gate::removed_folders::router(app))
        .layer(axum::middleware::from_fn(test_surface::route_fault))
        .layer(axum::middleware::from_fn_with_state(app.clone(), request_log::logged))
}

pub fn start(app: &Arc<App>) {
    // Before every area registers its own step.
    shutdown::register(app);
    agents::start(app);
    agents_around::start(app);
    attention::start(app);
    browser::start(app);
    browser_api::start(app);
    chat::start(app);
    chat_api::start(app);
    chat_around::start(app);
    claude_code::start(app);
    context::start(app);
    db::start(app);
    dispatcher::start(app);
    // After the dispatcher: the first memory beat records how many cards it has at work.
    capacity::start(app);
    files::start(app);
    fleet::start(app);
    free_router::start(app);
    hub::start(app);
    landing::start(app);
    machine::start(app);
    mcp::start(app);
    metering::start(app);
    native_agent::start(app);
    nodes::start(app);
    people::start(app);
    prefs::start(app);
    projects::start(app);
    prompt::start(app);
    providers::start(app);
    relay::start(app);
    remote_agents::start(app);
    review::start(app);
    shared::start(app);
    system_around::start(app);
    tasks::start(app);
    tasks_api::start(app);
    terminals::start(app);
    usage::start(app);
    voice_call::start(app);
    worktrees::start(app);
    // Last: a turn picked up or resumed goes through the chat route, which needs
    // the providers, and a cut child's parent is told by `NativeSubagents`.
    chat_around::start_wakes(app);
    let adopting = app.clone();
    chat::resume_turns(app, move || native_agent::adopt_children(&adopting));
    dispatcher::resume_cards(app);
}
