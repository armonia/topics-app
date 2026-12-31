//! The file routes of `server/routes/files.ts`.

use std::collections::HashMap;
use std::fs;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};
use topics_native::FileNode;
use unicode_normalization::{char::is_combining_mark, UnicodeNormalization};

use crate::exec::{self, Run};
use crate::{allowed_path, field, fail, invalid, ok, paths, project_path, scripts, trash, Answer, Body, FormPart, Host, Request, Response, Watch};

/// Folders no walk or search enters: build output and caches.
pub const HEAVY_DIRS: [&str; 13] = [
    "node_modules", ".next", "dist", "build", "__pycache__", ".cache", ".turbo",
    ".vercel", ".output", "coverage", ".nyc_output", ".parcel-cache", "target",
];
const MAX_CONTENT: u64 = 100 * 1024;
const PICTURES: [&str; 9] = ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "ico"];
const MAX_BACKUPS_PER_FILE: usize = 5;
const MAX_TOTAL_BACKUP_BYTES: usize = 50 * 1024 * 1024;
const MAX_UPLOAD_PART: usize = 5 * 1024 * 1024 * 1024;

pub(crate) fn route(host: &dyn Host, request: &Request, route: (&str, &str)) -> Option<Answer> {
    let handler: fn(&dyn Host, &Request) -> Answer = match route {
        ("GET", "/api/files") => tree,
        ("GET", "/api/files/search") => search,
        ("GET", "/api/files/content") => content,
        ("POST", "/api/files/save") => save,
        ("POST", "/api/files/apply-edit") => apply_edit,
        ("POST", "/api/files/undo-edit") => undo_edit,
        ("POST", "/api/files/create") => create,
        ("POST", "/api/files/rename") => rename,
        ("DELETE", "/api/files/delete") => delete,
        ("POST", "/api/files/move") => move_entry,
        ("POST", "/api/files/copy") => copy,
        ("POST", "/api/files/duplicate") => duplicate,
        ("POST", "/api/files/reveal") => reveal,
        ("GET", "/api/files/flat") => flat,
        ("GET", "/api/files/package-scripts") => package_scripts,
        ("POST", "/api/files/upload") => upload,
        _ => return None,
    };
    Some(handler(host, request))
}

// --- tree ------------------------------------------------------------------

struct CachedTree {
    body: String,
    tag: String,
    at: Instant,
}

static TREES: LazyLock<Mutex<HashMap<(PathBuf, u32), CachedTree>>> = LazyLock::new(Default::default);

/// Without a watcher a walk is trusted for this long; a host that watches calls
/// `invalidate_file_tree` on every change.
const TREE_TTL: Duration = Duration::from_secs(5);
const TREE_CACHE_ENTRIES: usize = 200;

pub fn invalidate_file_tree(root: &Path) {
    TREES.lock().unwrap_or_else(|e| e.into_inner()).retain(|(cached, _), _| cached != root);
}

/// Folders first, then by name as `localeCompare` reads it: punctuation,
/// digits, letters (the root collation of ICU); then accents; capitals last.
/// Built once per name: a tree has thousands.
type NameKey = (bool, Vec<u32>, Vec<char>, Vec<bool>);

fn name_key(node: &FileNode) -> NameKey {
    const PUNCT: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    /// Above every code point, so letters sort after punctuation and digits.
    const LETTER: u32 = 0x0100_0000;
    let weight = |c: char| {
        if c.is_ascii_alphabetic() {
            LETTER + u32::from(c.to_ascii_lowercase())
        } else if c.is_ascii_digit() {
            0x1000 + u32::from(c)
        } else if let Some(at) = PUNCT.find(c) {
            0x100 + at as u32
        } else if c.is_whitespace() {
            u32::from(c) & 0xff
        } else {
            LETTER + u32::from(c.to_lowercase().next().unwrap_or(c))
        }
    };
    let name = &node.name;
    let (base, accents) = if name.is_ascii() {
        (name.chars().map(weight).collect(), Vec::new())
    } else {
        (name.nfd().filter(|c| !is_combining_mark(*c)).map(weight).collect(), name.nfd().filter(|c| is_combining_mark(*c)).collect())
    };
    (node.kind != "dir", base, accents, name.chars().map(char::is_uppercase).collect())
}

fn sort(nodes: &mut [FileNode]) {
    nodes.sort_by_cached_key(name_key);
}

