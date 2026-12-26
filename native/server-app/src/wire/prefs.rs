//! `native/server-prefs` in the server without Bun: the routes of
//! `server/routes/{ui-state,app-settings,push,notifications,client-trace,
//! calendar,connections,views,branches,open,readable-view}.ts`, every method they
//! answer.
//!
//! Services for neighbours: [`topics_server_attention::api::PushService`] sends a
//! web push to every device. The notification log is `topics_server_prefs::
//! notifications`; the `ui-state:init` frame of a new socket is
//! `topics_server_prefs::ui_state::init_envelope`. Frames leave by `ctx.events`.
//!
//! What another crate has not wired yet is an explicit error, `not wired:
//! <crate>::<function>`, in the answer or in the log.

mod branches;
mod connections;
mod http;
mod misc;
mod notices;
mod open;
mod push;
mod readable_view;
mod settings;
mod ui_state;

use std::sync::Arc;

use axum::extract::{Extension, Request, State};
use axum::middleware::{from_fn_with_state, Next};
use axum::response::Response;
use axum::Router;
use topics_server_core::{dirs, Ctx};
use topics_server_fleet::primary::fence::Fence;
use topics_server_fleet::primary::markers::read_retired;
use topics_server_fleet::primary::switch::{is_refused_when_retired, moved_response};

use crate::App;

pub fn install(app: &Arc<App>) {
    push::install(app);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    Router::new()
        .merge(ui_state::router())
        .merge(settings::router())
        .merge(push::router())
        .merge(connections::router())
        .merge(misc::router())
        .merge(branches::router())
        .merge(open::router())
        .merge(readable_view::router())
        .route_layer(from_fn_with_state(app.clone(), fence))
        .layer(Extension(app.clone()))
}

pub fn start(app: &Arc<App>) {
    push::start(app);
    connections::start(app);
}

/// A primary handed over refuses what would be written on the wrong computer.
/// The fence of `server-fleet` judges when it is installed; else its marker.
async fn fence(State(app): State<Arc<App>>, request: Request, next: Next) -> Response {
    let (path, method) = (request.uri().path(), request.method().as_str());
    let refusal = match app.services.find::<Fence>() {
        Some(fence) => fence.retired_refusal(path, method).or_else(|| fence.boot_hold_refusal(path, method)),
        None => read_retired(&dirs::app_data_dir()).filter(|state| is_refused_when_retired(path, method, state.phase)).map(|state| moved_response(&state)),
    };
    match refusal {
        Some(refusal) => http::refusal(refusal.status, &refusal.headers, refusal.body),
        None => next.run(request).await,
    }
}
