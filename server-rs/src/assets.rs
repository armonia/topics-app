//! The app bundle and the app shell, answered from disk as Bun answers them
//! (`server/routes/static-files.ts`, `server/static-assets.ts`,
//! `server/spa-fallback.ts`). The app shell is stamped and framed as
//! `server/lib/desktop-handoff.ts` sends it.
//!
//! Only the unambiguous cases are answered here. Anything else, a missing file
//! or an odd path included, returns `None` and Bun says what it always said.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use axum::body::Body;
use hyper::header::{self, HeaderMap, HeaderValue};
use hyper::{Method, Response};

const FRAME_ANCESTORS: &str = "frame-ancestors 'self' tauri://localhost http://tauri.localhost https://tauri.localhost";

pub struct Assets {
    dir: PathBuf,
    dev_port: bool,
    /// The last shell read whole: a client build empties the directory first.
    last_shell: Mutex<Option<(String, String)>>,
}

impl Assets {
    pub fn new(dir: PathBuf, port: u16) -> Self {
        Self { dir, dev_port: port == 3330, last_shell: Mutex::new(None) }
    }

    pub async fn answer(&self, method: &Method, path: &str, query: Option<&str>, headers: &HeaderMap) -> Option<Response<Body>> {
        if method != Method::GET && method != Method::HEAD {
            return None;
        }
        // Ranges, the Vite dev proxy and its cookie stay with Bun.
        if headers.contains_key(header::RANGE) || !is_plain_path(path) || wants_dev_mode(query, headers) {
            return None;
        }
        if path == "/" || path == "/index.html" {
            return self.shell(headers, true).await;
        }
        if path.ends_with(".html") {
            if let Some(body) = read_file(&self.file(path)).await {
                return Some(response(body, &[
                    ("content-type", "text/html; charset=utf-8"),
                    ("cache-control", "no-store"),
                    ("content-disposition", "inline"),
                ]));
            }
        }
        if let Some(cache) = cache_rule(path) {
            if let Some(res) = self.asset(path, cache, headers).await {
                return Some(res);
            }
        }
        if is_navigation(path, headers) {
            return self.shell(headers, false).await;
        }
        None
    }

    fn file(&self, path: &str) -> PathBuf {
        self.dir.join(path.trim_start_matches('/'))
    }

    async fn asset(&self, path: &str, cache: &str, headers: &HeaderMap) -> Option<Response<Body>> {
        let file = self.file(path);
        if !tokio::fs::metadata(&file).await.is_ok_and(|m| m.is_file()) {
            return None;
        }
        // Bun compresses a JSON answer toward a remote caller on its own terms.
        if path.ends_with(".json") && headers.contains_key(header::ACCEPT_ENCODING) {
            return None;
        }
        let accepted = headers.get(header::ACCEPT_ENCODING).and_then(|v| v.to_str().ok()).unwrap_or("");
        let mut body = None;
        let mut encoding = None;
        if is_text_asset(path) {
            for (token, suffix) in [("br", ".br"), ("gzip", ".gz")] {
                if !accepts(accepted, token) {
                    continue;
                }
                let mut sibling = file.clone().into_os_string();
                sibling.push(suffix);
                if let Some(bytes) = read_file(Path::new(&sibling)).await {
                    body = Some(bytes);
                    encoding = Some(token);
                    break;
                }
            }
        }
        let body = match body {
            Some(bytes) => bytes,
            None => read_file(&file).await?,
        };
        let mut head = vec![
            ("content-type", mime(path)),
            ("cache-control", cache),
            ("content-disposition", "inline"),
            ("vary", "Accept-Encoding"),
        ];
        if let Some(encoding) = encoding {
            head.push(("content-encoding", encoding));
        }
        Some(response(body, &head))
    }

