//! `/uploads/`, `/media/` and `/preview/` when this process is the whole server:
//! the disk branches of `server/routes/static-files.ts`. The access gate has
//! already judged the request.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Body;
use hyper::header::{CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_SECURITY_POLICY, CONTENT_TYPE, X_CONTENT_TYPE_OPTIONS};
use hyper::{Method, Response, StatusCode};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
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

/// What a `Range` header asks of a file of `size` bytes. Bun slices the files it
/// serves by itself; a header it cannot use answers the whole file.
#[derive(Debug, PartialEq)]
enum Slice {
    Whole,
    Part(u64, u64),
    Beyond,
}

fn slice_of(range: Option<&str>, size: u64) -> Slice {
    let Some((from, to)) = range.and_then(|r| r.trim().strip_prefix("bytes=")).and_then(|r| r.split_once('-')) else { return Slice::Whole };
    let number = |text: &str| text.trim().parse::<u64>().ok();
    let (start, end) = match (number(from), number(to)) {
        (Some(start), end) if to.trim().is_empty() || end.is_some() => (start, end.unwrap_or(u64::MAX)),
        // The last `n` bytes.
        (None, Some(n)) if from.trim().is_empty() && n > 0 => (size.saturating_sub(n), u64::MAX),
        _ => return Slice::Whole,
    };
    match () {
        _ if start >= size => Slice::Beyond,
        _ if end < start => Slice::Whole,
        _ => Slice::Part(start, end.min(size - 1)),
    }
}

/// The file, or the part asked of it, streamed; `None` when the path is not a regular file.
async fn file(path: &Path, range: Option<&str>, headers: Vec<(hyper::header::HeaderName, String)>) -> Option<Response<Body>> {
    let meta = tokio::fs::metadata(path).await.ok().filter(|m| m.is_file())?;
    let Ok(mut open) = tokio::fs::File::open(path).await else { return Some(text(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error")) };
    let size = meta.len();
    let (status, start, length, content_range) = match slice_of(range, size) {
        Slice::Whole => (StatusCode::OK, 0, size, None),
        Slice::Part(start, end) => (StatusCode::PARTIAL_CONTENT, start, end - start + 1, Some(format!("bytes {start}-{end}/{size}"))),
        Slice::Beyond => (StatusCode::RANGE_NOT_SATISFIABLE, 0, 0, Some(format!("bytes */{size}"))),
    };
    if start > 0 && open.seek(std::io::SeekFrom::Start(start)).await.is_err() {
        return Some(text(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error"));
    }
    let body = Body::from_stream(futures_util::stream::try_unfold(open.take(length), |mut rest| async move {
        let mut chunk = vec![0u8; 64 * 1024];
        let read = rest.read(&mut chunk).await?;
        chunk.truncate(read);
        Ok::<_, std::io::Error>((read > 0).then(|| (bytes::Bytes::from(chunk), rest)))
    }));
    let mut response = Response::new(body);
    *response.status_mut() = status;
    let sliced = content_range.map(|value| (CONTENT_RANGE, value));
    for (name, value) in headers.into_iter().chain([(CONTENT_LENGTH, length.to_string())]).chain(sliced) {
        if let Ok(value) = value.parse() {
            response.headers_mut().insert(name, value);
        }
    }
    Some(response)
}

async fn upload(uploads: &Path, pathname: &str, rest: &str, range: Option<&str>) -> Response<Body> {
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
    file(&wanted, range, headers).await.unwrap_or_else(|| text(StatusCode::NOT_FOUND, "Not Found"))
}

async fn media(base: &Path, pathname: &str, rest: &str, range: Option<&str>) -> Response<Body> {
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
    file(&wanted, range, headers).await.unwrap_or_else(|| text(StatusCode::NOT_FOUND, "Not Found"))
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

async fn preview(host: Arc<ServerHost>, rest: &str, range: Option<&str>) -> Response<Body> {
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
    // The source of an HTML page is read from here: it says which file it is, as `/api/files/content` does.
    if let Ok(real) = paths::real(&resolved) {
        headers.push((hyper::header::HeaderName::from_static("x-real-path"), paths::encode_uri_component(&paths::text(&real))));
    }
    file(&resolved, range, headers).await.unwrap_or_else(|| text(StatusCode::NOT_FOUND, "Not Found"))
}

/// Whether the file is where its road says: reads the disk, off the threads that move bytes.
async fn stays(host: Arc<ServerHost>, base: &Path, rest: &str) -> bool {
    let wanted = paths::resolve(format!("{}/{rest}", paths::text(base)));
    tokio::task::spawn_blocking(move || served::may_serve(host.as_ref(), &wanted)).await.unwrap_or(false)
}

/// The answer for a path served from disk, `None` for any other request.
pub async fn answer(app: &App, method: Method, pathname: String, range: Option<String>) -> Option<Response<Body>> {
    if method != Method::GET && method != Method::HEAD {
        return None;
    }
    let pathname = pathname.as_str();
    let range = range.as_deref();
    let host = || app.solo.as_ref()?.services.find::<ServerHost>();
    if let Some(rest) = pathname.strip_prefix("/uploads/") {
        let uploads: PathBuf = host()?.state.join("uploads");
        if !stays(host()?, &uploads, rest).await {
            return Some(text(StatusCode::FORBIDDEN, "Forbidden"));
        }
        return Some(upload(&uploads, pathname, rest, range).await);
    }
    if let Some(rest) = pathname.strip_prefix("/media/").filter(|_| !pathname.contains("..")) {
        let base = host()?.app_data.join("media");
        if !stays(host()?, &base, rest).await {
            return Some(text(StatusCode::NOT_FOUND, "Not Found"));
        }
        return Some(media(&base, pathname, rest, range).await);
    }
    let rest = pathname.strip_prefix("/preview")?.strip_prefix('/')?;
    Some(preview(host()?, rest, range).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn an_upload_that_would_run_on_this_origin_is_sandboxed_and_a_way_out_is_refused() {
        let dir = std::env::temp_dir().join(format!("solo-static-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.svg"), "<svg/>").unwrap();
        let svg = upload(&dir, "/uploads/a.svg", "a.svg", None).await;
        assert_eq!(svg.headers()[CONTENT_TYPE], "application/octet-stream");
        assert_eq!(svg.headers()[CONTENT_SECURITY_POLICY], "sandbox");
        assert_eq!(svg.headers()[CONTENT_DISPOSITION], "attachment; filename=\"a.svg\"");
        assert_eq!(upload(&dir, "/uploads/x", "../x", None).await.status(), StatusCode::FORBIDDEN);
        assert_eq!(upload(&dir, "/uploads/none", "none", None).await.status(), StatusCode::NOT_FOUND);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_range_is_a_slice_and_a_header_that_cannot_be_used_is_the_whole_file() {
        assert_eq!(slice_of(Some("bytes=10-19"), 1000), Slice::Part(10, 19));
        assert_eq!(slice_of(Some("bytes=990-"), 1000), Slice::Part(990, 999));
        assert_eq!(slice_of(Some("bytes=-5"), 1000), Slice::Part(995, 999));
        assert_eq!(slice_of(Some("bytes=5000-"), 1000), Slice::Beyond);
        assert_eq!(slice_of(Some("bytes=0-"), 0), Slice::Beyond);
        for header in [None, Some("items=1-2"), Some("bytes=a-b"), Some("bytes=5-2"), Some("bytes=0-1,3-4")] {
            assert_eq!(slice_of(header, 1000), Slice::Whole, "{header:?}");
        }
    }
}
