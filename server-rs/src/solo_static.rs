//! `/uploads/`, `/media/` and `/preview/` when this process is the whole server:
//! the disk branches of `server/routes/static-files.ts`. The access gate has
//! already judged the request.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Body;
use hyper::header::{CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_SECURITY_POLICY, CONTENT_TYPE, X_CONTENT_TYPE_OPTIONS};
use hyper::{Method, Response, StatusCode};
use tokio::io::AsyncReadExt;
use topics_server_files::host::ServerHost;
use topics_server_files::{paths, served};

use crate::App;

/// `ACTIVE_CONTENT_MIMES` of `server/lib/served-file-headers.ts`.
const ACTIVE: [&str; 10] = [
    "text/html", "application/xhtml+xml", "image/svg+xml", "application/xml", "text/xml",
    "application/javascript", "text/javascript", "application/x-javascript", "application/xslt+xml", "text/vtt",
];

fn bare(mime: &str) -> &str {
    mime.split(';').next().unwrap_or_default().trim()
}

fn disposition_name(path: &str) -> String {
    let name = path.rsplit('/').next().filter(|n| !n.is_empty()).unwrap_or("file");
    name.replace(['"', '\\', '\r', '\n'], "_")
}

fn text(status: StatusCode, body: &'static str) -> Response<Body> {
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = status;
    response.headers_mut().insert(CONTENT_TYPE, hyper::header::HeaderValue::from_static("text/plain;charset=utf-8"));
    response
}