fn node_json(mut node: FileNode) -> Value {
    let mut out = Map::new();
    out.insert("name".into(), node.name.into());
    out.insert("type".into(), node.kind.into());
    out.insert("path".into(), node.path.into());
    if let Some(size) = node.size {
        out.insert("size".into(), (size as u64).into());
    }
    if let Some(modified) = node.modified {
        out.insert("modified".into(), modified.into());
    }
    if let Some(mut children) = node.children.take() {
        sort(&mut children);
        out.insert("children".into(), children.into_iter().map(node_json).collect());
    }
    Value::Object(out)
}

fn walk(root: &Path, depth: u32) -> String {
    let walked = topics_native::compute_file_tree(&paths::text(root), depth, Some(&paths::text(&exec::home_dir())));
    crate::native::tree(&walked);
    let mut nodes = walked.unwrap_or_default();
    sort(&mut nodes);
    Value::from_iter(nodes.into_iter().map(node_json)).to_string()
}

fn cached_tree(root: &Path, depth: u32) -> (String, String) {
    let key = (root.to_path_buf(), depth);
    let lock = || TREES.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(hit) = lock().get(&key).filter(|hit| hit.at.elapsed() < TREE_TTL) {
        return (hit.body.clone(), hit.tag.clone());
    }
    let body = walk(root, depth);
    let mut hasher = DefaultHasher::new();
    body.hash(&mut hasher);
    let tag = format!("\"{:x}\"", hasher.finish());
    let mut trees = lock();
    if trees.len() >= TREE_CACHE_ENTRIES && !trees.contains_key(&key) {
        if let Some(oldest) = trees.iter().min_by_key(|(_, v)| v.at).map(|(k, _)| k.clone()) {
            trees.remove(&oldest);
        }
    }
    trees.insert(key, CachedTree { body: body.clone(), tag: tag.clone(), at: Instant::now() });
    (body, tag)
}

/// `parseInt(text || fallback)` of the Bun routes: the leading digits, or nothing.
pub(crate) fn leading_int(text: &str) -> Option<i64> {
    let text = text.trim_start();
    let (sign, digits) = match text.strip_prefix('-') {
        Some(rest) => (-1, rest),
        None => (1, text.strip_prefix('+').unwrap_or(text)),
    };
    let end = digits.find(|c: char| !c.is_ascii_digit()).unwrap_or(digits.len());
    digits[..end].parse::<i64>().ok().map(|n| sign * n)
}

fn folder(host: &dyn Host, request: &Request) -> Result<PathBuf, Response> {
    let raw = request.filled("path").ok_or_else(|| fail(400, "path parameter required"))?;
    let path = allowed_path(host, raw)?;
    if !path.exists() {
        return Err(fail(404, "directory not found"));
    }
    Ok(path)
}

fn tree(host: &dyn Host, request: &Request) -> Answer {
    let depth = leading_int(request.filled("depth").unwrap_or("3")).unwrap_or(1).clamp(1, 64) as u32;
    let root = folder(host, request)?;
    if !root.is_dir() {
        return Err(fail(400, "path is not a directory"));
    }
    let (body, tag) = cached_tree(&root, depth);
    let headers = vec![
        ("content-type", "application/json".into()),
        ("cache-control", "no-store".into()),
        ("etag", tag.clone()),
        ("access-control-expose-headers", "ETag".into()),
    ];
    let unchanged = request.header("if-none-match") == Some(&tag);
    let mut response = Response::new(if unchanged { 304 } else { 200 }, headers, if unchanged { String::new() } else { body });
    response.watch = Some(Watch::ProjectFiles(root));
    Ok(response)
}

// --- search, content, flat list --------------------------------------------

