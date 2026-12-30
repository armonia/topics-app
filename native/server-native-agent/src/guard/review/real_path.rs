//! The paths of a request at their real place, as the working folder of the
//! prompt is (`withRealPaths` of `permission-reviewer.ts`): one folder written
//! through a link and directly read as two, and every write inside it was
//! refused. A link that leaves the folder now reads as outside it.

use std::path::{Component, Path, PathBuf};

use serde_json::{Map, Value};

/// The keys of a file tool's input that name a file or a folder.
const PATH_KEYS: [&str; 3] = ["file_path", "notebook_path", "path"];
const FILE_TOOLS: [&str; 8] = ["Write", "Edit", "MultiEdit", "NotebookEdit", "Read", "Glob", "Grep", "LS"];

/// `path.resolve` of an absolute path: `.` and `..` folded, by the text alone.
fn lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Windows answers `canonicalize` in the `\\?\` form, which nobody types.
fn plain(path: PathBuf) -> PathBuf {
    let Some(text) = path.to_str() else { return path };
    if let Some(share) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{share}"));
    }
    match text.strip_prefix(r"\\?\") {
        Some(rest) => PathBuf::from(rest),
        None => path,
    }
}

/// Links resolved; of a path that does not exist yet, the nearest existing parent is.
fn canonical(path: &Path) -> PathBuf {
    match std::fs::canonicalize(path) {
        Ok(real) => plain(real),
        Err(_) => match (path.parent(), path.file_name()) {
            (Some(parent), Some(name)) => canonical(parent).join(name),
            _ => path.to_path_buf(),
        },
    }
}

/// Where an absolute path really is, when a link on the way changes its spelling.
pub fn through_link(path: &str) -> Option<String> {
    if !Path::new(path).is_absolute() {
        return None;
    }
    let written = lexical(Path::new(path));
    let real = canonical(&written);
    let same = if cfg!(windows) { real.to_string_lossy().to_lowercase() == written.to_string_lossy().to_lowercase() } else { real == written };
    (!same).then(|| real.to_string_lossy().into_owned())
}

/// The input the model reads, and what the agent had typed where the two differ.
pub fn with_real_paths(tool: &str, input: &Value) -> (Value, Option<Map<String, Value>>) {
    let Some(object) = input.as_object().filter(|_| FILE_TOOLS.contains(&tool)) else { return (input.clone(), None) };
    let mut object = object.clone();
    let mut written = Map::new();
    for key in PATH_KEYS {
        let Some(typed) = object.get(key).and_then(Value::as_str).map(str::to_string) else { continue };
        let Some(real) = through_link(&typed) else { continue };
        written.insert(key.into(), Value::String(typed));
        object.insert(key.into(), Value::String(real));
    }
    (Value::Object(object), (!written.is_empty()).then_some(written))
}
