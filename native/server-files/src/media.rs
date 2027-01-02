//! The routes of `server/routes/media.ts` that only touch files.

use std::fs;
use std::path::{Path, PathBuf};

use base64::Engine;
use serde_json::{json, Value};

use crate::files::part;
use crate::{field, fail, json_status, ok, paths, project_path, Answer, Body, ContextTopic, ContextTopics, FileSlice, FormPart, Host, Request, Response};

const MAX_UPLOAD: usize = 10 * 1024 * 1024;
const MULTIPART_SLACK: u64 = 64 * 1024;

const ACTIVE_MIMES: [&str; 7] = [
    "text/html", "application/xhtml+xml", "image/svg+xml", "text/javascript",
    "application/javascript", "application/x-javascript", "application/x-httpd-php",
];
const ACTIVE_EXTENSIONS: [&str; 13] = ["html", "htm", "xhtml", "shtml", "svg", "svgz", "js", "mjs", "cjs", "php", "phtml", "xsl", "xslt"];

pub(crate) fn route(host: &dyn Host, request: &Request, route: (&str, &str)) -> Option<Answer> {
    let handler: fn(&dyn Host, &Request) -> Answer = match route {
        ("GET", "/api/media-cleanup/removed") => removed,
        ("GET", "/api/media") => serve,
        ("POST", "/api/upload-image") => upload_image,
        ("POST", "/api/upload") => upload,
        // Without the topic store these two are not this library's to answer.
        ("DELETE", "/api/context-file") if host.context_topics().is_some() => delete_context_file,
        ("POST", "/api/context-upload") if host.context_topics().is_some() => context_upload,
        _ => return None,
    };
    Some(handler(host, request))
}

fn extension(path: &str) -> String {
    let name = path.rsplit(['/', '\\']).next().unwrap_or(path);
    match name.rfind('.') {
        Some(dot) if dot > 0 => name[dot + 1..].to_lowercase(),
        _ => String::new(),
    }
}

pub fn mime_type(path: &str) -> String {
    let found = match extension(path).as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "opus" => "audio/opus",
        "pdf" => "application/pdf",
        "json" => "application/json",
        "txt" => "text/plain",
        "md" => "text/markdown",
        "csv" => "text/csv",
        "html" => "text/html",
        "css" => "text/css",
        "js" => "application/javascript",
        "zip" => "application/zip",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        _ => "application/octet-stream",
    };
    // WebKit reads a text type without a charset as Latin-1.
    if found.starts_with("text/") || found == "application/json" || found == "application/javascript" {
        format!("{found}; charset=utf-8")
    } else {
        found.to_owned()
    }
}

fn normalize_mime(raw: &str) -> String {
    raw.split(';').next().unwrap_or_default().trim().to_lowercase()
}

/// The type policy of uploads: deny active content, admit the rest.
fn is_active(name: &str, declared: &str, served: &str) -> bool {
    let ext = extension(name);
    ACTIVE_MIMES.contains(&normalize_mime(declared).as_str())
        || ACTIVE_MIMES.contains(&normalize_mime(served).as_str())
        || ACTIVE_EXTENSIONS.contains(&ext.as_str())
        || ext == "htaccess"
}

fn removed_at(host: &dyn Host, path: &Path) -> Option<String> {
    let log = fs::read(host.app_data_dir().join("media-cleanup-log.json")).ok()?;
    let log: Value = serde_json::from_slice(&log).ok()?;
    log["removed"][paths::text(&paths::resolve(path))].as_str().map(str::to_owned)
}

fn removed(host: &dyn Host, request: &Request) -> Answer {
    let at = request.filled("path").and_then(|p| removed_at(host, Path::new(p)));
    Ok(ok(json!({ "removedAt": at })))
}