fn search(host: &dyn Host, request: &Request) -> Answer {
    let (Some(query), Some(dir)) = (request.filled("q"), request.filled("path")) else {
        return Err(fail(400, "q and path parameters required"));
    };
    let root = allowed_path(host, dir)?;
    if !root.exists() {
        return Err(fail(404, "directory not found"));
    }
    let mut args: Vec<String> = vec!["grep".into(), "-rn".into(), "--max-count=100".into()];
    if request.param("caseSensitive") != Some("true") {
        args.push("-i".into());
    }
    if request.param("regex") != Some("true") {
        args.push("-F".into());
    }
    let data_dirs = [".git", ".topics-secrets", "data", "test-results", "videos", "uploads"];
    args.extend(HEAVY_DIRS.iter().chain(data_dirs.iter()).map(|d| format!("--exclude-dir={d}")));
    args.extend(paths::protected_dir_excludes(&root, &exec::home_dir()).into_iter().map(|d| format!("--exclude-dir={d}")));
    args.extend(["--exclude=*.lock", "--", query, "."].map(String::from));
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let done = exec::run(&argv, Run { cwd: Some(root.clone()), ..Run::default() }, exec::SEARCH)
        .map_err(|e| fail(500, format!("Search error: {e}")))?;

    let mut results = Vec::new();
    let mut readable: HashMap<String, bool> = HashMap::new();
    for raw in done.stdout.split('\n').filter(|l| !l.is_empty()) {
        let mut parts = raw.splitn(3, ':');
        let (Some(file), Some(number), Some(line)) = (parts.next(), parts.next(), parts.next()) else { continue };
        let file = file.strip_prefix("./").unwrap_or(file);
        // A search rooted in a project must not return private files through symlinks.
        let may_read = *readable
            .entry(file.to_owned())
            .or_insert_with(|| project_path(host, &paths::text(&paths::join(&root, file))).is_some());
        let Some(number) = leading_int(number).filter(|_| may_read) else { continue };
        results.push(json!({ "file": file, "line": line.chars().take(500).collect::<String>(), "lineNumber": number, "match": query }));
        if results.len() >= 100 {
            break;
        }
    }
    let mut out = json!({ "results": results });
    // A search cut short must not read as "it is not there".
    if done.timed_out {
        out["truncated"] = true.into();
    }
    Ok(ok(out))
}

fn content(host: &dyn Host, request: &Request) -> Answer {
    let raw = request.filled("path").ok_or_else(|| fail(400, "path parameter required"))?;
    let path = allowed_path(host, raw)?;
    let plain = |status, text: &str| Response::new(status, vec![("content-type", "text/plain;charset=utf-8".into())], text);
    // A hover card (`preview=1`) reads on its own: it stays out of other apps' data.
    let preview = request.param("preview") == Some("1");
    let protected = |p: &Path| paths::is_in_protected_area(p, &exec::home_dir());
    if preview && (protected(&path) || paths::real_for_new_entry(&path).is_some_and(|real| protected(&real))) {
        return Err(plain(403, "Protected folder"));
    }
    let Some(meta) = fs::metadata(&path).ok().filter(|m| m.is_file()) else {
        return Err(plain(404, "File not found"));
    };
    // A picture is drawn from `/api/media`: here it only has to exist.
    if preview && PICTURES.iter().any(|ext| path.extension().is_some_and(|own| own.eq_ignore_ascii_case(ext))) {
        return Ok(Response::new(204, vec![], ""));
    }
    if meta.len() > MAX_CONTENT {
        return Err(plain(413, "File too large (max 100KB)"));
    }
    let bytes = fs::read(&path).map_err(|e| fail(500, format!("Failed to read file: {e}")))?;
    // Which file this really is, for whoever keeps text not saved yet by file.
    let real = paths::real(&path).unwrap_or_else(|_| path.clone());
    let mut answer = Response::text(String::from_utf8_lossy(&bytes).into_owned());
    answer.headers.push(("x-real-path", paths::encode_uri_component(&paths::text(&real))));
    Ok(answer)
}

fn flat(host: &dyn Host, request: &Request) -> Answer {
    let max = leading_int(request.filled("maxFiles").unwrap_or("2000")).map(|n| n.max(0) as usize).unwrap_or(usize::MAX);
    let root = folder(host, request)?;
    let (files, truncated) = crate::flat::list(&root, max).map_err(|error| fail(500, format!("Failed to list files: {error}")))?;
    if request.param("latest") == Some("1") {
        return Ok(ok(json!({ "latest": latest_file(&root, &files) })));
    }
    let mut out = json!({ "files": files });
    if truncated {
        out["truncated"] = true.into();
    }
    Ok(ok(out))
}

