//! `native/server-attention` in the server without Bun.
//!
//! `notices` holds the bell, push and waiting items; `mail` holds the mailboxes,
//! the rules, the waits for a mail and the send of one; `digest` holds the digests;
//! `boot` the state at every start and the waits outside the CLIs.

mod boot;
mod digest;
mod mail;
mod notices;

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use digest::Questions;

use crate::App;

pub(crate) use boot::{external_wait_frame, external_waits_changed};
pub(crate) use notices::{ingest_hub_waiting, refresh_waiting_cards};

pub fn install(app: &Arc<App>) {
    notices::install(app);
    mail::install(app);
    digest::install(app);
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