/// The file, streamed; `None` when the path is not a regular file.
async fn file(path: &Path, headers: Vec<(hyper::header::HeaderName, String)>) -> Option<Response<Body>> {
    let meta = tokio::fs::metadata(path).await.ok().filter(|m| m.is_file())?;
    let Ok(open) = tokio::fs::File::open(path).await else { return Some(text(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error")) };
    let body = Body::from_stream(futures_util::stream::try_unfold(open.take(meta.len()), |mut rest| async move {
        let mut chunk = vec![0u8; 64 * 1024];
        let read = rest.read(&mut chunk).await?;
        chunk.truncate(read);
        Ok::<_, std::io::Error>((read > 0).then(|| (bytes::Bytes::from(chunk), rest)))
    }));
    let mut response = Response::new(body);
    for (name, value) in headers.into_iter().chain([(CONTENT_LENGTH, meta.len().to_string())]) {
        if let Ok(value) = value.parse() {
            response.headers_mut().insert(name, value);
        }
    }
    Some(response)
}

async fn upload(uploads: &Path, pathname: &str, rest: &str) -> Response<Body> {
    let wanted = paths::resolve(&format!("{}/{rest}", paths::text(uploads)));
    if !paths::is_inside(&wanted, uploads) {
        return text(StatusCode::FORBIDDEN, "Forbidden");
    }
    let full = served::mime_type(&paths::text(&wanted));
    let mime = bare(&full).to_ascii_lowercase();
    let active = ACTIVE.contains(&mime.as_str());
    let inline = !active && (["image/", "video/", "audio/"].iter().any(|p| mime.starts_with(p)) || mime == "application/pdf");
    let mut headers = vec![
        (CONTENT_TYPE, if active { "application/octet-stream".to_string() } else { mime }),
        (CACHE_CONTROL, "public, max-age=3600".to_string()),
        (X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
        (CONTENT_DISPOSITION, if inline { "inline".to_string() } else { format!("attachment; filename=\"{}\"", disposition_name(pathname)) }),
    ];
    if active {
        headers.push((CONTENT_SECURITY_POLICY, "sandbox".to_string()));
    }
    file(&wanted, headers).await.unwrap_or_else(|| text(StatusCode::NOT_FOUND, "Not Found"))
}

async fn media(base: &Path, pathname: &str, rest: &str) -> Response<Body> {
    let wanted = paths::resolve(&format!("{}/{rest}", paths::text(base)));
    if wanted != base && !paths::is_inside(&wanted, base) {
        return text(StatusCode::NOT_FOUND, "Not Found");
    }
    // What a headless page downloaded is never rendered on this origin.
    let headers = if pathname.starts_with("/media/browser/downloads/") {
        vec![
            (CONTENT_TYPE, "application/octet-stream".to_string()),
            (CONTENT_DISPOSITION, format!("attachment; filename=\"{}\"", disposition_name(pathname))),
            (X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
            (CONTENT_SECURITY_POLICY, "sandbox".to_string()),
            (CACHE_CONTROL, "private, no-store".to_string()),
        ]
    } else {
        vec![(CONTENT_TYPE, served::mime_type(&paths::text(&wanted))), (CACHE_CONTROL, "public, max-age=86400".to_string())]
    };
    file(&wanted, headers).await.unwrap_or_else(|| text(StatusCode::NOT_FOUND, "Not Found"))
}

/// `decodeURIComponent`; `None` where it would throw.
fn percent_decode(raw: &str) -> Option<String> {
    let mut out = Vec::with_capacity(raw.len());
    let mut bytes = raw.bytes();
    while let Some(byte) = bytes.next() {
        if byte != b'%' {
            out.push(byte);
            continue;
        }
        let pair = [bytes.next()?, bytes.next()?];
        if !pair.iter().all(u8::is_ascii_hexdigit) {
            return None;
        }
        out.push(u8::from_str_radix(std::str::from_utf8(&pair).ok()?, 16).ok()?);
    }
    String::from_utf8(out).ok()
}

async fn preview(host: Arc<ServerHost>, rest: &str) -> Response<Body> {
    let Some(mut wanted) = percent_decode(rest) else { return text(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error") };
    if !wanted.starts_with('/') {
        wanted.insert(0, '/');
    }
    let resolved = paths::resolve(&wanted);
    if paths::text(&resolved) != wanted || wanted.contains("..") || wanted.contains('\0') {
        return text(StatusCode::FORBIDDEN, "Forbidden");
    }
    // Reads the database and the disk: off the threads that move bytes.
    let checked = resolved.clone();
    if !tokio::task::spawn_blocking(move || served::may_preview(host.as_ref(), &checked)).await.unwrap_or(false) {
        eprintln!("[Security] Preview path denied: {}", resolved.display());
        return text(StatusCode::FORBIDDEN, "Forbidden");
    }
    let mime = served::mime_type(&paths::text(&resolved));
    let mut headers = vec![(X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()), (CACHE_CONTROL, "no-cache".to_string())];
    if ACTIVE.contains(&bare(&mime)) {
        headers.push((CONTENT_SECURITY_POLICY, "sandbox allow-scripts allow-forms allow-popups".to_string()));
    }
    headers.push((CONTENT_TYPE, mime));
    file(&resolved, headers).await.unwrap_or_else(|| text(StatusCode::NOT_FOUND, "Not Found"))
}

/// The answer for a path served from disk, `None` for any other request.
pub async fn answer(app: &App, method: Method, pathname: String) -> Option<Response<Body>> {
    if method != Method::GET && method != Method::HEAD {
        return None;
    }
    let pathname = pathname.as_str();
    let host = || app.solo.as_ref()?.services.find::<ServerHost>();
    if let Some(rest) = pathname.strip_prefix("/uploads/") {
        let uploads: PathBuf = host()?.state.join("uploads");
        return Some(upload(&uploads, pathname, rest).await);
    }
    if let Some(rest) = pathname.strip_prefix("/media/").filter(|_| !pathname.contains("..")) {
        let base = host()?.app_data.join("media");
        return Some(media(&base, pathname, rest).await);
    }
    let rest = pathname.strip_prefix("/preview")?.strip_prefix('/')?;
    Some(preview(host()?, rest).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn an_upload_that_would_run_on_this_origin_is_sandboxed_and_a_way_out_is_refused() {
        let dir = std::env::temp_dir().join(format!("solo-static-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.svg"), "<svg/>").unwrap();
        let svg = upload(&dir, "/uploads/a.svg", "a.svg").await;
        assert_eq!(svg.headers()[CONTENT_TYPE], "application/octet-stream");
        assert_eq!(svg.headers()[CONTENT_SECURITY_POLICY], "sandbox");
        assert_eq!(svg.headers()[CONTENT_DISPOSITION], "attachment; filename=\"a.svg\"");
        assert_eq!(upload(&dir, "/uploads/x", "../x").await.status(), StatusCode::FORBIDDEN);
        assert_eq!(upload(&dir, "/uploads/none", "none").await.status(), StatusCode::NOT_FOUND);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