/// Lockfiles and logs are written by tools, not by hand, and would win after every install.
fn written_by_tools(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    let lock = ["bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "Cargo.lock", "poetry.lock", "composer.lock"];
    lock.contains(&name) || [".log", ".tsbuildinfo"].iter().any(|end| name.len() > end.len() && name.ends_with(end))
}

/// The file a person changed last (`lib/latest-file.ts`, NEWTAB-ARC-01):
/// `{path, at}`, or null.
fn latest_file(root: &Path, files: &[String]) -> Value {
    let mut latest: Option<(&str, f64)> = None;
    for path in files.iter().filter(|p| !written_by_tools(&p.replace('\\', "/"))) {
        // Gone between the walk and here: it is not the last one.
        let Ok(changed) = fs::metadata(root.join(path)).and_then(|m| m.modified()) else { continue };
        let at = changed.duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64() * 1000.0);
        if latest.is_none_or(|(_, best)| at > best) {
            latest = Some((path, at));
        }
    }
    latest.map_or(Value::Null, |(path, at)| json!({ "path": path, "at": at }))
}

fn package_scripts(host: &dyn Host, request: &Request) -> Answer {
    let raw = request.filled("path").ok_or_else(|| fail(400, "path parameter required"))?;
    let root = allowed_path(host, raw)?;
    Ok(ok(scripts::detect(&root)))
}

// --- save, edit, undo ------------------------------------------------------

/// A byte order mark is not a change of the text.
fn without_mark(text: &str) -> &str {
    text.strip_prefix('\u{feff}').unwrap_or(text)
}

fn save(host: &dyn Host, request: &Request) -> Answer {
    let body = request.json();
    let (Some(path), Some(content)) = (field(&body, "path"), body.get("content")) else {
        return Err(fail(400, "path and content required"));
    };
    let path = allowed_path(host, path)?;
    // `expected`: the text the writer started from. Someone else wrote since:
    // nothing is overwritten, both versions go back to the person (WINDOW-08).
    if let Some(expected) = body["expected"].as_str() {
        // Gone: `null` says so.
        let current = fs::read(&path).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned());
        let now = current.as_deref().map(without_mark);
        if now != Some(without_mark(expected)) && now != content.as_str().map(without_mark) {
            return Err(crate::json_status(409, json!({ "error": "File changed on disk", "code": "file_changed", "current": current })));
        }
    }
    match content.as_str().ok_or(()).and_then(|text| fs::write(&path, text).map_err(|_| ())) {
        Ok(()) => Ok(ok(json!({ "ok": true, "path": paths::text(&path) }))),
        Err(()) => Err(fail(500, "Failed to save file")),
    }
}

fn index_path(host: &dyn Host) -> PathBuf {
    let dir = host.backups_dir();
    let _ = fs::create_dir_all(&dir);
    dir.join("index.json")
}