/// A file of the media folders, by where it really is. A link that leaves them is
/// followed only to the mirror of the same place (`…/media/<same path>`), which is
/// how old media moved to another disk and linked back keep opening. A link into a
/// known project is served by the project boundary, the caller's other question.
pub(crate) fn is_media_path(host: &dyn Host, path: &Path) -> bool {
    if paths::is_secret(&paths::text(path)) {
        return false;
    }
    let Some(real) = paths::real_for_new_entry(path).filter(|real| !paths::is_secret(&paths::text(real))) else { return false };
    let dirs = host.media_dirs();
    let stays = dirs.iter().any(|dir| paths::is_inside(&real, &paths::real_or_same(dir)));
    dirs.iter().filter(|dir| paths::is_inside(path, dir)).any(|dir| {
        let under: PathBuf = path.components().skip(dir.components().count()).collect();
        stays || dir.file_name().is_some_and(|name| real.ends_with(Path::new(name).join(under)))
    })
}

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
}

/// A refusal opened in the pane reaches a person: as JSON it reads as a blank page.
fn error_page(status: u16, path: &str, title: &str, detail: &str) -> Response {
    let page = include_str!("media-error.html")
        .replace("{title}", &escape_html(title))
        .replace("{path}", &escape_html(path))
        .replace("{detail}", &escape_html(detail));
    Response::new(status, vec![("content-type", "text/html; charset=utf-8".into())], page)
}

fn is_playable(content_type: &str) -> bool {
    content_type.starts_with("video/") || content_type.starts_with("audio/")
}

/// Is a clip asked for as a page? `Sec-Fetch-Dest` is only sent to trustworthy
/// origins: over plain http on the LAN the `Accept` header is all there is.
fn wants_player_page(request: &Request, content_type: &str, html: bool) -> bool {
    is_playable(content_type)
        && request.param("raw").is_none()
        && request.header("sec-fetch-dest").filter(|dest| !dest.is_empty()).map_or(html, |dest| ["document", "iframe", "frame"].contains(&dest))
}

/// Left to itself the web engine builds its own media document, which plays at
/// once with the sound on (MEDIA-05): the page is this one, stopped and muted.
fn player_page(request: &Request, content_type: &str, path: &Path) -> Response {
    let audio = content_type.starts_with("audio/");
    let query: Vec<String> = request.query.iter().map(|(k, v)| format!("{}={}", paths::encode_uri_component(k), paths::encode_uri_component(v))).collect();
    // Query only: it resolves against the page's own path, behind any prefix.
    // WebKit draws no frame of a stopped clip unless it is told to seek.
    let src = format!("?{}&raw=1{}", query.join("&"), if audio { "" } else { "#t=0.001" });
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let page = include_str!("media-player.html")
        .replace("{tag}", if audio { "audio" } else { "video" })
        .replace("{src}", &escape_html(&src))
        .replace("{title}", &escape_html(&name));
    let headers = [("content-type", "text/html; charset=utf-8"), ("cache-control", "no-store"), ("x-content-type-options", "nosniff")];
    Response::new(200, headers.map(|(name, value)| (name, value.to_owned())).into(), page)
}

