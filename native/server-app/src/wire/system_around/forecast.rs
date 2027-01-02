//! The forecast of the big cards (`server/boot/plan-forecast.ts`): its route, and
//! a pass every ten minutes, which computes only if something changed.

use std::sync::Arc;
use std::time::Duration;

use axum::http::{Method, StatusCode, Uri};
use axum::response::Response;
use serde_json::{json, Value};
use topics_server_core::js::now_ms;
use topics_server_core::{Ctx, DbError, Events, Reply};
use topics_server_shared::api::process_env;
use topics_server_shared::server::boot_timer_delay::boot_timer_delay;
use topics_server_system_around::product::forecast::{read_stored, Forecaster};

use super::{not_found, search_param, Rules};
use crate::wire::tasks::Board;
use crate::App;

const EVERY: Duration = Duration::from_secs(10 * 60);
const FIRST_MS: f64 = 90_000.0;

fn tell(events: &Events, forecast: &Value) {
    events.publish(json!({ "type": "plan:forecast", "projectId": forecast["projectId"], "title": forecast["title"], "forecast": forecast }));
}

pub(super) async fn route(board: Option<Arc<Board>>, ctx: Ctx, method: Method, uri: Uri) -> Response {
    if method != Method::GET {
        return not_found();
    }
    let given = |name: &str| search_param(uri.query(), name).filter(|v| !v.is_empty());
    let (Some(project), Some(title)) = (given("projectId"), given("title")) else {
        return Reply::json_status(StatusCode::BAD_REQUEST.as_u16(), json!({ "error": "projectId and title are required", "code": "invalid_input" }));
    };
    let answered = async {
        let (p, t) = (project.clone(), title.clone());
        if let Some(stored) = ctx.db.read(move |db| read_stored(db, &p, &t)).await? {
            return Ok::<_, DbError>(Some(stored));
        }
        // Never seen: computed on the spot, on a reader. The writer only keeps it.
        let Some(one) = ctx.db.read(move |db| Forecaster::compute_one(db, &Rules::new(db, board), now_ms(), &project, &title)).await? else {
            return Ok(None);
        };
        let one = Arc::new(one);
        let kept = one.clone();
        if ctx.db.write(move |db| kept.store(db)).await? {
            tell(&ctx.events, &one.forecast);
        }
        Ok(Some(one.forecast.clone()))
    };
    match answered.await {
        Ok(Some(forecast)) => Reply::json(forecast),
        Ok(None) => Reply::json_status(StatusCode::NOT_FOUND.as_u16(), json!({ "error": "big card not found", "code": "not_found" })),
        Err(error) => Reply::error(500, &error.to_string()),
    }
}

/// The table is asked on a reader first: a round with nothing new takes no writer.
async fn pass(app: &App, forecaster: &Arc<Forecaster>) -> Result<(), DbError> {
    let now = now_ms();
    let state = app.ctx.db.read(move |db| Forecaster::fingerprint(db, now)).await?;
    if forecaster.is_seen(&state) {
        return Ok(());
    }
    let board = app.services.find::<Board>();
    // On a reader: it takes seconds on a loaded machine, and on the writer every other write waited for them.
    let computed = app.ctx.db.read(move |db| Ok(Forecaster::compute_pass(db, &Rules::new(db, board), now))).await?;
    let round = forecaster.clone();
    let changed = app.ctx.db.write(move |db| Ok(round.store(db, computed))).await?;
    // Told after the commit: a screen that reads on the push finds the new row.
    changed.iter().for_each(|forecast| tell(&app.ctx.events, forecast));
    Ok(())
}

pub(super) fn start(app: &Arc<App>) {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
    let app = app.clone();
    runtime.spawn(async move {
        let forecaster = Arc::new(Forecaster::default());
        tokio::time::sleep(Duration::from_millis(boot_timer_delay(FIRST_MS, &process_env()) as u64)).await;
        loop {
            if let Err(error) = pass(&app, &forecaster).await {
                eprintln!("[plan-forecast] pass failed: {error}");
            }
            tokio::time::sleep(EVERY).await;
        }
    });
}