fn load_index(path: &Path) -> Map<String, Value> {
    fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn save_index(path: &Path, index: &Map<String, Value>) -> std::io::Result<()> {
    fs::write(path, serde_json::to_string_pretty(index).unwrap_or_default())
}

/// The same file and shape as Bun: either server can undo an edit of the other.
fn save_backup(host: &dyn Host, path: &Path, content: &str) -> std::io::Result<()> {
    let file = index_path(host);
    let mut index = load_index(&file);
    let key = paths::text(path);
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    let entry = index.entry(key.clone()).or_insert_with(|| json!([]));
    if let Some(list) = entry.as_array_mut() {
        list.push(json!({ "filePath": key, "content": content, "timestamp": now }));
        while list.len() > MAX_BACKUPS_PER_FILE {
            list.remove(0);
        }
    }
    let size = |index: &Map<String, Value>| -> usize {
        index.values().filter_map(Value::as_array).flatten().filter_map(|b| b["content"].as_str()).map(str::len).sum()
    };
    while size(&index) > MAX_TOTAL_BACKUP_BYTES {
        let oldest = index
            .iter()
            .filter_map(|(k, v)| v.get(0).and_then(|b| b["timestamp"].as_u64()).map(|t| (t, k.clone())))
            .min();
        let Some((_, key)) = oldest else { break };
        if let Some(list) = index.get_mut(&key).and_then(Value::as_array_mut) {
            list.remove(0);
            if list.is_empty() {
                index.remove(&key);
            }
        }
    }
    save_index(&file, &index)
}

fn apply_edit(host: &dyn Host, request: &Request) -> Answer {
    let body = request.json();
    let (Some(file), Some(search), Some(replace)) = (field(&body, "filePath"), body["searchText"].as_str(), body["replaceText"].as_str()) else {
        return Err(fail(400, "filePath, searchText, and replaceText required"));
    };
    let path = allowed_path(host, file)?;
    let _turn = crate::BACKUPS.lock().unwrap_or_else(|e| e.into_inner());
    if !path.exists() {
        return Err(fail(404, "File not found"));
    }
    let failed = |_| fail(500, "Failed to apply edit");
    let content = String::from_utf8_lossy(&fs::read(&path).map_err(failed)?).into_owned();
    let splice = |text: &str, at: usize, len: usize, with: &str| format!("{}{with}{}", &text[..at], &text[at + len..]);
    let unix = content.replace("\r\n", "\n");
    let trim_lines = |text: &str| text.split('\n').map(str::trim_end).collect::<Vec<_>>().join("\n");
    let (new, method) = if let Some(at) = content.find(search) {
        (splice(&content, at, search.len(), replace), "exact")
    } else if let Some((at, wanted)) = Some(search.replace("\r\n", "\n")).and_then(|w| unix.find(&w).map(|at| (at, w))) {
        (splice(&unix, at, wanted.len(), &replace.replace("\r\n", "\n")), "normalized")
    } else {
        let (trimmed, wanted) = (trim_lines(&content), trim_lines(search));
        match trimmed.find(&wanted) {
            Some(at) => (splice(&trimmed, at, wanted.len(), replace), "fuzzy-trim"),
            None => return Err(crate::json_status(400, json!({ "error": "Search text not found in file", "ok": false }))),
        }
    };
    save_backup(host, &path, &content).map_err(failed)?;
    fs::write(&path, new).map_err(failed)?;
    Ok(ok(json!({ "ok": true, "method": method })))
}

fn undo_edit(host: &dyn Host, request: &Request) -> Answer {
    let body = request.json();
    let file = field(&body, "filePath").ok_or_else(|| fail(400, "filePath required"))?;
    let path = allowed_path(host, file)?;
    let _turn = crate::BACKUPS.lock().unwrap_or_else(|e| e.into_inner());
    let index_file = index_path(host);
    let mut index = load_index(&index_file);
    let key = paths::text(&path);
    let backup = index.get_mut(&key).and_then(Value::as_array_mut).and_then(Vec::pop);
    let Some(backup) = backup else {
        return Err(crate::json_status(404, json!({ "error": "No backup available for this file", "ok": false })));
    };
    if index.get(&key).and_then(Value::as_array).is_some_and(Vec::is_empty) {
        index.remove(&key);
    }
    let failed = |e: std::io::Error| fail(500, format!("Failed to undo edit: {e}"));
    save_index(&index_file, &index).map_err(failed)?;
    fs::write(&path, backup["content"].as_str().unwrap_or_default()).map_err(failed)?;
    Ok(ok(json!({ "ok": true })))
}

// --- create, rename, delete, copy ------------------------------------------

/// The JSON body and its `path`, resolved.
pub(crate) fn body_path(host: &dyn Host, request: &Request) -> Result<(Value, PathBuf), Response> {
    let body = request.json();
    let path = field(&body, "path").ok_or_else(|| fail(400, "path required"))?;
    let path = allowed_path(host, path)?;
    Ok((body, path))
}

fn create(host: &dyn Host, request: &Request) -> Answer {
    let (body, path) = body_path(host, request)?;
    if path.exists() {
        return Err(fail(409, "Path already exists"));
    }
    let made = if body["type"] == "dir" {
        fs::create_dir_all(&path)
    } else {
        path.parent().map_or(Ok(()), fs::create_dir_all).and_then(|_| fs::write(&path, ""))
    };
    made.map_err(|e| fail(500, format!("Failed to create: {e}")))?;
    Ok(ok(json!({ "ok": true, "path": paths::text(&path) })))
}

/// The two paths of a rename: both inside, the source there, the destination free.
fn pair(host: &dyn Host, body: &Value, from: &str, to: &str) -> Result<(PathBuf, PathBuf), Response> {
    let (Some(from), Some(to)) = (field(body, from), field(body, to)) else {
        return Err(fail(400, format!("{from} and {to} required")));
    };
    let (Some(from), Some(to)) = (project_path(host, from), project_path(host, to)) else {
        return Err(invalid("Invalid path"));
    };
    if !from.exists() {
        return Err(fail(404, "Source path not found"));
    }
    if to.exists() {
        return Err(fail(409, "Destination already exists"));
    }
    Ok((from, to))
}

fn rename(host: &dyn Host, request: &Request) -> Answer {
    let (from, to) = pair(host, &request.json(), "oldPath", "newPath")?;
    fs::rename(&from, &to).map_err(|e| fail(500, format!("Failed to rename: {e}")))?;
    Ok(ok(json!({ "ok": true, "path": paths::text(&to) })))
}

fn move_entry(host: &dyn Host, request: &Request) -> Answer {
    let (from, to) = pair(host, &request.json(), "from", "to")?;
    fs::rename(&from, &to).map_err(|e| fail(500, format!("Failed to move: {e}")))?;
    Ok(ok(json!({ "ok": true })))
}

fn delete(host: &dyn Host, request: &Request) -> Answer {
    let (_, path) = body_path(host, request)?;
    if !path.exists() {
        return Err(fail(404, "Path not found"));
    }
    trash::move_to_trash(&path).map_err(|e| fail(500, e))?;
    Ok(ok(json!({ "ok": true, "trashed": true })))
}

/// `cp -r` without the process, and on Windows too: links met on the way are
/// copied as links, the named source is followed.
fn copy_tree(from: &Path, to: &Path, top: bool) -> std::io::Result<()> {
    let meta = if top { fs::metadata(from)? } else { fs::symlink_metadata(from)? };
    if meta.file_type().is_symlink() {
        let target = fs::read_link(from)?;
        #[cfg(unix)]
        return std::os::unix::fs::symlink(target, to);
        #[cfg(windows)]
        return if from.is_dir() {
            std::os::windows::fs::symlink_dir(target, to)
        } else {
            std::os::windows::fs::symlink_file(target, to)
        };
    }
    if meta.is_dir() {
        fs::create_dir(to)?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            copy_tree(&entry.path(), &to.join(entry.file_name()), false)?;
        }
        fs::set_permissions(to, meta.permissions())
    } else {
        fs::copy(from, to).map(|_| ())
    }
}

