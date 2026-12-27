//! Files as the Node calls of the routes read and write them.

use std::path::{Component, Path, PathBuf};

use serde_json::Value;

use crate::js;

/// `readFileSync(path, "utf8")`.
pub fn text(path: &Path) -> std::io::Result<String> {
    std::fs::read(path).map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

/// `JSON.parse(readFileSync(path))`; `None` where Bun would throw.
pub fn json(path: &Path) -> Option<Value> {
    serde_json::from_str(&text(path).ok()?).ok()
}

/// `path.join`: separators collapsed, `.` and `..` resolved.
pub fn join(base: &Path, more: &str) -> PathBuf {
    let mut out = PathBuf::new();
    let more = Path::new(more);
    for part in base.components().chain(more.components().filter(|c| !matches!(c, Component::RootDir | Component::Prefix(_)))) {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                } else if !out.has_root() {
                    out.push("..");
                }
            }
            other => out.push(other),
        }
    }
    out
}

/// `safeWrite` of `server/agents/config-files.ts`: backup, then atomic write.
pub fn safe_write(file: &Path, data: &str, home: &Path) -> std::io::Result<()> {
    let backups = home.join("backups");
    std::fs::create_dir_all(&backups)?;
    let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    if file.exists() {
        let stamp = js::iso_time(js::now_ms()).replace([':', '.'], "-");
        std::fs::copy(file, backups.join(format!("{name}.{stamp}")))?;
    }
    let tmp = file.with_file_name(format!("{name}.tmp-{}", std::process::id()));
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn joins_as_node_does() {
        assert_eq!(join(Path::new("/a/b"), "../c/./d"), PathBuf::from("/a/c/d"));
        assert_eq!(join(Path::new("/a"), "/b"), PathBuf::from("/a/b"));
    }
}
