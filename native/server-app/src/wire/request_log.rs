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
    if by_a_person(&method, &path, request.headers().get("x-topics-action-origin").and_then(|v| v.to_str().ok())) {
        topics_server_core::background::person_acted();
    }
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

/// Somebody is at a window: a message sent, a button of the interface, a tab moved or opened. What windows and agents ask by themselves does not count.
fn by_a_person(method: &str, path: &str, origin: Option<&str>) -> bool {
    if method == "GET" {
        return false;
    }
    origin == Some("interface") || path.starts_with("/api/ui-state")
}

#[cfg(test)]
mod tests {
    use super::by_a_person;

    /// @covers PERF-ROUNDS-01
    #[test]
    fn a_window_that_only_listens_is_nobody_at_work() {
        assert!(by_a_person("PUT", "/api/ui-state/tabs", None));
        assert!(by_a_person("POST", "/api/chat", Some("interface")));
        assert!(by_a_person("POST", "/api/boards/b/tasks/t/review", Some("interface")));
        assert!(!by_a_person("GET", "/api/ui-state", Some("interface")));
        assert!(!by_a_person("POST", "/api/topics-tools/call", None));
        assert!(!by_a_person("POST", "/api/sessions/topic%3Aa/ask-user", None));
    }
}