fn copy_entry(from: &Path, to: &Path) -> std::io::Result<()> {
    // A copy into itself would not end.
    if paths::is_inside(to, from) {
        return Err(std::io::Error::other("cannot copy a directory into itself"));
    }
    copy_tree(from, to, true)
}

fn copy(host: &dyn Host, request: &Request) -> Answer {
    let (from, to) = pair(host, &request.json(), "from", "to")?;
    copy_entry(&from, &to).map_err(|e| fail(500, format!("Failed to copy: {e}")))?;
    Ok(ok(json!({ "ok": true })))
}

/// `name copy`, `name copy 2`, ... the first that is free.
fn duplicate_name(path: &Path, is_dir: bool) -> PathBuf {
    let parent = path.parent().unwrap_or(path);
    let base = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
    let (mut name, ext) = match base.rfind('.') {
        Some(dot) if dot > 0 && !is_dir => (base[..dot].to_owned(), base[dot..].to_owned()),
        _ => (base.clone(), String::new()),
    };
    let mut counter = 1u64;
    let numbered = name.rsplit_once(" copy ").and_then(|(stem, n)| n.parse::<u64>().ok().map(|n| (stem.to_owned(), n)));
    if let Some((stem, n)) = numbered {
        name = stem;
        counter = n + 1;
    } else if let Some(stem) = name.strip_suffix(" copy") {
        name = stem.to_owned();
        counter = 2;
    }
    loop {
        let suffix = if counter == 1 { " copy".to_owned() } else { format!(" copy {counter}") };
        let candidate = parent.join(format!("{name}{suffix}{ext}"));
        if !candidate.exists() {
            return candidate;
        }
        counter += 1;
    }
}

fn duplicate(host: &dyn Host, request: &Request) -> Answer {
    let (_, path) = body_path(host, request)?;
    if !path.exists() {
        return Err(fail(404, "Path not found"));
    }
    let new = duplicate_name(&path, path.is_dir());
    copy_entry(&path, &new).map_err(|e| fail(500, format!("Failed to duplicate: {e}")))?;
    Ok(ok(json!({ "ok": true, "newPath": paths::text(&new) })))
}

// --- reveal ----------------------------------------------------------------

