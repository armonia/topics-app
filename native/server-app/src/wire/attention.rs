//! `native/server-attention` in the server without Bun.
//!
//! `notices` holds the bell, push, waiting items and digests; `mail` holds the
//! mailboxes, the rules, the waits for a mail and the send of one.

mod mail;
mod notices;

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use crate::App;

pub fn install(app: &Arc<App>) {
    notices::install(app);
    mail::install(app);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    notices::router(app).merge(mail::router(app))
}

pub fn start(app: &Arc<App>) {
    notices::start(app);
    mail::start(app);
}
