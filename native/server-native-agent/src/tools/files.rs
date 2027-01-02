//! `read_file`, `write_file`, `edit_file` and `todo_write` of `executeTool`.
//! `Err` is what the TypeScript throws: the caller answers it as an error.

use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use base64::Engine;
use regex::Regex;
use serde_json::{Map, Value};
use topics_server_core::paths;

use super::{expand_home, image_normalize, js, safe_path, shape, ToolDeps};
use crate::image_views;
use crate::api::{ToolContext, ToolImage, ToolResult};

const MAX_READ_BYTES: usize = 120_000;

/// The message of a Node file-system error.
fn node_error(error: &std::io::Error, syscall: &str, path: &Path) -> String {
    let (code, text) = match error.kind() {
        ErrorKind::NotFound => ("ENOENT", "no such file or directory"),
        ErrorKind::PermissionDenied => ("EACCES", "permission denied"),
        ErrorKind::AlreadyExists => ("EEXIST", "file already exists"),
        ErrorKind::NotADirectory => ("ENOTDIR", "not a directory"),
        ErrorKind::IsADirectory => ("EISDIR", "illegal operation on a directory"),
        ErrorKind::ReadOnlyFilesystem => ("EROFS", "read-only file system"),
        ErrorKind::StorageFull => ("ENOSPC", "no space left on device"),
        ErrorKind::InvalidFilename => ("ENAMETOOLONG", "name too long"),
        _ => return error.to_string(),
    };
    format!("{code}: {text}, {syscall} '{}'", path.display())
}

fn absolute(raw: &str, workspace: &str) -> PathBuf {
    if Path::new(raw).is_absolute() {
        paths::resolve(raw)
    } else {
        paths::resolve(paths::resolve(workspace).join(raw))
    }
}

/// Like `safe_path`, for reading only: a raster image may sit outside the
/// workspace, decided on its bytes. The flag says the path is outside.
fn resolve_read_path(ctx: &ToolContext, raw: &str) -> Result<(PathBuf, bool), String> {
    static RASTER_NAME: OnceLock<Option<Regex>> = OnceLock::new();
    let expanded = expand_home(raw);
    let refusal = match safe_path(&ctx.workspace, &expanded) {
        Ok(path) => return Ok((path, false)),
        Err(refusal) => refusal,
    };
    let path = absolute(&expanded, &ctx.workspace);
    if !path.exists() {
        let raster = RASTER_NAME.get_or_init(|| Regex::new(r"(?i-u)\.(png|jpe?g|gif|webp)$").ok());
        return match raster.as_ref() {
            Some(raster) if raster.is_match(&path.to_string_lossy()) => Ok((path, true)),
            _ => Err(refusal),
        };
    }
    let metadata = std::fs::metadata(&path).map_err(|e| node_error(&e, "stat", &path))?;
    if metadata.is_file() && shape::shape_of_file(&path).is_some_and(|s| s.format.is_some()) {
        return Ok((path, true));
    }
    Err(refusal)
}

/// `Array.prototype.slice` bounds.
fn slice_index(n: f64, len: usize) -> usize {
    let len_f = len as f64;
    let n = if n.is_nan() { 0.0 } else { n.trunc() };
    let n = if n < 0.0 { (len_f + n).max(0.0) } else { n.min(len_f) };
    n as usize
}