fn serve(host: &dyn Host, request: &Request) -> Answer {
    let raw = request.filled("path").ok_or_else(|| fail(400, "path parameter required"))?;
    let accept = request.header("accept").unwrap_or_default();
    let html = accept.trim_start().to_lowercase().starts_with("text/html") || accept.contains("text/html,");
    let direct = paths::resolve(raw);
    let resolved: Option<PathBuf> = if is_media_path(host, &direct) { Some(direct) } else { project_path(host, raw) };
    let Some(path) = resolved else {
        return Err(if html {
            error_page(403, raw, "This file cannot be opened from here", "It is outside the folders this server may read. Move it into an allowed folder, or open the project it belongs to.")
        } else {
            fail(403, "forbidden: invalid path")
        });
    };
    let shown = paths::text(&path);
    if !path.exists() {
        if let Some(at) = removed_at(host, &path) {
            let day = at.get(..10).unwrap_or(&at);
            let mut gone = if html {
                error_page(410, &shown, &format!("Attachment removed by the cleanup of {day}"), "The standing cleanup moved it to the Trash. Empty the Trash by hand only when you are sure.")
            } else {
                let body = json!({ "error": "removed", "removedByCleanup": at, "message": format!("attachment removed by the cleanup of {day}") });
                Response::new(410, vec![("content-type", "application/json".into())], body.to_string())
            };
            gone.headers.push(("x-media-removed", at));
            gone.headers.push(("access-control-expose-headers", "X-Media-Removed".into()));
            return Err(gone);
        }
        return Err(if html {
            error_page(404, &shown, "This file is not there", "The path is allowed, but nothing is on disk at it (or it was moved).")
        } else {
            Response::new(404, vec![("content-type", "text/plain;charset=utf-8".into())], "Not Found")
        });
    }
    if path.is_dir() {
        return Err(if html {
            error_page(400, &shown, "This is a folder, not a file", "Open it from the Files panel, or link one of the files inside it.")
        } else {
            fail(400, "path is a directory")
        });
    }
    let size = fs::metadata(&path).map_err(|e| fail(500, e.to_string()))?.len();
    let slice = |status, headers, offset, length| {
        let mut response = Response::new(status, headers, "");
        response.file = Some(FileSlice { path: path.clone(), offset, length });
        response
    };
    let content_type = mime_type(&shown);
    if wants_player_page(request, &content_type, html) {
        return Ok(player_page(request, &content_type, &path));
    }
    let mut headers = vec![("x-content-type-options", "nosniff".to_owned())];
    // One address, two answers: without it the cached bytes of a player would be
    // replayed to a later navigation.
    if is_playable(&content_type) {
        headers.push(("vary", "Accept, Sec-Fetch-Dest".into()));
    }
    if ACTIVE_MIMES.contains(&normalize_mime(&content_type).as_str()) {
        headers.push(("content-security-policy", "sandbox".into()));
    }
    headers.extend([("content-type", content_type), ("accept-ranges", "bytes".into()), ("cache-control", "public, max-age=3600".into())]);
    // Range support, for seeking in a video.
    let range = request.header("range").and_then(|r| r.trim().strip_prefix("bytes=")).and_then(|r| r.split_once('-'));
    let digits = |s: &str| s.chars().all(|c| c.is_ascii_digit());
    if let Some((from, to)) = range.filter(|(a, b)| digits(a) && digits(b)) {
        let start: u64 = if from.is_empty() { 0 } else { from.parse().unwrap_or(u64::MAX) };
        let end: u64 = if to.is_empty() { size.saturating_sub(1) } else { to.parse().unwrap_or(u64::MAX) };
        if start > end || start >= size {
            return Err(Response::new(416, vec![("content-range", format!("bytes */{size}")), ("accept-ranges", "bytes".into())], ""));
        }
        let end = end.min(size - 1);
        headers.push(("content-range", format!("bytes {start}-{end}/{size}")));
        return Ok(slice(206, headers, start, end - start + 1));
    }
    Ok(slice(200, headers, 0, size))
}

fn now_ms() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}

fn store(host: &dyn Host, name: &str, data: &[u8]) -> std::io::Result<String> {
    let dir = host.uploads_dir();
    fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{}-{name}", now_ms()));
    fs::write(&path, data)?;
    Ok(paths::text(&path))
}

