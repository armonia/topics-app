//! The project icon: `lib/project-icon.ts`, the two routes of
//! `server/routes/projects.ts` that serve it, and their allowlist
//! (`services/known-project-dirs.ts`).
//!
//! What these routes resolve is handed to [`crate::IconWatch`], which pushes
//! `project:icon` when it changes.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant};

use rusqlite::Connection;
use serde_json::{json, Map, Value};
use sha1::{Digest, Sha1};
use topics_server_files::paths;
use topics_server_system_around::api::known_project_dirs;
use topics_server_system_around::product::ports::ProjectDirSources;

use crate::{Env, IconSeen, Outcome, Raw, Reply, Request};

const ICON_VERSIONS_MAX_PATHS: usize = 512;
const INLINE_MAX_BYTES: usize = 256 * 1024;

// ── The allowlist ───────────────────────────────────────────────────────────

struct Sources<'a> {
    env: &'a Env,
    db: &'a Connection,
}

/// `resolveAppDataDir`.
fn app_data_dir(env: &Env) -> PathBuf {
    std::env::var_os("APP_DATA_DIR").filter(|v| !v.is_empty()).map_or_else(|| env.topics_home.clone(), PathBuf::from)
}

const SKIP_DIRS: [&str; 4] = ["node_modules", "memory", "backups", "test-results"];
const PROJECT_MARKERS: [&str; 15] = [
    ".git", "package.json", "CLAUDE.md", "Cargo.toml", "go.mod", "pyproject.toml", "Makefile", "README.md",
    "tsconfig.json", "requirements.txt", "Dockerfile", "index.html", "server.ts", "server.py", "server.js",
];

impl Sources<'_> {
    fn column(&self, sql: &str) -> Result<Vec<Value>, ()> {
        let mut statement = self.db.prepare(sql).map_err(drop)?;
        let rows = statement.query_map([], |r| Ok(crate::js::value(r.get_ref(0)?))).map_err(drop)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(drop)
    }
}

impl ProjectDirSources for Sources<'_> {
    fn project_store_paths(&self) -> Result<Vec<Value>, ()> {
        // Archived ones included.
        self.column("SELECT path FROM projects")
    }
    fn topic_project_paths(&self) -> Result<Vec<Value>, ()> {
        self.column("SELECT DISTINCT project_path FROM topics WHERE project_path IS NOT NULL AND project_path != ''")
    }
    fn worktree_paths(&self) -> Result<Vec<Value>, ()> {
        self.column("SELECT abs_path FROM worktrees")
    }
    fn terminal_cwds(&self) -> Result<Vec<Value>, ()> {
        self.column("SELECT DISTINCT cwd FROM terminal_sessions")
    }
    fn ui_state_values(&self) -> Result<Vec<Value>, ()> {
        self.column("SELECT value FROM ui_state WHERE key NOT LIKE '%browser%'")
    }
    fn workspace_projects(&self) -> Result<Vec<String>, ()> {
        let workspace = app_data_dir(self.env).join("workspace");
        let entries = std::fs::read_dir(&workspace).map_err(drop)?;
        let found = entries.flatten().filter(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            e.file_type().is_ok_and(|t| t.is_dir())
                && !name.starts_with('.')
                && !SKIP_DIRS.contains(&name.as_str())
                && PROJECT_MARKERS.iter().any(|m| e.path().join(m).exists())
        });
        Ok(found.map(|e| paths::text(&e.path())).collect())
    }
    fn home_dir(&self) -> String {
        paths::text(&self.env.home)
    }
    fn is_broad_cwd(&self, dir: &str, home: &str) -> bool {
        let dir_path = Path::new(dir);
        dir.is_empty() || dir_path.parent().is_none() || dir == home || (home.len() > 1 && paths::is_inside(Path::new(home), dir_path))
            // The folder of Topics itself holds the keys.
            || paths::is_inside(&paths::real_or_same(&self.env.topics_home), dir_path)
    }
}

/// Every directory the server already references, realpath'd.
pub(crate) fn known_dirs(env: &Env, db: &Connection) -> Vec<PathBuf> {
    known_project_dirs(&Sources { env, db }, &mut Vec::new())
}

