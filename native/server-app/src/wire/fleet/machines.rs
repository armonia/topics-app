//! The other computers: machines, pairing, health, disk space and the primary.
//!
//! `services` builds the state, `ports` gives the crate what belongs to other
//! areas, `routes*` answer HTTP and `timers` run the rounds. What no area gives
//! yet is named `not wired: <area>::<function>` where it would be used.

mod ports;
mod routes;
mod routes_delegated;
mod routes_primary;
mod services;
mod timers;

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use crate::App;

pub fn install(app: &Arc<App>) {
    services::install(app);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    match app.services.find::<services::Machines>() {
        Some(machines) => routes::router(machines),
        None => Router::new(),
    }
}

pub fn start(app: &Arc<App>) {
    if let Some(machines) = app.services.find::<services::Machines>() {
        timers::start(&machines);
    }
}