fn upload_image(host: &dyn Host, request: &Request) -> Answer {
    let body = request.json();
    let (Some(url), Some(mime)) = (field(&body, "dataUrl"), field(&body, "mimeType")) else {
        return Err(fail(400, "dataUrl and mimeType required"));
    };
    let payload = url
        .strip_prefix("data:")
        .and_then(|rest| rest.split_once(";base64,"))
        .filter(|(kind, data)| !kind.is_empty() && !kind.contains(';') && !data.is_empty() && !data.contains('\n'))
        .map(|(_, data)| data)
        .ok_or_else(|| fail(400, "Invalid data URL format"))?;
    let too_large = || fail(413, "Image too large. Maximum size is 10MB.");
    if payload.len() as f64 > MAX_UPLOAD as f64 * 1.4 {
        return Err(too_large());
    }
    // As forgiving as `Buffer.from(_, "base64")`: what is not of the alphabet is dropped.
    let mut clean: String = payload.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/')).collect();
    if clean.len() % 4 == 1 {
        clean.pop();
    }
    let engine = base64::engine::GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        base64::engine::GeneralPurposeConfig::new()
            .with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent)
            .with_decode_allow_trailing_bits(true),
    );
    let data = engine.decode(clean).map_err(|e| fail(500, format!("Image upload failed: {e}")))?;
    if data.len() > MAX_UPLOAD {
        return Err(too_large());
    }
    let ext = if mime == "image/png" { "png" } else { "jpg" };
    let path = store(host, &format!("paste.{ext}"), &data).map_err(|e| fail(500, format!("Image upload failed: {e}")))?;
    Ok(ok(json!({ "url": path })))
}

fn upload(host: &dyn Host, request: &Request) -> Answer {
    let too_large = || fail(413, "File too large. Maximum size is 10MB.");
    // The host should refuse on this header before it reads the body at all.
    let declared = request.header("content-length").and_then(|v| v.parse::<u64>().ok());
    if declared.is_some_and(|n| n > MAX_UPLOAD as u64 + MULTIPART_SLACK) {
        return Err(too_large());
    }
    let Body::Form(parts) = &request.body else {
        return Err(fail(500, "Upload failed: not a multipart body"));
    };
    let file = part(parts, "file").and_then(|p| p.file_name.as_deref().map(|name| (p, name)));
    let (file, name) = file.ok_or_else(|| fail(400, "file required"))?;
    if file.data.len() > MAX_UPLOAD {
        return Err(too_large());
    }
    let safe = safe_name(name);
    refuse_active(&safe, file)?;
    let path = store(host, &safe, &file.data).map_err(|e| fail(500, format!("Upload failed: {e}")))?;
    Ok(ok(json!({ "path": path, "filename": name, "size": file.data.len() })))
}

/// One underscore per UTF-16 unit, as the JavaScript replace does.
fn safe_name(name: &str) -> String {
    name.chars()
        .flat_map(|c| {
            let keep = c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-');
            std::iter::repeat_n(if keep { c } else { '_' }, if keep { 1 } else { c.len_utf16() })
        })
        .collect()
}

fn refuse_active(safe: &str, file: &FormPart) -> Result<(), Response> {
    let served = mime_type(safe);
    // Bun derives the type of a part from its file name: the declared one counts only if the name says nothing.
    let declared = match normalize_mime(file.content_type.as_deref().unwrap_or_default()) {
        t if t.is_empty() => normalize_mime(&served),
        t => t,
    };
    if is_active(safe, &declared, &served) {
        let shown = if declared.is_empty() { "unknown" } else { &declared };
        return Err(fail(400, format!("File type not allowed: {shown}. Active content (HTML, SVG, scripts) cannot be stored here.")));
    }
    Ok(())
}

// --- context files -----------------------------------------------------------

fn topics<'a>(host: &'a dyn Host) -> Result<&'a dyn ContextTopics, Response> {
    host.context_topics().ok_or_else(|| fail(501, "not wired: topics"))
}

/// The topic and its folder. The folder is derived from an id that was looked up,
/// never from a path of the caller.
fn context_topic(host: &dyn Host, raw: Option<&str>) -> Result<(String, PathBuf), Response> {
    let id = raw.filter(|id| !id.is_empty()).ok_or_else(|| fail(400, "topicId required"))?;
    // A single segment, judged before anything touches the disk.
    if !id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | ':' | '-')) {
        return Err(fail(400, "invalid topicId"));
    }
    match topics(host)?.topic(id).map_err(|e| fail(500, e))? {
        ContextTopic::Missing => Err(fail(404, "not found")),
        ContextTopic::Coordinator => Err(json_status(403, json!({ "error": "the global coordinator cannot use generic context-file storage", "code": "orchestrator_topic_invariant" }))),
        ContextTopic::Ordinary => Ok((id.to_owned(), paths::join(&host.context_dir(), id))),
    }
}

