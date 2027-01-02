//! `server/lib/protected-app-data.ts`: other apps' private data, which no walk,
//! search or watch of the server enters on its own. A walk never crosses INTO a
//! protected area it did not start in.

use std::path::{Path, PathBuf, MAIN_SEPARATOR, MAIN_SEPARATOR_STR};

use topics_server_files::paths;
use unicode_normalization::UnicodeNormalization;

use super::node_join;

/// Folders under `~/Library` that hold another app's private data.
pub const PROTECTED_LIBRARY_DIRS: [&str; 6] = ["Containers", "Group Containers", "Mail", "Messages", "Safari", "Calendars"];

const MEDIA_LIBRARY_SUFFIXES: [&str; 6] = [".photoslibrary", ".photolibrary", ".migratedphotolibrary", ".aplibrary", ".musiclibrary", ".tvlibrary"];
/// Protected by their whole name, wherever they sit: one more library, and the folder Topics keeps for itself.
const PROTECTED_NAMES: [&str; 2] = ["Photo Booth Library", ".topics-secrets"];
const FOLD_CASE: bool = cfg!(any(windows, target_os = "macos"));

/// A name as the file system compares it (NFKC, then upper and lower case).
fn fold(s: &str) -> String {
    if FOLD_CASE { s.nfkc().collect::<String>().to_uppercase().to_lowercase() } else { s.to_owned() }
}

fn key(path: &str) -> String {
    fold(&paths::text(&paths::resolve(path)))
}

fn inside(candidate: &str, dir: &str) -> bool {
    paths::is_inside(Path::new(candidate), Path::new(dir))
}

fn is_protected_name(name: &str) -> bool {
    let n = fold(name);
    MEDIA_LIBRARY_SUFFIXES.iter().any(|s| n.ends_with(s)) || PROTECTED_NAMES.iter().any(|m| fold(m) == n)
}

/// Every protected area `abs` lies in (the area's own root, case-folded).
fn areas_of(abs: &str, home: &str, whole_library: bool) -> Vec<String> {
    let p = key(abs);
    let mut out = Vec::new();
    if !home.is_empty() {
        let lib = key(&node_join(&[home, "Library"]));
        if inside(&p, &lib) {
            if whole_library {
                out.push(lib);
            }
            for d in PROTECTED_LIBRARY_DIRS {
                let area = key(&node_join(&[home, "Library", d]));
                if inside(&p, &area) {
                    out.push(area);
                }
            }
        }
    }
    let resolved = paths::text(&paths::resolve(abs));
    let parts: Vec<&str> = resolved.split(MAIN_SEPARATOR).collect();
    for i in 1..=parts.len() {
        if is_protected_name(parts[i - 1]) {
            let area = parts[..i].join(MAIN_SEPARATOR_STR);
            out.push(key(if area.is_empty() { MAIN_SEPARATOR_STR } else { &area }));
        }
    }
    out
}

fn crosses(target: &str, start: &str, home: &str, whole_library: bool) -> bool {
    let own = areas_of(start, home, whole_library);
    areas_of(target, home, whole_library).iter().any(|a| !own.contains(a))
}

/// May a walk rooted at `root` enter `dir`? `true` = it must not.
pub fn is_protected_from_walk(dir: &str, root: &str, home: &str) -> bool {
    crosses(dir, root, home, true)
}

/// May a search start at `root`, chosen by an agent working in `workspace`?
pub fn is_protected_root(root: &str, workspace: &str, home: &str) -> bool {
    crosses(root, workspace, home, false)
}

/// Does a recursive walk or watch of `root` reach other apps' data?
pub fn reaches_protected_app_data(root: &str, home: &str) -> bool {
    !home.is_empty() && inside(&key(&node_join(&[home, "Library"])), &key(root))
}

/// `*.photoslibrary` as a glob that matches it in any case.
fn caseless(pattern: &str) -> String {
    pattern
        .chars()
        .map(|c| if c.is_ascii_alphabetic() { format!("[{}{}]", c.to_ascii_lowercase(), c.to_ascii_uppercase()) } else { c.to_string() })
        .collect()
}

/// Names to hand a `grep -r` as `--exclude-dir`, for a search rooted at `root`.
pub fn protected_dir_excludes(root: &str, home: &str) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    if !home.is_empty() {
        let lib = key(&node_join(&[home, "Library"]));
        let r = key(root);
        if r == lib {
            names.extend(PROTECTED_LIBRARY_DIRS.map(String::from));
        } else if inside(&lib, &r) {
            names.push("Library".into());
        }
    }
    let library_names = names.len();
    names.extend(MEDIA_LIBRARY_SUFFIXES.iter().map(|s| format!("*{s}")));
    names.extend(PROTECTED_NAMES.map(String::from));
    let resolved: PathBuf = paths::resolve(root);
    let own = resolved.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    names
        .into_iter()
        .enumerate()
        .filter(|(_, n)| if n.starts_with('*') { !is_protected_name(&own) } else { fold(n) != fold(&own) })
        .map(|(i, n)| if FOLD_CASE && i >= library_names { caseless(&n) } else { n })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_walk_never_crosses_into_an_area_it_did_not_start_in() {
        let home = "/h";
        assert!(is_protected_from_walk("/h/Library", "/h", home));
        assert!(is_protected_from_walk("/h/Library/Containers/app", "/h/Library/Logs", home));
        assert!(!is_protected_from_walk("/h/Library/Logs/x", "/h/Library/Logs", home));
        assert!(is_protected_from_walk("/p/Old.photoslibrary", "/p", home));
        assert!(!is_protected_root("/h/Library/Logs", "/h/proj", home));
        assert!(is_protected_root("/h/Library/Mail", "/h/proj", home));
        assert!(reaches_protected_app_data("/h", home) && reaches_protected_app_data("/h/Library", home));
        assert!(!reaches_protected_app_data("/h/proj", home) && !reaches_protected_app_data("/h", ""));
        assert!(protected_dir_excludes("/h", home).contains(&"Library".to_string()));
    }
}
