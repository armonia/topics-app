//! The proxy of `server/routes/hub.ts`: `/api/hub/*` and `/api/switchboard/*`
//! reach the two local services through this server, which is the only address a
//! window or a phone has. The body is streamed, so an open event stream stays
//! open for as long as the client listens.

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::http::{header, HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::Router;
use serde_json::json;
use topics_server_core::{Ctx, Reply};
use topics_server_system_around::api::sender_allowed;

use crate::wire::chat_around::person::Person;
use crate::App;

/// How long an upstream may take to send its headers.
const HEADERS_TIMEOUT: Duration = Duration::from_secs(10);
const FORWARDED_REQUEST_HEADERS: [&str; 3] = ["content-type", "accept", "last-event-id"];

#[derive(Clone, Copy)]
pub(super) enum Upstream {
    Hub,
    Switchboard,
}

impl Upstream {
    fn name(self) -> &'static str {
        match self {
            Self::Hub => "hub",
            Self::Switchboard => "switchboard",
        }
    }

    /// `upstreamBase`: the variable, else the usual local address. An isolated
    /// test instance has none.
    pub(super) fn base(self) -> Option<String> {
        let (variable, usual) = match self {
            Self::Hub => ("TOPICS_HUB_URL", "http://127.0.0.1:3360"),
            Self::Switchboard => ("TOPICS_SWITCHBOARD_URL", "http://127.0.0.1:3335"),
        };
        let explicit = std::env::var(variable).ok().map(|v| v.trim().trim_end_matches('/').to_string()).filter(|v| !v.is_empty());
        explicit.or_else(|| (!std::env::var("TOPICS_E2E").is_ok_and(|v| v == "1")).then(|| usual.to_string()))
    }
}

/// One client, which never follows a redirect: it would leave this server.
pub(super) fn client() -> Option<reqwest::Client> {
    static CLIENT: OnceLock<Option<reqwest::Client>> = OnceLock::new();
    CLIENT.get_or_init(|| crate::outbound_client::client_builder().redirect(reqwest::redirect::Policy::none()).build().ok()).clone()
}

/// `safeRest`: nothing that climbs out of the upstream's `/api/`.
fn safe_rest(rest: &str) -> bool {
    rest.bytes().all(|b| b.is_ascii_alphanumeric() || b"._~-/".contains(&b))
        && !rest.starts_with('/')
        && !rest.contains("//")
        && rest.split('/').all(|s| s != ".." && s != ".")
}

/// `isCapWrite`: the bridged write that holds the weekly caps.
fn is_cap_write(rest: &str, method: &Method) -> bool {
    method != Method::GET && method != Method::HEAD && rest.trim_end_matches('/').eq_ignore_ascii_case("project-settings")
}

/// Spending a reset goes through `/api/account-resets/use` and its checks only.
fn is_reset_write(rest: &str, method: &Method) -> bool {
    method != Method::GET && method != Method::HEAD && rest.to_ascii_lowercase().starts_with("reset-credits")
}

fn refused(status: StatusCode, upstream: Upstream, error: String) -> Response {
    Reply::json_status(status.as_u16(), json!({ "error": error, "upstream": upstream.name() }))
}

async fn forward(app: Arc<App>, ctx: Ctx, upstream: Upstream, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let name = upstream.name();
    // The path as it was sent: a decoded one would let `%2F` slip past the check.
    let rest = uri.path().strip_prefix("/api/").and_then(|p| p.strip_prefix(name)).and_then(|p| p.strip_prefix('/')).unwrap_or("");
    if !safe_rest(rest) {
        return refused(StatusCode::BAD_REQUEST, upstream, "invalid path".into());
    }
    if is_reset_write(rest, &method) {
        return refused(StatusCode::FORBIDDEN, upstream, "use /api/account-resets/use".into());
    }
    if is_cap_write(rest, &method) {
        let role = ctx.caller.role.map(|_| if ctx.caller.is_owner() { "owner" } else { "guest" });
        if !sender_allowed(role, None) {
            return Reply::json_status(403, json!({ "error": "owner only" }));
        }
        let target = uri.path_and_query().map(|p| p.as_str()).unwrap_or_default();
        if !tokio::task::block_in_place(|| Person::new(&app, &ctx).own_setting(method.as_str(), target, &headers, &body)) {
            return Reply::json_status(403, Person::only_body("changing a project's weekly budget"));
        }
    }
    let Some(base) = upstream.base() else {
        return refused(StatusCode::SERVICE_UNAVAILABLE, upstream, format!("{name} not available on this server"));
    };
    let search = uri.query().filter(|q| !q.is_empty()).map(|q| format!("?{q}")).unwrap_or_default();
    let unreachable = |status, why: String| refused(status, upstream, format!("{name} not reachable at {base}: {why}"));
    let Some(client) = client() else { return unreachable(StatusCode::BAD_GATEWAY, "no HTTP client".into()) };
    let mut request = client.request(method.clone(), format!("{base}/api/{rest}{search}"));
    for wanted in FORWARDED_REQUEST_HEADERS {
        if let Some(value) = headers.get(wanted) {
            request = request.header(wanted, value.clone());
        }
    }
    if method != Method::GET && method != Method::HEAD {
        request = request.body(body);
    }
    let answered = match tokio::time::timeout(HEADERS_TIMEOUT, request.send()).await {
        Err(_) => return unreachable(StatusCode::GATEWAY_TIMEOUT, format!("timed out after {} ms", HEADERS_TIMEOUT.as_millis())),
        Ok(Err(error)) => return unreachable(StatusCode::BAD_GATEWAY, error.to_string()),
        Ok(Ok(answered)) => answered,
    };
    let status = answered.status();
    // A write the hub accepted is read back before the answer leaves.
    if matches!(upstream, Upstream::Hub) && method != Method::GET && method != Method::HEAD && status.is_success() {
        super::hub_live::Feed::read_back(&app).await;
    }
    // A redirect points at the upstream's own host: the browser would leave.
    if status.is_redirection() {
        return refused(StatusCode::BAD_GATEWAY, upstream, format!("{name} answered a redirect ({})", status.as_u16()));
    }
    let kind = answered.headers().get(header::CONTENT_TYPE).cloned();
    let mut response = (status, [(header::CACHE_CONTROL, "no-store")], Body::new(reqwest::Body::from(answered))).into_response();
    match kind {
        Some(kind) => response.headers_mut().insert(header::CONTENT_TYPE, kind),
        None => response.headers_mut().remove(header::CONTENT_TYPE),
    };
    response
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let mut router = Router::new();
    for upstream in [Upstream::Hub, Upstream::Switchboard] {
        let app = app.clone();
        router = router.route(
            &format!("/api/{}/{{*rest}}", upstream.name()),
            any(move |ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes| {
                forward(app.clone(), ctx, upstream, method, uri, headers, body)
            }),
        );
    }
    router
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_cannot_climb_out_of_the_upstream() {
        for bad in ["..", "a/../b", "/etc", "a//b", "a%2Fb", "a b", "./a"] {
            assert!(!safe_rest(bad), "{bad}");
        }
        assert!(safe_rest("sessions/a-1.json"));
        assert!(is_cap_write("project-settings/", &Method::PUT));
        assert!(!is_cap_write("project-settings", &Method::GET));
        assert!(is_reset_write("reset-credits/use", &Method::POST));
        assert!(!is_reset_write("overview", &Method::POST));
    }
}
