//! `server/agents/config-files.ts`, and the JSON behaviours of JavaScript the
//! configuration files are read and written with.

use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

use serde_json::Value;

use crate::jsx;

/// `readFileSync(path, "utf8")`.
pub(crate) fn read_utf8(path: &Path) -> io::Result<String> {
    fs::read(path).map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

pub fn read_json(path: &Path) -> Result<Value, String> {
    let text = read_utf8(path).map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| format!("JSON Parse error: {e}"))
}

/// `Object.entries`: integer-like keys first and ascending, the others as written.
/// Strings and arrays have their indices as keys.
pub(crate) fn entries(value: &Value) -> Vec<(String, Value)> {
    match value {
        Value::Object(map) => {
            let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
            let mut indexed: Vec<_> = map.iter().filter_map(|(k, v)| Some((index(k)?, (k.clone(), v.clone())))).collect();
            indexed.sort_by_key(|e| e.0);
            let others = map.iter().filter(|(k, _)| index(k).is_none()).map(|(k, v)| (k.clone(), v.clone()));
            indexed.into_iter().map(|e| e.1).chain(others).collect()
        }
        Value::Array(items) => items.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone())).collect(),
        Value::String(s) => s.chars().enumerate().map(|(i, c)| (i.to_string(), Value::from(c.to_string()))).collect(),
        _ => Vec::new(),
    }
}

/// `JSON.stringify(value, null, 2)`.
pub(crate) fn pretty(value: &Value, depth: usize, out: &mut String) {
    let pad = |n: usize| "  ".repeat(n);
    match value {
        Value::Array(items) if !items.is_empty() => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                out.push_str(if i > 0 { ",\n" } else { "\n" });
                out.push_str(&pad(depth + 1));
                pretty(item, depth + 1, out);
            }
            out.push_str(&format!("\n{}]", pad(depth)));
        }
        Value::Object(map) if !map.is_empty() => {
            out.push('{');
            for (i, (key, item)) in entries(value).iter().enumerate() {
                out.push_str(if i > 0 { ",\n" } else { "\n" });
                out.push_str(&pad(depth + 1));
                out.push_str(&jsx::stringify(&Value::from(key.as_str())));
                out.push_str(": ");
                pretty(item, depth + 1, out);
            }
            out.push_str(&format!("\n{}}}", pad(depth)));
        }
        other => out.push_str(&jsx::stringify(other)),
    }
}

/// `path.resolve(base, path)`, lexical.
pub(crate) fn resolve(base: &Path, path: &str) -> PathBuf {
    let cwd = std::env::current_dir().unwrap_or_default();
    let mut out = PathBuf::new();
    for component in cwd.join(base).join(path).components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Backup then atomic write; returns the backup path.
pub fn safe_write(file: &Path, data: &str, home: &Path, now_ms: i64) -> io::Result<Option<String>> {
    let dir = home.join("backups");
    fs::create_dir_all(&dir)?;
    let mut backup = None;
    if file.exists() {
        let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let stamp = jsx::iso_time(now_ms).replace([':', '.'], "-");
        let target = dir.join(format!("{name}.{stamp}"));
        fs::copy(file, &target)?;
        backup = Some(target.to_string_lossy().into_owned());
    }
    let mut tmp = file.as_os_str().to_owned();
    tmp.push(format!(".tmp-{}", std::process::id()));
    fs::write(&tmp, data)?;
    fs::rename(&tmp, file)?;
    Ok(backup)
}
