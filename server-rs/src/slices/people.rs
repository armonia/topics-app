//! Slice "people": `native/server-people` behind HTTP (access, people and
//! profile, part of S6). The library decides every answer; here is the request
//! off the wire and the response onto it. The registry has already asked the gate
//! and will compress and add the desktop CORS headers.

use axum::body::Body;
use axum::extract::Request;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::Response;
use axum::routing::{on, MethodFilter};
use axum::Router;
use serde_json::Value;
use topics_server_core::{js, Ctx, Reply, Slice};
use topics_server_people as people;

const GET: MethodFilter = MethodFilter::GET;
const WRITE: MethodFilter = MethodFilter::POST.or(MethodFilter::DELETE);

/// What `people::handle` answers. Any other method of these paths is Bun's.
const ROUTES: &[(MethodFilter, &str)] = &[
    (GET, "/api/auth/session"),
    (GET, "/api/auth/subjects"),
    (GET, "/api/auth/me"),
    (GET, "/api/auth/orgs"),
    (GET, "/api/auth/orgs/{org}/members"),
    (GET, "/api/auth/share-links"),
    (GET, "/api/auth/shares"),
    (GET, "/api/friendships"),
    (GET, "/api/people"),
    (GET, "/api/people/{id}"),
    (WRITE, "/api/people/{id}/friend"),
    (MethodFilter::POST, "/api/people/{id}/friend/accept"),
    (MethodFilter::POST, "/api/people/{id}/friend/decline"),
    (WRITE, "/api/people/{id}/follow"),
    (GET, "/api/people/{id}/followers"),
    (GET, "/api/people/{id}/following"),
    (GET, "/api/people/{id}/privacy"),
    (GET, "/api/profile/owner"),
    (GET, "/api/profile/stats"),
    (GET, "/api/profile/banner.svg"),
];

pub struct People;

impl Slice for People {
    fn id(&self) -> &str {
        "people"
    }

    fn router(&self) -> Router<Ctx> {
        let account = (!environment_is_partial()).then_some((GET, "/api/auth/account"));
        ROUTES.iter().copied().chain(account).fold(Router::new(), |router, (method, path)| router.route(path, on(method, answer)))
    }

    fn owned_tables(&self) -> &'static [&'static str] {
        people::OWNED_TABLES
    }
}

/// Bun also reads the `.env` files of its checkout; a front that started Bun
/// itself did not, so it cannot tell whether the account service is configured.
fn environment_is_partial() -> bool {
    let started_by_bun = std::env::var_os("TOPICS_FRONT_UPSTREAM_PORT").is_some();
    let root = std::env::var_os("TOPICS_FRONT_ROOT").map(std::path::PathBuf::from).or_else(|| std::env::current_dir().ok()).unwrap_or_default();
    !started_by_bun && [".env", ".env.local", ".env.production", ".env.production.local"].iter().any(|name| root.join(name).exists())
}

/// One request, owned: it travels to a blocking thread.
#[derive(Clone)]
struct Asked {
    method: String,
    path: String,
    query: Option<String>,
    cookie: Option<String>,
    device: Option<String>,
    loopback: bool,
}

async fn run(ctx: &Ctx, asked: Asked, github: Option<Value>) -> Option<people::Outcome> {
    let writes = people::writes(&asked.method, &asked.path);
    let work = move |db: &topics_server_core::rusqlite::Connection| {
        let env = people::Env { account_url: std::env::var("TOPICS_ACCOUNT_URL").ok(), now_ms: js::now_ms(), github };
        let request = people::Request {
            method: &asked.method,
            path: &asked.path,
            query: asked.query.as_deref(),
            device_id: asked.device.as_deref(),
            loopback: asked.loopback,
            cookie: asked.cookie.as_deref(),
        };
        Ok(people::handle(db, &env, &request))
    };
    let done = if writes { ctx.db.write(work).await } else { ctx.db.read(work).await };
    done.map_err(|error| eprintln!("[front] people: {error}")).ok()
}

/// Every `Cookie` line, joined as the gate and Bun's `Headers` read them.
fn cookies(headers: &HeaderMap) -> Option<String> {
    let all: Vec<_> = headers.get_all(header::COOKIE).iter().map(|v| String::from_utf8_lossy(v.as_bytes())).collect();
    (!all.is_empty()).then(|| all.join("; "))
}

async fn answer(ctx: Ctx, req: Request) -> Response {
    let asked = Asked {
        method: req.method().as_str().to_string(),
        path: req.uri().path().to_string(),
        query: req.uri().query().map(str::to_string),
        cookie: cookies(req.headers()),
        device: ctx.caller.device.clone(),
        loopback: !ctx.caller.via_tunnel && ctx.caller.is_loopback(),
    };
    let mut outcome = run(&ctx, asked.clone(), None).await;
    if outcome == Some(people::Outcome::RefreshGitHub) {
        outcome = run(&ctx, asked.clone(), Some(refreshed_github(&ctx, &asked.path).await)).await;
    }
    match outcome {
        Some(people::Outcome::Answer(reply)) => response(reply),
        _ => Reply::error(500, "Internal Server Error"),
    }
}

/// Bun is the writer of the GitHub cache: asking it for the person refreshes the
/// copy, and the copy does not depend on who asks. `Null` when Bun has none.
async fn refreshed_github(ctx: &Ctx, path: &str) -> Value {
    match ctx.bun.call("GET", path, Value::Null).await {
        Ok(reply) if reply.status == 200 => reply.body["github"].clone(),
        Ok(_) => Value::Null,
        Err(error) => {
            eprintln!("[front] people: {error}");
            Value::Null
        }
    }
}

fn response(reply: people::Reply) -> Response {
    let mut res = Response::new(Body::from(reply.bytes()));
    *res.status_mut() = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    res.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static(reply.content_type()));
    if let Some(cache) = reply.cache_control {
        res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
    }
    res
}

#[cfg(test)]
mod cookie_tests {
    use super::*;

    #[test]
    fn a_session_in_a_second_cookie_line_is_read() {
        let mut headers = HeaderMap::new();
        assert_eq!(cookies(&headers), None);
        headers.append(header::COOKIE, "a=b".parse().unwrap());
        headers.append(header::COOKIE, "topics_device=t".parse().unwrap());
        assert_eq!(cookies(&headers).as_deref(), Some("a=b; topics_device=t"));
    }
}
