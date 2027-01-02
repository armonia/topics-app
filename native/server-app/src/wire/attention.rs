//! `native/server-attention` in the server without Bun.
//!
//! `notices` holds the bell, push and waiting items; `mail` holds the mailboxes,
//! the rules, the waits for a mail and the send of one; `digest` holds the digests;
//! `boot` the state at every start and the waits outside the CLIs; `live` what turns
//! "Needs you" on and off while the server runs.

mod boot;
mod digest;
mod live;
mod mail;
mod notices;

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use digest::Questions;

use crate::App;

pub(crate) use boot::{card_at_work, external_wait_frame, external_waits_changed};
pub(crate) use live::moved_frame;
pub(crate) use notices::{ingest_hub_waiting, refresh_waiting_cards};

/// Where the channel bridge keeps which topic each of its channels and threads has.
pub(crate) fn bridge_topic_map(home: &std::path::Path) -> std::path::PathBuf {
    let env = topics_server_shared::api::process_env();
    let channels = topics_server_shared::services::channels_db_path::channels_db_path(&env, &home.to_string_lossy());
    let set = std::env::var("JARVIS_CHANNELS_TOPICS").ok();
    topics_server_chat::external::bridge_topic_map::bridge_topic_map_path(set.as_deref(), std::path::Path::new(&channels))
}

pub fn install(app: &Arc<App>) {
    notices::install(app);
    mail::install(app);
    digest::install(app);
    live::install(app);
    boot::install(app);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    notices::router(app).merge(mail::router(app)).merge(digest::router(app))
}

pub fn start(app: &Arc<App>) {
    notices::start(app);
    mail::start(app);
    digest::start(app);
    boot::start(app);
}

/// The rows were replaced underneath the store: it reads them again.
pub(super) fn reload_table(app: &App) {
    if let Some(store) = app.services.find::<std::sync::Mutex<topics_server_attention::attention::store::AttentionStore>>() {
        store.lock().unwrap_or_else(|p| p.into_inner()).reload_table();
    }
}
#[cfg(test)]
mod tests;
#[cfg(test)]
mod ask_once_tests;
#[cfg(test)]
mod live_tests;