/// How long one resolution of every known folder answers the icon requests: the app
/// asks for one icon per project at a time.
const KNOWN_FRESH: Duration = Duration::from_secs(10);
/// Home of the server and database file, and when its folders were resolved.
type KnownCache = HashMap<(PathBuf, String), (Instant, Vec<PathBuf>)>;

/// Whether `real` is a known folder. A yes may come from a moment ago; a no is
/// always read again, so a project just registered is never refused.
fn is_known_dir(env: &Env, db: &Connection, real: &PathBuf) -> bool {
    static KNOWN: LazyLock<Mutex<KnownCache>> = LazyLock::new(Mutex::default);
    let key = (env.topics_home.clone(), db.path().unwrap_or_default().to_string());
    let cache = || KNOWN.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if cache().get(&key).is_some_and(|(at, dirs)| at.elapsed() < KNOWN_FRESH && dirs.contains(real)) {
        return true;
    }
    let dirs = known_dirs(env, db);
    let found = dirs.contains(real);
    cache().insert(key, (Instant::now(), dirs));
    found
}

// ── Resolution ──────────────────────────────────────────────────────────────

const ICON_CANDIDATES: [&str; 33] = [
    "favicon.svg", "favicon.png", "favicon.ico", "icon.svg", "icon.png", "logo.svg", "logo.png",
    "public/favicon.svg", "public/favicon.png", "public/favicon.ico", "public/icon.svg",
    "public/icon.png", "public/apple-touch-icon.png", "public/logo.svg", "public/logo.png",
    "static/favicon.svg", "static/favicon.png", "static/favicon.ico", "static/logo.png",
    "src/favicon.svg", "src/favicon.png", "src/favicon.ico", "src/assets/favicon.png", "src/assets/logo.png",
    "app/icon.svg", "app/icon.png", "app/favicon.ico", "app/apple-icon.png",
    "assets/favicon.png", "assets/icon.png", "assets/logo.png",
    "src-tauri/icons/icon.png", "build/icon.png",
];
const MANIFEST_CANDIDATES: [&str; 6] = [
    "public/manifest.json", "public/site.webmanifest", "public/manifest.webmanifest",
    "manifest.json", "site.webmanifest", "manifest.webmanifest",
];
const INDEX_HTML_CANDIDATES: [&str; 2] = ["index.html", "public/index.html"];
const NESTED_APP_DIRS: [&str; 7] = ["client", "site", "web", "frontend", "www", "ui", "landing"];
const APPS_DIR_SCAN_CAP: usize = 8;
const FUZZY_DIRS: [&str; 6] = ["", "public", "assets", "static", "img", "images"];

fn content_type(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => return None,
    })
}

#[derive(Debug, PartialEq)]
enum Icon {
    File(PathBuf),
    Inline(&'static str, Vec<u8>),
}

fn image_file(path: &Path) -> bool {
    path.is_file() && content_type(path).is_some()
}

/// Node's `Buffer.from(.., "base64")`: foreign characters are skipped.
fn base64(payload: &str) -> Vec<u8> {
    let (mut out, mut bits, mut have) = (Vec::new(), 0u32, 0u32);
    for c in payload.bytes().take_while(|c| *c != b'=') {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => continue,
        };
        bits = (bits << 6) | u32::from(v);
        have += 6;
        if have >= 8 {
            have -= 8;
            out.push((bits >> have) as u8);
        }
    }
    out
}

fn data_uri(uri: &str) -> Option<Icon> {
    if !uri.get(..5)?.eq_ignore_ascii_case("data:") {
        return None;
    }
    let (header, payload) = uri[5..].split_once(',')?;
    if payload.is_empty() || payload.encode_utf16().count() > INLINE_MAX_BYTES {
        return None;
    }
    let parts: Vec<String> = header.split(';').map(|p| p.trim().to_lowercase()).collect();
    let declared = match parts[0].as_str() {
        "image/vnd.microsoft.icon" => "image/x-icon",
        other => other,
    };
    let kind = ["image/svg+xml", "image/png", "image/x-icon", "image/jpeg", "image/webp", "image/gif"].into_iter().find(|k| *k == declared)?;
    let bytes = if parts.iter().any(|p| p == "base64") {
        base64(payload)
    } else {
        crate::decode(payload).unwrap_or_else(|| payload.to_owned()).into_bytes()
    };
    (!bytes.is_empty() && bytes.len() <= INLINE_MAX_BYTES).then_some(Icon::Inline(kind, bytes))
}

