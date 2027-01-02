//! `native/server-chat-around` in the server without Bun. One file per group of
//! routes in `chat_around/`.

use topics_server_fleet::primary::order::Order;
use std::sync::Arc;

use axum::http::HeaderMap;
use axum::Router;
use topics_server_core::Ctx;

use crate::App;

mod backfill;
mod browser;
mod browser_open;
pub(crate) mod card_wake;
pub(crate) mod close_state;
mod goals;
pub(crate) use goals::{announce_card, Images as AskPictures};
pub(crate) mod outbound;
mod person_key;
pub(crate) mod refused_question;
mod turn_services;
pub(crate) mod wakes;
pub(crate) mod http;
pub(crate) mod person;

/// The primary of this installation moves, is taken or ends its wait only by the
/// person: their passkey, or their app's key as an administrator installed it,
/// over this very request. A local token is not enough, an agent reads it too,
/// and so is a key in the home folder, which an agent writes. `None`: signed.
pub async fn person_signed(app: Arc<App>, target: &'static str, headers: HeaderMap, body: Vec<u8>) -> Option<serde_json::Value> {
    let signed = tokio::task::spawn_blocking(move || person::Person::new(&app, &app.ctx).signed_by_installed_key("POST", target, &headers, &body)).await;
    (!signed.unwrap_or(false)).then(|| {
        let mut refusal = person::Person::only_body("Moving or taking the primary");
        if let Some(error) = refusal["error"].as_str() {
            refusal["error"] = format!("{error}. Here only a passkey counts, or a signing key an administrator of this computer installed").into();
        }
        refusal
    })
}

/// Whether an order kept from another moment, or another computer, was signed by
/// the person: a key an administrator installed here, or their passkey.
pub(crate) fn signed_order(app: &Arc<App>, order: &Order) -> bool {
    person::Person::new(app, &app.ctx).signed_order(order)
}

pub fn install(app: &Arc<App>) {
    close_state::install(app);
    person_key::install(app);
    turn_services::install(app);
    wakes::install(app);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    Router::new()
        .merge(browser::router(app))
        .merge(close_state::router(app))
        .merge(goals::router(app))
        .merge(outbound::router(app))
        .merge(person_key::router(app))
}

/// What Bun arms at boot for this area. The subagent watch and the stall
/// detector are armed by turns, and the answer relay needs the chat route. The
/// sub-agent wake and the goal loop's boot check-ins start here (`wakes`).
pub fn start(app: &Arc<App>) {
    backfill::start(app);
    close_state::start(app);
    turn_services::start(app);
}

/// The wakes that send a turn by themselves. Once the fleet has started: the
/// primary lease says whether this server may.
pub fn start_wakes(app: &Arc<App>) {
    wakes::start(app);
}
