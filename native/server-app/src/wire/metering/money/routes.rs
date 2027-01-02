//! `GET/POST /api/usage/weekly-budgets*` and `GET /api/usage/projects/quota` and `/api/usage/quota`.
//!
//! As in Bun, none of them asks who is calling.

use crate::wire::chat_around::person::Person;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::Request;
use axum::http::{header, HeaderValue};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use topics_server_core::{Ctx, Reply};
use topics_server_metering::api::{project_quota_body, weekly_budgets, BudgetAnswer};
use topics_server_metering::money::hub_budget::renewal_from;
use topics_server_metering::money::project_quota::with_limits;

use super::host::MeteringWorkspace;
use super::quota_use;
use super::services::MoneyServices;
use crate::App;

/// A raise carries one number.
const MAX_BODY: usize = 64 * 1024;

fn now() -> f64 {
    topics_server_core::js::now_ms() as f64
}

fn failed(error: impl std::fmt::Display) -> Response {
    eprintln!("[usage] {error}");
    Reply::error(500, "Internal Server Error")
}

/// The `json` of `routes/weekly-budgets.ts`: no cache header, unlike `ctx.json`.
fn plain(status: u16, body: &serde_json::Value) -> Response {
    let mut response = Response::new(Body::from(topics_server_core::js::stringify(body)));
    *response.status_mut() = axum::http::StatusCode::from_u16(status).unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR);
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    response
}

async fn budgets(app: Arc<App>, ctx: Ctx, req: Request) -> Response {
    let session = topics_server_usage::js::param(req.uri().query().unwrap_or(""), "session");
    let services = app.services.get::<MoneyServices>();
    let answered = tokio::task::spawn_blocking(move || {
        services.hub_budget.refresh(now());
        ctx.db.read_blocking(|db| {
            let workspace = MeteringWorkspace::new(db, &ctx.home);
            Ok(weekly_budgets(db, &services.hub_budget, &workspace, session.as_deref(), now()))
        })
    })
    .await;
    match answered {
        Ok(Ok(body)) => plain(200, &body),
        Ok(Err(error)) => failed(error),
        Err(error) => failed(error),
    }
}

async fn answer_brake(app: Arc<App>, ctx: Ctx, req: Request, verb: &'static str) -> Response {
    let path = req.uri().path().to_string();
    // `/api/usage/weekly-budgets/<project>/<verb>`, the project still encoded.
    let segment = path.split('/').nth(4).unwrap_or("");
    let Some(project) = topics_server_usage::js::decode_uri_component(segment) else { return Reply::error(500, "Internal Server Error") };
    let (parts, body) = req.into_parts();
    let Ok(body) = axum::body::to_bytes(body, MAX_BODY).await else { return Reply::error(413, "Payload Too Large") };
    // An agent must not raise or lift its own brake.
    let target = parts.uri.path_and_query().map(|p| p.as_str()).unwrap_or_default();
    if !tokio::task::block_in_place(|| Person::new(&app, &ctx).verified(parts.method.as_str(), target, &parts.headers, &body)) {
        return Reply::json_status(403, Person::only_body("answering the weekly budget brake"));
    }
    let answer = match BudgetAnswer::parse(verb, &body) {
        Some(Ok(answer)) => answer,
        Some(Err((status, message))) => return plain(status, &serde_json::json!({ "error": message })),
        None => return Reply::error(404, "Not Found"),
    };
    let week_end = match answer {
        BudgetAnswer::Raise { renew, .. } => {
            let (services, db, name) = (app.services.get::<MoneyServices>(), ctx.db.clone(), project.clone());
            let end = move || {
                let from = if renew { db.read_blocking(|db| Ok(renewal_from(db, &name, now()))).unwrap_or_else(|_| now()) } else { now() };
                services.hub_budget.week_end_ms(from)
            };
            match tokio::task::spawn_blocking(end).await {
                Ok(end) => end,
                Err(error) => return failed(error),
            }
        }
        _ => 0.0,
    };
    match ctx.db.write(move |db| answer.apply(db, &project, week_end, now())).await {
        Ok(body) => plain(200, &body),
        Err(error) => failed(error),
    }
}

async fn quota(app: Arc<App>, ctx: Ctx) -> Response {
    let services = app.services.get::<MoneyServices>();
    let answered = tokio::task::spawn_blocking(move || {
        let Some(mut reading) = services.quota.shared_or_wait(now()) else { return Ok(None) };
        reading.data = ctx.db.read_blocking(|db| with_limits(db, &MeteringWorkspace::new(db, &ctx.home), services.limits(), reading.data.clone()))?;
        Ok::<_, topics_server_core::DbError>(Some(reading))
    })
    .await;
    match answered {
        Ok(Ok(Some(reading))) => Reply::json(project_quota_body(reading)),
        Ok(Ok(None)) => Reply::error(503, "Project quota is still being computed"),
        Ok(Err(error)) => failed(error),
        Err(error) => failed(error),
    }
}

/// `GET /api/usage/quota-rate`: the one number of the quota reading the card
/// views need, null while it cannot be told.
async fn quota_rate(app: Arc<App>) -> Response {
    let services = app.services.get::<MoneyServices>();
    match tokio::task::spawn_blocking(move || services.quota.shared_or_wait(now())).await {
        Ok(reading) => Reply::json(serde_json::json!({ "pointsPerUsd": reading.map_or(serde_json::Value::Null, |r| r.data["rates"]["pointsPerUsd"].clone()) })),
        Err(error) => failed(error),
    }
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let brake = |verb: &'static str| {
        let app = app.clone();
        post(move |ctx: Ctx, req: Request| answer_brake(app, ctx, req, verb))
    };
    let (reading, counting, rate, used) = (app.clone(), app.clone(), app.clone(), app.clone());
    Router::new()
        .route("/api/usage/weekly-budgets", get(move |ctx: Ctx, req: Request| budgets(reading, ctx, req)))
        .route("/api/usage/weekly-budgets/{project}/continue", brake("continue"))
        .route("/api/usage/weekly-budgets/{project}/raise", brake("raise"))
        .route("/api/usage/weekly-budgets/{project}/leave", brake("leave"))
        .route("/api/usage/projects/quota", get(move |ctx: Ctx| quota(counting, ctx)))
        .route("/api/usage/quota", get(move |req: Request| quota_use::answer(used.clone(), req)))
        .route("/api/usage/quota-rate", get(move || quota_rate(rate)))
}