    async fn shell(&self, headers: &HeaderMap, keep_last: bool) -> Option<Response<Body>> {
        let fresh = tokio::fs::read_to_string(self.dir.join("index.html")).await.ok().filter(|html| !html.trim().is_empty());
        let (mut html, rev) = match fresh {
            Some(html) => {
                let rev = bundle_rev(&html);
                if keep_last {
                    *self.last_shell.lock().unwrap_or_else(|e| e.into_inner()) = Some((html.clone(), rev.clone()));
                }
                (html, rev)
            }
            // Mid build: the previous shell, or let Bun say the bundle is missing.
            None if keep_last => self.last_shell.lock().unwrap_or_else(|e| e.into_inner()).clone()?,
            None => return None,
        };
        if self.dev_port {
            for size in ["180", "192"] {
                html = html.replace(&format!("/icons/icon-{size}.png"), &format!("/icons/icon-{size}-dev.png"));
            }
            html = html.replace("href=\"/manifest.json\"", "href=\"/manifest-dev.json\"");
        }
        if !rev.is_empty() {
            let tag = format!("<meta name=\"topics-bundle-rev\" content=\"{rev}\">");
            html = if html.contains("<head>") { html.replacen("<head>", &format!("<head>{tag}"), 1) } else { tag + &html };
        }
        if headers.get("sec-fetch-site").is_some_and(|v| v == "same-origin") {
            html = html.replacen("<head>", "<head><meta name=\"topics-from-inside\">", 1);
        }
        let mut head = vec![
            ("content-type", "text/html; charset=utf-8"),
            ("cache-control", "no-store"),
            ("content-security-policy", FRAME_ANCESTORS),
        ];
        // By it the service worker knows whether its offline copy is current
        // without reading the page (SWCACHE-01).
        if !rev.is_empty() {
            head.push(("x-bundle-rev", rev.as_str()));
        }
        Some(response(html.into_bytes(), &head))
    }
}

async fn read_file(path: &Path) -> Option<Vec<u8>> {
    tokio::fs::read(path).await.ok()
}

fn response(body: Vec<u8>, head: &[(&str, &str)]) -> Response<Body> {
    let length = body.len();
    let mut res = Response::new(Body::from(body));
    for (name, value) in head {
        if let (Ok(name), Ok(value)) = (header::HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(value)) {
            res.headers_mut().insert(name, value);
        }
    }
    res.headers_mut().insert(header::CONTENT_LENGTH, HeaderValue::from(length));
    res
}

/// No encoded bytes, no dot segments, no backslashes: nothing two parsers could read differently.
fn is_plain_path(path: &str) -> bool {
    path.starts_with('/')
        && !path.contains(['%', '\\', ':', '\0'])
        && !path.contains("//")
        && path.split('/').all(|segment| segment != "." && segment != "..")
}

fn wants_dev_mode(query: Option<&str>, headers: &HeaderMap) -> bool {
    query.is_some_and(|q| q.split('&').any(|p| p.starts_with("dev=")))
        || headers.get_all(header::COOKIE).iter().any(|v| v.to_str().is_ok_and(|v| v.contains("topics-dev=true")))
}

/// The cache rule of a bundle file, or `None` when the path is not one.
fn cache_rule(path: &str) -> Option<&'static str> {
    if path.starts_with("/assets/") || path.starts_with("/icons/") {
        return Some("public, max-age=31536000, immutable");
    }
    let name = path.strip_prefix('/')?;
    let dotted = name.rfind('.').is_some_and(|i| i > 0 && i + 1 < name.len());
    (!name.contains('/') && !name.starts_with('.') && dotted).then_some("no-cache")
}

/// A page load of a client-side route. Never a prefix some other door serves.
fn is_navigation(path: &str, headers: &HeaderMap) -> bool {
    const ELSEWHERE: [&str; 7] = ["/api/", "/ws", "/uploads/", "/media/", "/preview/", "/public/profile/", "/__"];
    if ELSEWHERE.iter().any(|prefix| path.starts_with(prefix)) {
        return false;
    }
    let accept = headers.get(header::ACCEPT).and_then(|v| v.to_str().ok()).unwrap_or("").trim().to_ascii_lowercase();
    if ["/task/", "/topic/", "/tab/", "/v/"].iter().any(|prefix| path.starts_with(prefix)) {
        return ["text/html", "*/*", "text/*"].iter().any(|kind| accept.contains(kind));
    }
    accept.contains("text/html") && !path.rsplit('/').next().unwrap_or("").contains('.')
}

