//! Where a ported slice plugs in.
//!
//! A slice adds a module and merges its `Router` here. Every path and method no
//! router claims falls through to the bundle and then to Bun.
//!
//! The access gate is still Bun's (slice S2): a slice must not answer a gated
//! path (`/api/`, `/ws`, `/media/`, `/uploads/`, `/preview/`) before the gate is
//! ported and layered in front of the routers here.

use std::sync::Arc;

use axum::body::Body;
use axum::extract::{ConnectInfo, State};
use axum::Router;
use hyper::{Request, Response};

use crate::channel::Caller;
use crate::App;

pub fn router(app: Arc<App>) -> Router {
    Router::new()
        // .merge(files::router())
        .fallback(front_door)
        // A claimed path asked with another method is still Bun's to answer.
        .method_not_allowed_fallback(front_door)
        .with_state(app)
}

async fn front_door(State(app): State<Arc<App>>, ConnectInfo(caller): ConnectInfo<Caller>, req: Request<Body>) -> Response<Body> {
    let uri = req.uri();
    match app.assets.answer(req.method(), uri.path(), uri.query(), req.headers()).await {
        Some(res) => res,
        None => app.proxy.forward(req, caller).await,
    }
}