/// Is this real path a folder that is certainly just a folder? A package is a
/// folder that `open` would launch.
fn is_plain_folder(real: &Path) -> bool {
    let name = real.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    // A dot after the first letter may be a package or an Explorer shell folder.
    real.is_dir()
        && !name.chars().skip(1).any(|c| c == '.')
        && !["Contents", "desktop.ini", "AppRun"].iter().any(|marker| real.join(marker).exists())
}

fn reveal(host: &dyn Host, request: &Request) -> Answer {
    let (body, path) = body_path(host, request)?;
    let action = match body.get("action") {
        None | Some(Value::Null) => "reveal",
        Some(value) => value.as_str().filter(|a| matches!(*a, "open" | "reveal")).ok_or_else(|| fail(400, "Unknown action"))?,
    };
    if !path.exists() {
        return Err(fail(404, "Path not found"));
    }
    // Only the real path from here: a link to an application is that application.
    let real = paths::real(&path).ok().filter(|r| project_path(host, &paths::text(r)).is_some()).ok_or_else(|| invalid("Invalid path"))?;
    if action == "open" && !real.is_dir() {
        return Err(fail(400, "Not a folder"));
    }
    let open = action == "open" && is_plain_folder(&real);
    let shown = paths::text(&real);
    let select = format!("/select,{shown}");
    let parent = paths::text(real.parent().unwrap_or(&real));
    let command: Vec<&str> = if cfg!(target_os = "macos") {
        if open { vec!["open", &shown] } else { vec!["open", "-R", &shown] }
    } else if cfg!(windows) {
        // Explorer splits its argument at commas.
        if shown.contains(',') {
            return Err(fail(400, "This name cannot be shown in the file manager"));
        }
        vec!["explorer.exe", if open { &shown } else { &select }]
    } else {
        vec!["xdg-open", if open { &shown } else { &parent }]
    };
    let done = exec::run(&command, Run::default(), exec::QUERY).map_err(|e| fail(500, format!("Failed to reveal: {e}")))?;
    // Explorer exits 1 even when the window opened.
    let failed = if cfg!(windows) { done.code.is_none() } else { !done.ok() };
    if failed {
        return Err(fail(500, format!("Failed to reveal: {}", done.stderr)));
    }
    Ok(ok(json!({ "ok": true })))
}

// --- upload ----------------------------------------------------------------

pub(crate) fn part<'a>(parts: &'a [FormPart], name: &str) -> Option<&'a FormPart> {
    parts.iter().find(|p| p.name == name)
}