fn bundle_rev(html: &str) -> String {
    let mut names: Vec<&str> = html
        .match_indices("/assets/index-")
        .filter_map(|(start, prefix)| {
            let rest = &html[start + prefix.len()..];
            let end = rest.find(|c: char| !(c.is_ascii_alphanumeric() || "._-".contains(c))).unwrap_or(rest.len());
            (end > 0).then(|| &html[start..start + prefix.len() + end])
        })
        .collect();
    names.sort_unstable();
    names.dedup();
    names.join(",")
}

fn extension(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or("");
    name.rsplit_once('.').map(|(_, ext)| ext.to_ascii_lowercase()).unwrap_or_default()
}

fn is_text_asset(path: &str) -> bool {
    ["js", "mjs", "css", "svg", "json", "map"].iter().any(|ext| path.ends_with(&format!(".{ext}")))
}

/// `getMimeType` of `server/utils.ts`, same table.
fn mime(path: &str) -> &'static str {
    match extension(path).as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "opus" => "audio/opus",
        "pdf" => "application/pdf",
        "json" => "application/json; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        "md" => "text/markdown; charset=utf-8",
        "csv" => "text/csv; charset=utf-8",
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" => "application/javascript; charset=utf-8",
        "zip" => "application/zip",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        _ => "application/octet-stream",
    }
}

/// The encoding as a token of `Accept-Encoding`, not as a substring of it.
fn accepts(header: &str, token: &str) -> bool {
    header.split(',').any(|part| {
        let name = part.split(';').next().unwrap_or("").trim();
        name.split_whitespace().last().is_some_and(|n| n.eq_ignore_ascii_case(token))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn odd_paths_are_left_to_bun() {
        for path in ["/assets/../secret", "/assets/%2e%2e/x", "/assets\\x", "//etc/passwd", "/c:/x"] {
            assert!(!is_plain_path(path), "{path}");
        }
        assert!(is_plain_path("/assets/index-Ab_1.js"));
    }

    #[test]
    fn root_files_but_no_dotfiles() {
        assert_eq!(cache_rule("/boot.js"), Some("no-cache"));
        assert_eq!(cache_rule("/.bundle-generations.json"), None);
        assert_eq!(cache_rule("/some/route"), None);
    }

    #[test]
    fn the_rev_names_the_entry_files_once_and_sorted() {
        let html = r#"<script src="/assets/index-b.js"></script><link href="/assets/index-a.css"><i>/assets/index-b.js</i>"#;
        assert_eq!(bundle_rev(html), "/assets/index-a.css,/assets/index-b.js");
    }

    #[tokio::test]
    async fn the_shell_names_its_bundle_in_a_header() {
        let dir = std::env::temp_dir().join(format!("shell-rev-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("index.html"), r#"<head><script src="/assets/index-b.js"></script>"#).unwrap();
        let shell = Assets::new(dir.clone(), 3333).shell(&HeaderMap::new(), false).await.unwrap();
        assert_eq!(shell.headers().get("x-bundle-rev").unwrap(), "/assets/index-b.js");
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// `desktop-handoff.test.ts`, «the app shell of a navigation».
    #[tokio::test]
    async fn the_shell_is_stamped_only_from_inside_and_framed_by_topics_and_the_desktop_shell_only() {
        let dir = std::env::temp_dir().join(format!("shell-inside-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("index.html"), "<head></head>").unwrap();
        let assets = Assets::new(dir.clone(), 3333);
        for (site, stamped) in [(Some("same-origin"), true), (Some("none"), false), (Some("cross-site"), false), (Some("same-site"), false), (None, false)] {
            let mut headers = HeaderMap::new();
            if let Some(site) = site {
                headers.insert("sec-fetch-site", HeaderValue::from_static(site));
            }
            let shell = assets.shell(&headers, false).await.unwrap();
            assert_eq!(shell.headers()["content-security-policy"], FRAME_ANCESTORS);
            let body = axum::body::to_bytes(shell.into_body(), 4096).await.unwrap();
            let html = if stamped { r#"<head><meta name="topics-from-inside"></head>"# } else { "<head></head>" };
            assert_eq!(body, html.as_bytes(), "{site:?}");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn an_encoding_is_a_token() {
        assert!(accepts("gzip, br;q=1", "br"));
        assert!(!accepts("brotli", "br"));
    }
}
