//! Where a ported slice plugs in.
//!
//! A slice adds a module and merges its `Router` here. Every path and method no
//! router claims falls through to the bundle and then to Bun.
//!
//! The access gate (slice S2, `gate.rs`) is layered in front of the routers, but
//! only when it is switched on: a slice that answers a gated path (`/api/`,
//! `/ws`, `/media/`, `/uploads/`, `/preview/`) must do so only while
//! `app.gate` is there, and leave it to Bun otherwise.

use std::sync::Arc;

use axum::body::Body;
use axum::extract::{ConnectInfo, State};
use axum::Router;
use hyper::{Request, Response};

use crate::channel::Caller;
use crate::{gate, App};

mod agents;

pub fn router(app: Arc<App>) -> Router {
    let routes = Router::new()
        // .merge(files::router())
        .merge(agents::router(&app))
        .fallback(front_door)
        // A claimed path asked with another method is still Bun's to answer.
        .method_not_allowed_fallback(front_door)
        .with_state(app.clone());
    // The gate is outside the routers: it judges, and may rewrite the path, before any of them matches.
    Router::new().fallback_service(routes).layer(axum::middleware::from_fn_with_state(app, gate::layer))
}

pub(crate) async fn front_door(State(app): State<Arc<App>>, ConnectInfo(caller): ConnectInfo<Caller>, req: Request<Body>) -> Response<Body> {
    let uri = req.uri();
    match app.assets.answer(req.method(), uri.path(), uri.query(), req.headers()).await {
        Some(res) => res,
        None => app.proxy.forward(req, caller).await,
    }
}
