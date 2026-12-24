//! Usage, ceilings and scheduled jobs: `native/server-metering` behind HTTP.
//!
//! Only reads that need nothing but the database are claimed: a scheduled job,
//! its history and the runs of the other scheduler. The engine still runs in
//! Bun and stays the one writer of its tables, so this slice owns none, and
//! every other path and method goes to Bun.

use axum::extract::Request;
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use topics_server_core::{js, Ctx, Reply, Slice};
use topics_server_metering::schedule::routes::{cron_runs_read, scheduled_jobs_read, RouteRequest};

pub struct Metering;

impl Slice for Metering {
    fn id(&self) -> &str {
        "metering"
    }

    fn router(&self) -> Router<Ctx> {
        ["/api/scheduled-jobs/{id}", "/api/scheduled-jobs/{id}/runs", "/api/cron/runs"]
            .into_iter()
            .fold(Router::new(), |router, path| router.route(path, get(answer)))
    }
}

async fn answer(ctx: Ctx, req: Request) -> Response {
    let path = req.uri().path().to_string();
    let query: Vec<(String, String)> = url::form_urlencoded::parse(req.uri().query().unwrap_or("").as_bytes()).into_owned().collect();
    let read = ctx
        .db
        .read(move |db| {
            let request = RouteRequest { method: "GET", path: &path, query: &query, body: &[] };
            Ok(match scheduled_jobs_read(db, &request, js::now_ms()) {
                Some(answer) => Ok(Some(answer)),
                None => cron_runs_read(db, &request),
            })
        })
        .await;
    match read {
        Ok(Ok(Some((status, body)))) => Reply::json_status(status, body),
        Ok(Ok(None)) => Reply::error(404, "Not found"),
        Ok(Err(error)) => Reply::error(500, &error),
        Err(error) => Reply::error(500, &error.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_writes_no_table() {
        assert!(Metering.owned_tables().is_empty());
        let _ = Metering.router();
    }
}