fn delete_context_file(host: &dyn Host, request: &Request) -> Answer {
    let body = request.json();
    let (id, directory) = context_topic(host, body["topicId"].as_str())?;
    let file = field(&body, "filePath").filter(|raw| {
        let resolved = paths::resolve(raw);
        resolved != paths::resolve(&directory) && paths::is_inside(&resolved, &directory)
    });
    let file = file.ok_or_else(|| fail(400, "filePath must be inside this topic's context storage"))?;
    // The record only: as in Bun, the file itself stays on disk.
    topics(host)?.remove_file(&id, file).map_err(|e| fail(500, e))?;
    Ok(ok(json!({ "ok": true })))
}

fn context_upload(host: &dyn Host, request: &Request) -> Answer {
    let Body::Form(parts) = &request.body else {
        return Err(fail(500, "Upload failed: not a multipart body"));
    };
    let id = part(parts, "topicId").filter(|p| p.file_name.is_none()).map(|p| String::from_utf8_lossy(&p.data).into_owned());
    let target = context_topic(host, id.as_deref());
    let file = part(parts, "file").and_then(|p| p.file_name.as_deref().map(|name| (p, name)));
    let (file, name) = file.ok_or_else(|| fail(400, "file required"))?;
    let (id, directory) = target?;
    let safe = safe_name(name);
    refuse_active(&safe, file)?;
    // 400 and not 413, unlike `/api/upload`: clients read the code.
    if file.data.len() > MAX_UPLOAD {
        return Err(fail(400, "File too large. Maximum size is 10MB."));
    }
    let failed = |e: String| fail(500, format!("Upload failed: {e}"));
    fs::create_dir_all(&directory).map_err(|e| failed(e.to_string()))?;
    let path = paths::text(&directory.join(format!("{}-{safe}", now_ms())));
    fs::write(&path, &file.data).map_err(|e| failed(e.to_string()))?;
    topics(host)?.add_file(&id, &path).map_err(failed)?;
    Ok(ok(json!({ "path": path, "filename": name, "size": file.data.len() })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(query: &[(&str, &str)], headers: &[(&str, &str)]) -> Request {
        let own = |list: &[(&str, &str)]| list.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        Request { method: "GET".into(), path: "/api/media".into(), query: own(query), headers: own(headers), body: Body::Bytes(vec![]) }
    }

    /// MEDIA-05: a clip opened as a page starts stopped and muted.
    #[test]
    fn a_clip_opened_as_a_page_gets_a_muted_player() {
        let page = [("path", "/m/a \"b.webm")];
        assert!(wants_player_page(&asked(&page, &[("sec-fetch-dest", "document")]), "video/webm", true));
        assert!(wants_player_page(&asked(&page, &[("sec-fetch-dest", "iframe")]), "audio/mp4", true));
        assert!(wants_player_page(&asked(&page, &[]), "video/webm", true));
        // The player's own source, a subresource, a file that is not a clip.
        assert!(!wants_player_page(&asked(&[page[0], ("raw", "1")], &[("sec-fetch-dest", "document")]), "video/webm", true));
        assert!(!wants_player_page(&asked(&page, &[("sec-fetch-dest", "video")]), "video/webm", false));
        assert!(!wants_player_page(&asked(&page, &[("sec-fetch-dest", "document")]), "application/pdf", true));

        let html = |kind: &str| String::from_utf8(player_page(&asked(&page, &[]), kind, Path::new("/m/a \"b.webm")).body).unwrap();
        assert!(html("video/webm").contains(r#"<video src="?path=%2Fm%2Fa%20%22b.webm&amp;raw=1#t=0.001" controls muted"#), "{}", html("video/webm"));
        assert!(html("audio/mp4").contains(r#"&amp;raw=1" controls muted"#));
        assert!(html("video/webm").contains("<title>a &quot;b.webm</title>") && !html("video/webm").contains("autoplay"));
    }
}
