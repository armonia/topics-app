//! `withHttpLog` of `boot/listen.ts`: the completion line of every API request,
//! and the register of card actions the usage of a project is split by.

use std::sync::Arc;

use axum::extract::{Request, State};
use axum::middleware::Next;
use axum::response::Response;
use topics_server_core::js::now_ms;
use topics_server_metering::money::api::record_card_request;
use topics_server_system_around::product::text::http_log_line;

use crate::App;

pub(crate) async fn logged(State(app): State<Arc<App>>, request: Request, next: Next) -> Response {
    let path = request.uri().path().to_string();
    if !path.starts_with("/api/") {
        return next.run(request).await;
    }
    let method = request.method().to_string();
    let started = now_ms();
    let response = next.run(request).await;
    let status = response.status().as_u16();
    let ended = now_ms();
    if let Some(line) = http_log_line(ended, &method, &path, status, (ended - started) as f64) {
        println!("{line}");
    }
    if path.starts_with("/api/boards/") || path.starts_with("/api/all-boards/tasks/") {
        let recorded = app
            .ctx
            .db
            .write(move |db| Ok(record_card_request(db, &method, &path, f64::from(status), ended as f64)))
            .await;
        // The request is answered either way: the register is a best effort.
        match recorded {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => eprintln!("[card-actions] not recorded: {error}"),
            Err(error) => eprintln!("[card-actions] not recorded: {error}"),
        }
    }
    response
}