pub(super) fn read_file(input: &Map<String, Value>, ctx: &ToolContext) -> Result<ToolResult, String> {
    let shown = js::string(input.get("path"));
    let (path, outside) = resolve_read_path(ctx, &shown)?;
    if !path.exists() {
        let named = if outside { paths::text(&path) } else { shown };
        return Ok(ToolResult::error(format!("file non trovato: {named}"))); // allow-italian: text the model reads
    }
    let metadata = std::fs::metadata(&path).map_err(|e| node_error(&e, "stat", &path))?;
    if metadata.is_dir() {
        return Ok(ToolResult::error(format!("{shown} è una directory, non un file"))); // allow-italian: text the model reads
    }
    // The format comes from the bytes, never from the extension.
    if let Some(shape) = shape::shape_of_file(&path).filter(|s| s.format.is_some()) {
        let bytes = std::fs::read(&path).map_err(|e| node_error(&e, "open", &path))?;
        let id = image_views::content_id(&bytes);
        let views = ctx.image_views.as_ref().map_or(0, |count| count(&id));
        if views >= image_views::MAX_IMAGE_VIEWS {
            return Ok(ToolResult::error(image_views::refusal(&shown)));
        }
        let caption = image_normalize::image_caption(&shown, shape.width, shape.height);
        return Ok(ToolResult {
            content: format!("{caption}\n{}", image_views::view_note(&id, views)),
            images: Some(vec![ToolImage {
                media_type: format!("image/{}", shape.format.unwrap_or_default()),
                data: base64::engine::general_purpose::STANDARD.encode(bytes),
                label: shown,
            }]),
            ..ToolResult::default()
        });
    }
    if outside {
        return Ok(ToolResult::error(format!("percorso fuori dalla workspace: {shown}"))); // allow-italian: text the model reads
    }
    let bytes = std::fs::read(&path).map_err(|e| node_error(&e, "open", &path))?;
    let raw = String::from_utf8_lossy(&bytes);
    let lines: Vec<&str> = raw.split('\n').collect();
    let offset = js::number(input.get("offset"));
    let start = (if offset.is_nan() || offset == 0.0 { 1.0 } else { offset } - 1.0).max(0.0);
    let end = if js::truthy(input.get("limit")) { start + js::number(input.get("limit")) } else { lines.len() as f64 };
    let (from, to) = (slice_index(start, lines.len()), slice_index(end, lines.len()));
    let slice = lines.get(from..to.max(from)).unwrap_or_default();
    if js::len(&slice.join("\n")) > MAX_READ_BYTES {
        return Ok(ToolResult::error(format!("file troppo grande: usa offset/limit ({} byte)", metadata.len()))); // allow-italian: text the model reads
    }
    let numbered = slice
        .iter()
        .enumerate()
        .map(|(i, line)| format!("{:>6}\t{line}", topics_server_core::js::number(start + i as f64 + 1.0)))
        .collect::<Vec<_>>()
        .join("\n");
    Ok(ToolResult::ok(if numbered.is_empty() { "(file vuoto)".into() } else { numbered })) // allow-italian: text the model reads
}

/// Like `safe_path`, for writing: also the OS scratch folder and the roots
/// declared for the workspace. With no guard wired, neither.
fn safe_write_path(deps: &ToolDeps, ctx: &ToolContext, raw: &str) -> Result<PathBuf, String> {
    let expanded = expand_home(raw);
    let lexical = safe_path(&ctx.workspace, &expanded).and_then(|path| {
        // With no guard wired, a link inside the workspace must not carry a write out of it.
        let workspace = paths::resolve(&ctx.workspace);
        let stays = || {
            let real = paths::real_for_new_entry(&path)?;
            paths::is_inside(&real, &paths::real_or_same(&workspace)).then_some(())
        };
        if deps.guards.write_roots(&workspace).is_none() && stays().is_none() {
            return Err(format!("percorso fuori dalla workspace: {expanded}")); // allow-italian: text the model reads
        }
        Ok(path)
    });
    lexical.or_else(|refusal| {
        let path = absolute(&expanded, &ctx.workspace);
        let workspace = paths::resolve(&ctx.workspace);
        let Some(declared) = deps.guards.write_roots(&workspace) else { return Err(refusal) };
        let scratch = [std::env::temp_dir(), PathBuf::from("/tmp")];
        let inside = |root: &Path| paths::below(&path, root).is_some_and(|rest| !rest.to_string_lossy().starts_with(".."));
        if scratch.iter().any(|root| inside(root)) || declared.iter().any(|root| inside(Path::new(root))) {
            Ok(path)
        } else {
            Err(refusal)
        }
    })
}

/// `mkdirSync(dir, { recursive: true })`: what it throws names the folder asked for.
fn make_dirs(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| node_error(&e, "mkdir", dir))
}

