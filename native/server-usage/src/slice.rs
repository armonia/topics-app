//! The hook into the server: the slice `usage`, off unless `rustSlices` or
//! `TOPICS_RUST_SLICES` names it. The shared guard in front of these routes has
//! already refused what is not for Rust, and compresses what leaves.
//!
//! Two things only Bun can do are asked to it: the unpriced models it has seen
//! run, and the first read of the card register, which backfills the table.

use std::sync::Arc;

use axum::extract::Request;
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use serde_json::Value;
use topics_server_core::js::now_ms;
use topics_server_core::{Ctx, Reply as Http, Slice};

use crate::dispatch::{Env, Reply, Route, Usage};

const PATHS: &[&str] = &[
    "/api/activity/log",
    "/api/dashboard/kpis",
    "/api/dashboard/timeseries",
    "/api/usage/card-actions",
    "/api/usage/projects",
    "/api/usage/people",
    "/api/usage/people/{*rest}",
    "/api/system/agents",
];

#[derive(Default)]
pub struct UsageSlice(Arc<Usage>);

impl Slice for UsageSlice {
    fn id(&self) -> &str {
        "usage"
    }

    fn router(&self) -> Router<Ctx> {
        PATHS.iter().fold(Router::new(), |router, path| {
            let usage = self.0.clone();
            router.route(path, get(move |ctx: Ctx, req: Request| answer(usage, ctx, req)))
        })
    }
}

/// The reply of the library, built by the core.
fn said(reply: Reply) -> Response {
    match reply.no_store {
        true => Http::json_status(reply.status, reply.body),
        false => Http::error(reply.status, reply.body["error"].as_str().unwrap_or("Internal Server Error")),
    }
}

/// The models Bun has seen run without a price: only its memory knows them.
async fn unpriced_models(ctx: &Ctx) -> Vec<String> {
    let status = match ctx.bun.call("GET", "/api/system/status", Value::Null).await {
        Ok(reply) => reply.body,
        Err(error) => {
            eprintln!("[usage] {error}");
            Value::Null
        }
    };
    status["server"]["unpricedModels"].as_array().into_iter().flatten().filter_map(|m| m.as_str().map(String::from)).collect()
}

async fn answer(usage: Arc<Usage>, ctx: Ctx, req: Request) -> Response {
    let Some(route) = Route::of("GET", req.uri().path()) else { return Http::error(404, "Not Found") };
    let query = req.uri().query().unwrap_or("").to_string();

    if route == Route::CardActions && usage.first_card_read() {
        let path = req.uri().path_and_query().map_or("/api/usage/card-actions", |p| p.as_str());
        match ctx.bun.call("GET", path, Value::Null).await {
            Ok(reply) if reply.status == 200 => return Http::json(reply.body),
            Ok(reply) => eprintln!("[usage] card register backfill: {}", reply.status),
            Err(error) => eprintln!("[usage] card register backfill: {error}"),
        }
        // Read what is there, and ask again next time.
        usage.card_read_failed();
    }
    let unpriced = match route == Route::ProjectUsage && usage.needs_unpriced(&query, now_ms()) {
        true => unpriced_models(&ctx).await,
        false => Vec::new(),
    };
    let home = ctx.home.clone();
    let asked = ctx.db.read(move |db| {
        let env = Env { db, home: &home, var: &|name| std::env::var(name).ok(), now_ms: now_ms() };
        Ok(usage.answer(&route, &query, &env, &unpriced))
    });
    match asked.await {
        Ok(reply) => said(reply),
        Err(error) => Http::error(500, &error.to_string()),
    }
}