fn upload(host: &dyn Host, request: &Request) -> Answer {
    let Body::Form(parts) = &request.body else {
        return Err(fail(500, "Upload failed: not a multipart body"));
    };
    let text = |name| part(parts, name).map(|p| String::from_utf8_lossy(&p.data).into_owned()).filter(|v| !v.is_empty());
    let target = text("targetDir").ok_or_else(|| fail(400, "targetDir required"))?;
    let root = project_path(host, &target).ok_or_else(|| invalid("Invalid target directory"))?;
    if !root.is_dir() {
        return Err(fail(404, "Target directory not found"));
    }
    let boundary = paths::real_for_new_entry(&root).ok_or_else(|| fail(400, "Invalid target directory"))?;
    let contained = |path: &Path| paths::real_for_new_entry(path).is_some_and(|real| paths::is_inside(&real, &boundary));
    let climbs = |rel: &str| rel.split(['\\', '/']).any(|segment| segment == "..");
    let failed = |e: String| fail(500, format!("Upload failed: {e}"));
    let list = |name| -> Result<Vec<String>, Response> {
        text(name).map_or(Ok(Vec::new()), |raw| serde_json::from_str(&raw).map_err(|e| failed(e.to_string())))
    };
    let relative = list("relativePaths")?;
    let empty_dirs = list("emptyDirs")?;
    let files: Vec<&FormPart> = parts.iter().filter(|p| p.name == "files" && p.file_name.is_some()).collect();
    if files.is_empty() && empty_dirs.is_empty() {
        return Err(fail(400, "No files provided"));
    }
    for dir in &empty_dirs {
        let path = paths::join(&root, dir);
        if climbs(dir) || !contained(&path) {
            return Err(fail(400, "Invalid directory path"));
        }
        fs::create_dir_all(&path).map_err(|e| failed(e.to_string()))?;
    }
    let mut uploaded = Vec::new();
    for (i, file) in files.iter().enumerate() {
        let name = file.file_name.as_deref().unwrap_or_default();
        if file.data.len() > MAX_UPLOAD_PART {
            return Err(fail(413, format!("File \"{name}\" exceeds 5GB limit")));
        }
        let rel = relative.get(i).filter(|r| !r.is_empty()).map_or(name, String::as_str);
        let mut path = paths::join(&root, rel);
        if climbs(rel) || !contained(&path) {
            return Err(fail(400, "Invalid file path"));
        }
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| failed(e.to_string()))?;
        }
        if path.exists() {
            let dir = path.parent().unwrap_or(&root).to_path_buf();
            let full = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
            let (stem, ext) = match full.rfind('.') {
                Some(dot) if dot > 0 => full.split_at(dot),
                _ => (full.as_str(), ""),
            };
            let mut counter = 1;
            while path.exists() {
                path = dir.join(format!("{stem} ({counter}){ext}"));
                counter += 1;
            }
        }
        // The conflict name is a new destination: a dangling link must not redirect it.
        if !contained(&path) {
            return Err(fail(400, "Invalid file path"));
        }
        fs::write(&path, &file.data).map_err(|e| failed(e.to_string()))?;
        uploaded.push(paths::text(&path));
    }
    Ok(ok(json!({ "ok": true, "uploaded": uploaded })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Body;

    struct Folder(PathBuf);

    impl Host for Folder {
        fn project_dirs(&self, _: bool) -> Vec<PathBuf> {
            vec![self.0.clone()]
        }
        fn backups_dir(&self) -> PathBuf {
            self.0.clone()
        }
        fn uploads_dir(&self) -> PathBuf {
            self.0.clone()
        }
        fn app_data_dir(&self) -> PathBuf {
            self.0.clone()
        }
        fn media_dirs(&self) -> Vec<PathBuf> {
            Vec::new()
        }
    }

    fn folder(name: &str) -> Folder {
        let dir = std::env::temp_dir().join(format!("files-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Folder(paths::real(&dir).unwrap())
    }

    fn ask(host: &Folder, method: &str, path: &str, query: Vec<(String, String)>, body: Value) -> Response {
        let request = Request { method: method.into(), path: path.into(), query, headers: vec![], body: Body::Bytes(body.to_string().into_bytes()) };
        crate::handle(host, &request).unwrap()
    }

    /// WINDOW-08: a save that says which text it started from never goes over someone else's.
    #[test]
    fn a_file_changed_meanwhile_is_left_as_it_is_and_its_text_comes_back() {
        let host = folder("expected");
        let file = host.0.join("notes.txt");
        let save = |content: &str| ask(&host, "POST", "/api/files/save", vec![], json!({ "path": paths::text(&file), "content": content, "expected": "start\n" }));
        let said = |r: &Response| serde_json::from_slice::<Value>(&r.body).unwrap();

        fs::write(&file, "agent\n").unwrap();
        let refused = save("mine\n");
        assert_eq!((refused.status, &said(&refused)["code"], &said(&refused)["current"]), (409, &json!("file_changed"), &json!("agent\n")));
        assert_eq!(fs::read_to_string(&file).unwrap(), "agent\n");

        // As it was, a byte order mark apart, or already with the same text.
        fs::write(&file, "\u{feff}start\n").unwrap();
        assert_eq!(save("mine\n").status, 200);
        assert_eq!(save("mine\n").status, 200);

        // Gone: not made again without a word.
        fs::remove_file(&file).unwrap();
        let gone = save("mine\n");
        assert_eq!((gone.status, &said(&gone)["current"]), (409, &Value::Null));
        assert!(!file.exists());
        fs::remove_dir_all(&host.0).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn reading_says_which_file_it_really_is() {
        let host = folder("real");
        let (file, link) = (host.0.join("a note.txt"), host.0.join("link.txt"));
        fs::write(&file, "x").unwrap();
        std::os::unix::fs::symlink(&file, &link).unwrap();
        let read = ask(&host, "GET", "/api/files/content", vec![("path".into(), paths::text(&link))], Value::Null);
        let real = read.headers.iter().find(|(name, _)| *name == "x-real-path").map(|(_, value)| value.clone());
        assert_eq!(real, Some(paths::encode_uri_component(&paths::text(&file))));
        assert!(real.unwrap().ends_with("a%20note.txt"));
        fs::remove_dir_all(&host.0).unwrap();
    }
}