pub(super) fn write_file(deps: &ToolDeps, input: &Map<String, Value>, ctx: &ToolContext) -> Result<ToolResult, String> {
    let shown = js::string(input.get("path"));
    let path = safe_write_path(deps, ctx, &shown)?;
    if let Some(dir) = path.parent() {
        make_dirs(dir)?;
    }
    let content = js::string_or_empty(input.get("content"));
    // The first word of the answer proves whether the file was new: "delete forever" removes only those.
    let said = match path.symlink_metadata() {
        Ok(_) => "scritto", // allow-italian: text the model reads
        // `lstatSync` swallows only a missing file: what else it throws is Bun's answer.
        Err(e) if e.kind() == ErrorKind::InvalidFilename => return Err(node_error(&e, "lstat", &path)),
        Err(_) => "creato", // allow-italian: text the model reads
    };
    std::fs::write(&path, &content).map_err(|e| node_error(&e, "open", &path))?;
    Ok(ToolResult::ok(format!("{said} {shown} ({} byte)", js::len(&content))))
}

/// The replacement string of `String.prototype.replace` with a string pattern:
/// `$$`, `$&`, `` $` `` and `$'` are expanded there, so they are here too.
fn substitution(replacement: &str, matched: &str, before: &str, after: &str) -> String {
    let mut out = String::new();
    let mut chars = replacement.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '$' {
            out.push(c);
            continue;
        }
        let expanded = match chars.peek() {
            Some('$') => "$",
            Some('&') => matched,
            Some('`') => before,
            Some('\'') => after,
            _ => {
                out.push('$');
                continue;
            }
        };
        out.push_str(expanded);
        chars.next();
    }
    out
}

pub(super) fn edit_file(deps: &ToolDeps, input: &Map<String, Value>, ctx: &ToolContext) -> Result<ToolResult, String> {
    let shown = js::string(input.get("path"));
    let path = safe_write_path(deps, ctx, &shown)?;
    if !path.exists() {
        return Ok(ToolResult::error(format!("file non trovato: {shown}"))); // allow-italian: text the model reads
    }
    let bytes = std::fs::read(&path).map_err(|e| {
        // Reading a folder fails at `read`, which names no path.
        if e.kind() == ErrorKind::IsADirectory {
            "EISDIR: illegal operation on a directory, read".into()
        } else {
            node_error(&e, "open", &path)
        }
    })?;
    let raw = String::from_utf8_lossy(&bytes);
    let old = js::string_or_empty(input.get("old"));
    if old.is_empty() {
        return Ok(ToolResult::error("`old` non può essere vuoto")); // allow-italian: text the model reads
    }
    Ok(match raw.matches(old.as_str()).count() {
        0 => ToolResult::error(format!("`old` non trovato in {shown}")), // allow-italian: text the model reads
        1 => {
            let Some((before, after)) = raw.split_once(old.as_str()) else { return Err("edit failed".into()) };
            let new = substitution(&js::string_or_empty(input.get("new")), &old, before, after);
            std::fs::write(&path, format!("{before}{new}{after}")).map_err(|e| node_error(&e, "open", &path))?;
            ToolResult::ok(format!("modificato {shown}")) // allow-italian: text the model reads
        }
        n => ToolResult::error(format!("`old` compare {n} volte in {shown}: aggiungi contesto per renderlo unico")), // allow-italian: text the model reads
    })
}

/// The plan is the result: nothing is written or run. Only refuses a shape that
/// would render as an empty card, and answers a tally.
pub(super) fn todo_write(input: &Map<String, Value>) -> ToolResult {
    let raw = match input.get("todos") {
        Some(Value::Array(list)) if !list.is_empty() => list,
        _ => return ToolResult::error("`todos` must be a non-empty array of {content, status}"),
    };
    let mut statuses = Vec::with_capacity(raw.len());
    for todo in raw {
        let content = js::string_or_empty(todo.get("content"));
        let content = js::trim(&content);
        let status = js::string_or_empty(todo.get("status"));
        if content.is_empty() {
            return ToolResult::error("every todo needs a non-empty `content`");
        }
        if !matches!(status.as_str(), "pending" | "in_progress" | "completed") {
            return ToolResult::error(format!("unknown status \"{status}\" for \"{content}\": use pending, in_progress or completed"));
        }
        statuses.push(status);
    }
    let count = |status: &str| statuses.iter().filter(|s| *s == status).count();
    let running = count("in_progress");
    // More than one in progress is said, not refused: the point is focus, not validity.
    let note = if running > 1 { format!(" ({running} at once: keep one)") } else { String::new() };
    ToolResult::ok(format!(
        "plan updated: {} done, {running} in progress{note}, {} pending, {} total",
        count("completed"),
        count("pending"),
        statuses.len()
    ))
}
