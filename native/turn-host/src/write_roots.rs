//! Extra folders `write_file` and `edit_file` may write into, declared per
//! workspace in `native-write-roots.json` (`write-roots.ts`). The file lives in
//! the app data dir, outside every workspace, so an agent cannot widen its own
//! perimeter by writing it; the server names it in the turn spec. It is read
//! again at every write, as on the server: an edit counts from the next call.
//! Shape: `{ "<workspace path>": ["~/Projects", "~/bin"] }`. A missing,
//! unreadable or malformed file means no extra roots.

use crate::js_path::{is_absolute, relative, resolve_abs};
use serde_json::Value;
use std::path::Path;

/// `expandHome`: trims, expands a leading `~` or `~/`.
fn expand_home(input: &str, home: &Path) -> String {
    let t = crate::js_text::trim(input);
    let h = home.to_string_lossy();
    if t == "~" {
        return h.into_owned();
    }
    match t.strip_prefix("~/") {
        Some(rest) => format!("{h}/{rest}"),
        None => t.to_string(),
    }
}

/// Paths are case-insensitive on macOS and Windows, as `same` assumes there.
fn same(a: &str, b: &str) -> bool {
    let (x, y) = (resolve_abs(a), resolve_abs(b));
    if cfg!(any(target_os = "macos", target_os = "windows")) {
        x.to_lowercase() == y.to_lowercase()
    } else {
        x == y
    }
}

/// `loadWriteRoots`: the roots declared for `workspace`, absolute. Never fails.
pub fn load(file: Option<&str>, workspace: &str, home: &Path) -> Vec<String> {
    let Some(text) = file.and_then(|f| std::fs::read_to_string(f).ok()) else { return Vec::new() };
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&text) else { return Vec::new() };
    let mut roots = Vec::new();
    for (ws, list) in map {
        let Value::Array(list) = list else { continue };
        let key = expand_home(&ws, home);
        if !is_absolute(&key) || !same(&key, workspace) {
            continue;
        }
        for r in list.iter().filter_map(Value::as_str) {
            if crate::js_text::trim(r).is_empty() {
                continue;
            }
            let expanded = expand_home(crate::js_text::trim(r), home);
            // The server resolves a relative root against its own cwd, which this host does not know: none is taken.
            if !is_absolute(&expanded) {
                continue;
            }
            let abs = resolve_abs(&expanded);
            // A filesystem root is a generic widening, not a declaration.
            if Path::new(&abs).parent().is_some() {
                roots.push(abs);
            }
        }
    }
    roots
}

/// `insideAnyRoot`.
pub fn inside_any(abs: &str, roots: &[String]) -> bool {
    roots.iter().any(|root| !relative(root, abs).starts_with(".."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roots_are_per_workspace_and_never_the_root() {
        let dir = std::env::temp_dir().join(format!("turn-host-roots-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("native-write-roots.json");
        let home = Path::new("/h");
        std::fs::write(&file, r#"{"/w/p": ["/x/extra", "~/bin", "/", "rel"], "/w/other": ["/y"], "/w/bad": "nope"}"#).unwrap();
        let f = file.to_string_lossy();
        assert_eq!(load(Some(&f), "/w/p", home), vec!["/x/extra".to_string(), "/h/bin".to_string()]);
        assert!(load(Some(&f), "/w/none", home).is_empty());
        assert!(load(None, "/w/p", home).is_empty());
        std::fs::write(&file, "not json").unwrap();
        assert!(load(Some(&f), "/w/p", home).is_empty());
        assert!(inside_any("/x/extra/a/b", &["/x/extra".into()]));
        assert!(!inside_any("/x/extra2/a", &["/x/extra".into()]));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Every path there starts from a drive: asked for a leading `/`, the file declared nothing.
    #[cfg(windows)]
    #[test]
    fn roots_declared_from_a_drive_count_and_a_whole_drive_does_not() {
        let dir = std::env::temp_dir().join(format!("turn-host-roots-drive-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("native-write-roots.json");
        std::fs::write(&file, r#"{"C:\\Work\\p": ["D:\\extra", "~/bin", "C:\\", "E:/", "rel"]}"#).unwrap();
        let roots = load(Some(&file.to_string_lossy()), r"c:\work\p", Path::new(r"C:\Users\me"));
        assert_eq!(roots, vec!["D:/extra".to_string(), "C:/Users/me/bin".to_string()]);
        assert!(inside_any(r"D:\extra\a.txt", &roots));
        assert!(!inside_any(r"D:\extra2\a.txt", &roots));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
