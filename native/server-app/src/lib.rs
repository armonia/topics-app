//! The Topics server without Bun: every crate of the port, wired to the others.
//!
//! One file per crate in `wire/`. Each has the same three functions:
//! `install` builds the services of its crate and puts them in the registry,
//! `router` gives the routes, `start` arms timers and watchers. Boot calls all the
//! `install`s, then all the `router`s, then all the `start`s, so a wiring file may
//! ask for any neighbour from `router` on, and inside its own port methods.

mod registry;
pub mod wire;

use std::path::PathBuf;
use std::sync::Arc;

pub use registry::Registry;
use topics_server_core::Ctx;

/// What a wiring file gets.
pub struct App {
    /// Database (this process is the one writer), folders, caller of the request.
    /// `ctx.bun` answers 501 here: nothing may depend on it.
    pub ctx: Ctx,
    /// The checkout or bundle the server runs from.
    pub root: PathBuf,
    /// The port clients call.
    pub port: u16,
    pub services: Registry,
}

impl App {
    pub fn build(ctx: Ctx, root: PathBuf, port: u16) -> Arc<Self> {
        let app = Arc::new(Self { ctx, root, port, services: Registry::default() });
        wire::install(&app);
        app
    }

    /// Every route of the port. What is missing here is answered 501 by `server-rs`.
    pub fn router(self: &Arc<Self>) -> axum::Router<Ctx> {
        wire::router(self)
    }

    /// Timers and watchers: after the listeners are bound.
    pub fn start(self: &Arc<Self>) {
        wire::start(self)
    }
}
