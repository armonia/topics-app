//! `write-roots.ts`: extra folders `write_file` and `edit_file` may write into,
//! declared per workspace in a file outside every workspace. Missing,
//! unreadable or malformed means no extra roots.

use serde_json::Value;

use super::js;

pub const WRITE_ROOTS_FILE: &str = "native-write-roots.json";

/// `<app data>/native-write-roots.json`.
pub fn default_write_roots_file() -> String {
    js::join(&[&topics_server_core::dirs::app_data_dir().to_string_lossy(), WRITE_ROOTS_FILE])
}

/// `expandHome`.
fn expand_home(input: &str) -> String {
    let trimmed = js::trim(input);
    if trimmed == "~" {
        return js::home();
    }
    match trimmed.strip_prefix('~').filter(|rest| rest.starts_with(['/', '\\'])) {
        Some(rest) => format!("{}{rest}", js::home()),
        None => trimmed.to_string(),
    }
}

fn same(a: &str, b: &str) -> bool {
    let (x, y) = (js::resolve(&[a]), js::resolve(&[b]));
    if cfg!(any(windows, target_os = "macos")) {
        x.to_lowercase() == y.to_lowercase()
    } else {
        x == y
    }
}

/// The roots declared for `workspace`, absolute.
pub fn load_write_roots(workspace: &str, file: &str) -> Vec<String> {
    let Ok(bytes) = std::fs::read(file) else { return Vec::new() };
    let Ok(Value::Object(parsed)) = serde_json::from_str::<Value>(&String::from_utf8_lossy(&bytes)) else { return Vec::new() };
    // `Object.entries`: integer-like keys first, the others as written.
    let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
    let mut entries: Vec<(&String, &Value)> = parsed.iter().collect();
    entries.sort_by_key(|(k, _)| index(k).map_or((1, 0), |n| (0, n)));
    let mut roots = Vec::new();
    for (ws, list) in entries {
        let Value::Array(list) = list else { continue };
        if !same(&expand_home(ws), workspace) {
            continue;
        }
        for item in list {
            let Value::String(item) = item else { continue };
            if js::trim(item).is_empty() {
                continue;
            }
            let abs = js::resolve(&[&expand_home(js::trim(item))]);
            // A filesystem root is a generic widening, not a declaration.
            if js::resolve(&[&abs, ".."]) == abs {
                continue;
            }
            roots.push(abs);
        }
    }
    roots
}

/// True when the absolute path `abs` sits inside one of `roots`.
pub fn inside_any_root(abs: &str, roots: &[String]) -> bool {
    roots.iter().any(|root| {
        let rel = js::relative(root, abs);
        !rel.starts_with("..") && !js::is_absolute(&rel)
    })
}
