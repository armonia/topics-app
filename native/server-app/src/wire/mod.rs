//! One file per crate. This list does not change: the work is inside the files.

use std::sync::Arc;

use axum::extract::{Request, State};
use axum::middleware::Next;
use axum::response::Response;
use topics_server_core::js::now_ms;
use topics_server_metering::money::api::record_card_request;
use axum::Router;
use topics_server_core::Ctx;

use crate::App;

mod agents;
mod agents_around;
mod attention;
mod browser;
mod browser_api;
mod capacity;
mod chat;
mod chat_api;
mod chat_around;
mod claude_code;
mod close_state;
mod context;
mod db;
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
mod projects;
mod prompt;
mod providers;
mod relay;
mod remote_agents;
pub mod restart;
mod review;
mod shared;
#[cfg(test)]
mod switch_on_tests;
mod system_around;
mod tasks;
mod tasks_api;
mod terminals;
mod test_surface;
pub(crate) mod turn_ceiling;
mod usage;
mod voice_call;
mod worktrees;

pub fn install(app: &Arc<App>) {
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
    close_state::install(app);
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
        .merge(system_around::router(app))
        .merge(tasks::router(app))
        .merge(tasks_api::router(app))
        .merge(terminals::router(app))
        .merge(test_surface::router(app))
        .merge(close_state::router(app))
        .merge(usage::router(app))
        .merge(voice_call::router(app))
        .merge(worktrees::router(app))
        .layer(axum::middleware::from_fn_with_state(app.clone(), card_requests))
        .layer(axum::middleware::from_fn(test_surface::route_fault))
}

/// What `logRequest` stores beside its line: each completed card request, the
/// source of `GET /api/usage/card-actions`.
async fn card_requests(State(app): State<Arc<App>>, request: Request, next: Next) -> Response {
    let path = request.uri().path();
    if !(path.starts_with("/api/boards/") || path.starts_with("/api/all-boards/tasks/")) {
        return next.run(request).await;
    }
    let (method, path) = (request.method().to_string(), path.to_string());
    let response = next.run(request).await;
    let (status, at) = (f64::from(response.status().as_u16()), now_ms() as f64);
    let written = app.ctx.db.write(move |db| Ok(record_card_request(db, &method, &path, status, at))).await;
    if let Ok(Err(error)) = written {
        eprintln!("[usage] a card request is not recorded: {error}");
    }
    response
}

pub fn start(app: &Arc<App>) {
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
    close_state::start(app);
    voice_call::start(app);
    worktrees::start(app);
    // Last: a turn picked up or resumed goes through the chat route, which needs
    // the providers, and a cut child's parent is told by `NativeSubagents`.
    let adopting = app.clone();
    chat::resume_turns(app, move || native_agent::adopt_children(&adopting));
}
