//! `server/routes/client-trace.ts`, `calendar.ts` and `views.ts`.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::extract::{Extension, Request};
use axum::http::header;
use axum::response::Response;
use axum::routing::{any, get, post};
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::{js, Ctx};
use topics_server_files::host::ServerHost;
use topics_server_files::{served, Host};
use topics_server_prefs::js::{decode_uri_component, origin, query_param, trim};
use topics_server_prefs::views::{self, html::Language};
use topics_server_prefs::{calendar, client_trace};

use super::http;
use crate::App;

pub fn router() -> Router<Ctx> {
    Router::new()
        // Every method is the route's: all but POST get its 405.
        .route("/api/client-trace", any(trace))
        .route("/api/calendar/agenda", get(agenda).fallback(http::unmatched))
        .route("/api/calendar/probe", post(probe).fallback(http::unmatched))
        .route("/api/sessions/{key}/views", post(publish).fallback(http::unmatched))
        .route("/api/views", get(view_list).fallback(http::unmatched))
        .route("/api/views/{id}", get(view).fallback(http::unmatched))
        .route("/api/views/{id}/app", get(view_app).fallback(http::unmatched))
}

async fn trace(request: Request) -> Response {
    if request.method() != axum::http::Method::POST {
        return http::error(405, "Method not allowed");
    }
    let (parts, bytes) = match http::read(request, client_trace::MAX_BODY_BYTES).await {
        Ok(read) => read,
        Err(response) => return response,
    };
    let body = http::parse(&bytes).unwrap_or(Value::Null);
    let client = parts.headers.get("x-client-id").map(|v| v.as_bytes());
    let Some(lines) = client_trace::lines(&body, client) else { return http::error(400, "Expected { events: [{ at, event, fields }] }, 1 to 50 events") };
    client_trace::write(&lines, js::now_ms());
    http::no_content()
}

async fn agenda(ctx: Ctx, request: Request) -> Response {
    let force = query_param(request.uri().query(), "force").as_deref() == Some("1");
    match ctx.db.read(calendar::config).await {
        Ok(config) => http::ok(calendar::agenda_served(config, force, js::now_ms()).await),
        Err(why) => http::db_failed(why),
    }
}

async fn probe(ctx: Ctx, request: Request) -> Response {
    let (_, bytes) = match http::read(request, http::BODY_CAP).await {
        Ok(read) => read,
        Err(response) => return response,
    };
    let Some(body) = http::parse(&bytes) else { return http::json(400, json!({ "ok": false, "error": "Invalid JSON body" })) };
    let Some(url) = body["url"].as_str().filter(|u| !trim(u).is_empty()) else {
        return http::json(400, json!({ "ok": false, "error": "expected a calendar feed URL" }));
    };
    let zone = ctx.db.read(calendar::config).await.ok().and_then(|c| c.time_zone);
    http::ok(calendar::probe_served(url, zone.as_deref(), js::now_ms()).await)
}

fn views_dir(ctx: &Ctx) -> PathBuf {
    ctx.data_dir.join("views")
}

/// A tunnel that only has the plain listener never carries TLS.
fn client_speaks_tls(tls: bool, via_tunnel: bool, tls_tunnel: Option<String>) -> bool {
    tls && !(via_tunnel && tls_tunnel.is_none_or(|port| port.is_empty()))
}

/// `publicUrl(req).origin`: `http` or `https` as the client spoke it, and the `Host`.
fn public_origin(app: &App, ctx: &Ctx, request: &Request) -> Option<String> {
    let tls_dir = std::env::var_os("TOPICS_TLS_DIR").filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| app.root.join("certs"));
    let tls = std::env::var_os("NO_TLS").is_none_or(|v| v.is_empty()) && tls_dir.is_dir();
    let tls = client_speaks_tls(tls, ctx.caller.via_tunnel, std::env::var("TOPICS_TUNNEL_PORT").ok());
    origin(tls, http::header_text(request.headers(), header::HOST.as_str())?)
}

/// `isPathAllowed`: the uploads, the context files and the media of the app, a link
/// there followed as `/media/` follows it.
fn path_allowed(host: &ServerHost, path: &Path) -> bool {
    host.media_dirs().iter().any(|base| topics_server_core::paths::is_inside(path, base)) && served::may_serve(host, path)
}

/// A photo of this computer travels inside the document, within a budget.
fn local_images(host: Option<Arc<ServerHost>>) -> impl FnMut(&str) -> Option<String> {
    const EACH: u64 = 400 * 1024;
    let mut budget: u64 = 3 * 1024 * 1024;
    move |src: &str| {
        let path = topics_server_core::paths::resolve(src);
        let mime = match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
            "jpg" | "jpeg" => "image/jpeg",
            "png" => "image/png",
            "webp" => "image/webp",
            "gif" => "image/gif",
            _ => return None,
        };
        if !host.as_ref().is_some_and(|host| path_allowed(host, &path)) {
            return None;
        }
        let size = std::fs::metadata(&path).ok()?.len();
        if size > EACH || size > budget {
            return None;
        }
        budget -= size;
        Some(format!("data:{mime};base64,{}", base64(&std::fs::read(&path).ok()?)))
    }
}