fn pattern(cell: &'static OnceLock<Option<regex::Regex>>, source: &str) -> Option<&'static regex::Regex> {
    cell.get_or_init(|| regex::Regex::new(source).ok()).as_ref()
}

fn icon_href(html: &str) -> Option<String> {
    static LINK: OnceLock<Option<regex::Regex>> = OnceLock::new();
    static REL: OnceLock<Option<regex::Regex>> = OnceLock::new();
    static HREF: OnceLock<Option<regex::Regex>> = OnceLock::new();
    let link = pattern(&LINK, r"(?i)<link\b")?;
    let rel = pattern(&REL, r#"(?is)^[^>]{0,600}?rel\s*=\s*["'](?:shortcut\s+)?icon["']"#)?;
    let href = pattern(&HREF, r#"(?is)^[^>]{0,600}?href\s*=\s*(?:"([^"]*)"|'([^']*)')"#)?;
    for found in link.find_iter(html) {
        let rest = &html[found.start()..];
        let window = rest.char_indices().nth(8192).map_or(rest, |(end, _)| &rest[..end]);
        if !rel.is_match(window) {
            continue;
        }
        let value = href.captures(window).and_then(|c| c.get(1).or_else(|| c.get(2))).map(|m| m.as_str());
        if let Some(value) = value.filter(|v| !v.is_empty()) {
            return Some(
                value
                    .trim()
                    .replace("&quot;", "\"")
                    .replace("&#39;", "'")
                    .replace("&apos;", "'")
                    .replace("&lt;", "<")
                    .replace("&gt;", ">")
                    .replace("&amp;", "&"),
            );
        }
    }
    None
}

fn is_remote(src: &str) -> bool {
    ["//", "http://", "https://"].iter().any(|p| src.starts_with(p))
}

/// The local or inline sources of a manifest, largest declared size first.
fn manifest_sources(manifest: &Path) -> Vec<String> {
    let read = || -> Option<Vec<(String, i64)>> {
        let parsed: Value = serde_json::from_slice(&std::fs::read(manifest).ok()?).ok()?;
        let icons = parsed.get("icons")?.as_array()?;
        Some(
            icons
                .iter()
                .filter_map(|i| {
                    let src = i.get("src")?.as_str().filter(|s| !is_remote(s))?;
                    let width = i.get("sizes").and_then(Value::as_str).unwrap_or("0").split('x').next().unwrap_or("0");
                    let digits: String = width.trim_start().chars().take_while(char::is_ascii_digit).collect();
                    Some((src.to_owned(), digits.parse().unwrap_or(0)))
                })
                .collect(),
        )
    };
    let mut found = if manifest.is_file() { read().unwrap_or_default() } else { Vec::new() };
    found.sort_by_key(|(_, size)| std::cmp::Reverse(*size));
    found.into_iter().map(|(src, _)| src).collect()
}

/// Where a reference of a manifest or a page points: joined as Node joins it.
fn target(referrer: &Path, src: &str) -> PathBuf {
    let folder = referrer.parent().unwrap_or(referrer);
    paths::resolve(folder.join(src.trim_start_matches('/')))
}

fn fuzzy(dir: &Path) -> Option<PathBuf> {
    static NAME: OnceLock<Option<regex::Regex>> = OnceLock::new();
    let name = pattern(&NAME, r"(?i)^(favicon|icon|logo)[\w.-]*\.(svg|png|ico|jpg|jpeg|webp|gif)$")?;
    for sub in FUZZY_DIRS {
        let folder = if sub.is_empty() { dir.to_path_buf() } else { dir.join(sub) };
        let Ok(entries) = std::fs::read_dir(&folder) else { continue };
        let mut ranked: Vec<(u8, usize, String, String)> = entries
            .flatten()
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| name.is_match(n))
            .map(|n| {
                let lower = n.to_lowercase();
                let rank = if lower.starts_with("favicon") { 0 } else if lower.starts_with("icon") { 1 } else { 2 };
                (rank, n.len(), lower, n)
            })
            .collect();
        ranked.sort();
        if let Some(found) = ranked.into_iter().map(|r| folder.join(r.3)).find(|p| image_file(p)) {
            return Some(found);
        }
    }
    None
}

fn scan(dir: &Path) -> Option<Icon> {
    for candidate in ICON_CANDIDATES {
        let path = dir.join(candidate);
        if image_file(&path) {
            return Some(Icon::File(path));
        }
    }
    let referred = |referrer: &Path, src: &str| -> Option<Icon> {
        if src.starts_with("data:") {
            return data_uri(src);
        }
        let path = target(referrer, src);
        image_file(&path).then_some(Icon::File(path))
    };
    for candidate in MANIFEST_CANDIDATES {
        let manifest = dir.join(candidate);
        if let Some(icon) = manifest_sources(&manifest).iter().find_map(|src| referred(&manifest, src)) {
            return Some(icon);
        }
    }
    for candidate in INDEX_HTML_CANDIDATES {
        let page = dir.join(candidate);
        if !page.is_file() {
            continue;
        }
        let href = std::fs::read(&page).ok().and_then(|b| icon_href(&String::from_utf8_lossy(&b))).filter(|h| !is_remote(h));
        if let Some(icon) = href.and_then(|h| referred(&page, &h)) {
            return Some(icon);
        }
    }
    fuzzy(dir).map(Icon::File)
}

/// `resolveProjectIcon`: the folder, then its nested apps.
fn resolve(dir: &Path) -> Option<Icon> {
    if let Some(icon) = scan(dir) {
        return Some(icon);
    }
    if let Some(icon) = NESTED_APP_DIRS.iter().map(|sub| dir.join(sub)).filter(|d| d.is_dir()).find_map(|d| scan(&d)) {
        return Some(icon);
    }
    let apps = dir.join("apps");
    let mut names: Vec<_> = std::fs::read_dir(&apps).ok()?.flatten().map(|e| e.file_name()).collect();
    names.sort();
    names.truncate(APPS_DIR_SCAN_CAP);
    names.iter().map(|n| apps.join(n)).filter(|d| d.is_dir()).find_map(|d| scan(&d))
}

/// The version of what a folder shows now; `None` when it has no icon.
pub(crate) fn current_version(dir: &Path) -> Option<String> {
    resolve(dir).as_ref().and_then(version)
}

/// `projectIconVersion`.
fn version(icon: &Icon) -> Option<String> {
    let mut hash = Sha1::new();
    match icon {
        Icon::Inline(kind, bytes) => {
            hash.update(b"inline\0");
            hash.update(kind.as_bytes());
            hash.update(b"\0");
            hash.update(bytes);
        }
        Icon::File(path) => {
            let meta = std::fs::metadata(path).ok()?;
            #[cfg(unix)]
            let stamp = {
                use std::os::unix::fs::MetadataExt;
                let ns = |secs: i64, nanos: i64| i128::from(secs) * 1_000_000_000 + i128::from(nanos);
                format!("{}\0{}\0{}\0{}", meta.ino(), meta.len(), ns(meta.mtime(), meta.mtime_nsec()), ns(meta.ctime(), meta.ctime_nsec()))
            };
            #[cfg(not(unix))]
            let stamp = format!("{}\0{:?}\0{:?}", meta.len(), meta.modified().ok(), meta.created().ok());
            hash.update(format!("file\0{}\0{stamp}", paths::text(path)).as_bytes());
        }
    }
    Some(hash.finalize().iter().take(8).map(|b| format!("{b:02x}")).collect())
}

// ── The routes ──────────────────────────────────────────────────────────────

fn empty(status: u16, headers: Vec<(&'static str, String)>) -> Outcome {
    Outcome { raw: Some(Raw { headers, bytes: Vec::new() }), ..Reply::json(status, Value::Null).into() }
}

/// The real path of an existing directory.
fn directory(path: &str) -> Option<PathBuf> {
    Path::new(path).is_dir().then(|| paths::real(Path::new(path)).ok()).flatten()
}

/// `GET /api/projects/icon?path=`. The 304 of a matching `If-None-Match` is the
/// host's: the request here has no headers.
pub(crate) fn get(env: &Env, db: &Connection, request: &Request) -> Outcome {
    // `has_root`, as Node's `isAbsolute`: on Windows a path with no drive counts.
    let Some(asked) = request.param("path").filter(|p| Path::new(p).has_root()) else {
        return Reply::error(400, "path required (absolute)").into();
    };
    let Some(real) = directory(&asked) else { return empty(404, Vec::new()) };
    // Exact member: the icon of a project, not of any folder under it.
    if !is_known_dir(env, db, &real) {
        return empty(403, Vec::new());
    }
    let icon = resolve(&real);
    let version = icon.as_ref().and_then(version);
    let seen = vec![IconSeen { real: real.clone(), asked: asked.clone(), version: version.clone() }];
    let Some(icon) = icon else {
        return Outcome { icons: seen, ..empty(204, vec![("cache-control", "no-cache".into())]) };
    };
    let current = version.is_some() && request.param("v") == version;
    let cache = if current { "public, max-age=31536000, immutable" } else { "no-cache" };
    let (kind, bytes) = match icon {
        Icon::Inline(kind, bytes) => (kind, bytes),
        Icon::File(path) => {
            let Ok(file) = paths::real(&path) else { return empty(404, Vec::new()) };
            // The file served must live inside the project.
            if file == real || !paths::is_inside(&file, &real) {
                return empty(403, Vec::new());
            }
            let Some(kind) = content_type(&file) else { return empty(404, Vec::new()) };
            let Ok(bytes) = std::fs::read(&file) else { return empty(404, Vec::new()) };
            (kind, bytes)
        }
    };
    let mut headers = vec![("content-type", kind.to_owned()), ("cache-control", cache.to_owned())];
    if let Some(version) = version {
        headers.push(("etag", format!("\"{version}\"")));
    }
    // Content of the project served on our origin: it must never run as script.
    headers.push(("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox".into()));
    headers.push(("x-content-type-options", "nosniff".into()));
    headers.push(("content-disposition", "inline; filename=\"icon\"".into()));
    Outcome { raw: Some(Raw { headers, bytes }), icons: seen, ..Reply::ok(Value::Null).into() }
}

/// `POST /api/projects/icon-versions`.
pub(crate) fn versions(env: &Env, db: &Connection, request: &Request) -> Outcome {
    let body: Value = serde_json::from_slice(request.body).unwrap_or(Value::Null);
    let Some(asked) = body.get("paths").and_then(Value::as_array) else { return Reply::error(400, "paths required (array)").into() };
    let mut seen = std::collections::HashSet::new();
    let asked: Vec<&str> = asked
        .iter()
        .filter_map(Value::as_str)
        .filter(|p| Path::new(p).has_root() && seen.insert(*p))
        .take(ICON_VERSIONS_MAX_PATHS)
        .collect();
    let known = known_dirs(env, db);
    let mut out = Map::new();
    let mut seen = Vec::new();
    for path in asked {
        let Some(real) = directory(path) else {
            out.insert(path.to_owned(), Value::Null);
            continue;
        };
        // Outside the known projects: left out of the answer.
        if known.contains(&real) {
            let version = current_version(&real);
            out.insert(path.to_owned(), version.clone().map_or(Value::Null, Value::from));
            seen.push(IconSeen { real, asked: path.to_owned(), version });
        }
    }
    Outcome { icons: seen, ..Reply::ok(json!({ "versions": out })).into() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_icon_a_page_declares() {
        let html = r#"<link rel="stylesheet" href="a.css"><link rel="icon" href="data:image/svg+xml,<svg xmlns='x'/>">"#;
        let href = icon_href(html).unwrap();
        assert!(href.starts_with("data:image/svg+xml,<svg"));
        assert_eq!(data_uri(&href), Some(Icon::Inline("image/svg+xml", b"<svg xmlns='x'/>".to_vec())));
        assert_eq!(data_uri("data:image/png;base64,iVBORw=="), Some(Icon::Inline("image/png", vec![0x89, b'P', b'N', b'G'])));
        assert_eq!(data_uri("data:text/html,x"), None);
    }
}