fn base64(bytes: &[u8]) -> String {
    let mut out = topics_server_prefs::ids::base64url(bytes).replace('-', "+").replace('_', "/");
    while out.len() % 4 != 0 {
        out.push('=');
    }
    out
}

/// A value or a currency only JavaScript formats.
fn not_drawn() -> Response {
    http::not_wired("server-prefs::views (a value only JavaScript formats)")
}

async fn publish(ctx: Ctx, Extension(app): Extension<Arc<App>>, request: Request) -> Response {
    let declared: u64 = http::header_text(request.headers(), header::CONTENT_LENGTH.as_str()).and_then(|v| v.parse().ok()).unwrap_or(0);
    if declared > views::MAX_BODY_BYTES {
        return http::error(413, &format!("view too large ({declared} bytes, max {})", views::MAX_BODY_BYTES));
    }
    let Some(session) = request.uri().path().rsplit('/').nth(1).and_then(decode_uri_component) else { return http::failed("views", "URI malformed") };
    let language = Language::of(query_param(request.uri().query(), "lang").as_deref());
    let Some(origin) = public_origin(&app, &ctx, &request) else { return http::failed("views", "no Host") };
    let (_, bytes) = match http::read(request, http::BODY_CAP).await {
        Ok(read) => read,
        Err(response) => return response,
    };
    let Some(body) = http::parse(&bytes) else { return http::error(400, "body must be JSON") };
    let topic = ctx
        .db
        .read(move |db| {
            let found = topics_server_prefs::db::rows(db, "SELECT id FROM topics WHERE session_key = ? LIMIT 1", [session])?;
            Ok(found.first().and_then(|r| r[0].as_str()).map(str::to_string))
        })
        .await;
    let topic = match topic {
        Ok(topic) => topic,
        Err(why) => return http::db_failed(why),
    };
    let mut local = local_images(app.services.find());
    match views::publish(&views_dir(&ctx), &body, topic.as_deref(), &origin, language, js::now_ms(), Some(&mut local)) {
        Ok(published) => http::json(published.status, published.body),
        Err(_) => not_drawn(),
    }
}

async fn view_list(ctx: Ctx, request: Request) -> Response {
    match views::list(&views_dir(&ctx), query_param(request.uri().query(), "limit").as_deref()) {
        Ok(found) => http::ok(found),
        Err(_) => http::failed("views", "a stored view cannot be listed"),
    }
}

fn stored(ctx: &Ctx, id: &str) -> Option<views::Stored> {
    // A file that does not read is a view that is not there.
    views::read(&views_dir(ctx), &decode_uri_component(id)?).ok().flatten()
}

async fn view(ctx: Ctx, request: Request) -> Response {
    match stored(&ctx, request.uri().path().rsplit('/').next().unwrap_or("")) {
        Some(view) => http::ok(view.json()),
        None => http::error(404, "view not found"),
    }
}

async fn view_app(ctx: Ctx, Extension(app): Extension<Arc<App>>, request: Request) -> Response {
    let Some(view) = stored(&ctx, request.uri().path().rsplit('/').nth(1).unwrap_or("")) else { return http::error(404, "view not found") };
    let language = Language::of(query_param(request.uri().query(), "lang").as_deref());
    let Some(origin) = public_origin(&app, &ctx, &request) else { return http::failed("views", "no Host") };
    let mut local = local_images(app.services.find());
    match views::app_of(&view, &origin, language, Some(&mut local)) {
        Ok(drawn) => http::ok(drawn),
        Err(_) => not_drawn(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers PROJECT-11
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_picture_of_a_document_follows_no_link_out_of_the_media() {
        use std::os::unix::fs::symlink;
        let app = crate::wire::nodes::test_app("document-pictures");
        let host = app.services.find::<ServerHost>().expect("the host");
        let (uploads, outside) = (host.uploads_dir(), app.ctx.home.join("private"));
        let mirror = app.ctx.home.join("archive/uploads/moved");
        for dir in [&uploads, &outside, &mirror] {
            std::fs::create_dir_all(dir).unwrap();
        }
        for file in [uploads.join("own.png"), outside.join("card.png"), mirror.join("old.png")] {
            std::fs::write(file, "png").unwrap();
        }
        symlink(outside.join("card.png"), uploads.join("card.png")).unwrap();
        symlink(&outside, uploads.join("out")).unwrap();
        symlink(&mirror, uploads.join("moved")).unwrap();
        let mut picture = local_images(Some(host));
        let mut shown = |file: &str| picture(&uploads.join(file).to_string_lossy()).is_some();
        assert!(shown("own.png") && shown("moved/old.png"), "what is there, and old media moved and linked back");
        assert!(!shown("card.png") && !shown("out/card.png"), "a link that leads out");
        assert!(picture(&outside.join("card.png").to_string_lossy()).is_none(), "never a file outside the media");
    }

    #[test]
    fn a_client_of_the_plain_tunnel_door_is_told_http() {
        assert!(client_speaks_tls(true, false, None));
        assert!(client_speaks_tls(true, true, Some("4400".into())));
        assert!(!client_speaks_tls(true, true, None));
        assert!(!client_speaks_tls(false, false, None));
    }
}
