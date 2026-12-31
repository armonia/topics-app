//! The boundary: which paths a request may name. Mirrors `scripts/lib/bundle/path-containment.ts`,
//! `real-path.ts`, `topics-secret-path.ts` and `protected-app-data.ts`.

use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

/// `path.resolve`: absolute and normalized by its text alone, symlinks untouched.
pub fn resolve(path: impl AsRef<Path>) -> PathBuf {
    let path = path.as_ref();
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_default().join(path)
    };
    let mut out = PathBuf::new();
    for component in absolute.components() {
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

/// `path.join(a, b)`: an absolute `b` is appended, not taken as a new root.
pub fn join(base: &Path, tail: &str) -> PathBuf {
    let tail = tail.trim_start_matches(std::path::is_separator);
    if tail.is_empty() { resolve(base) } else { resolve(base.join(tail)) }
}

pub fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// `encodeURIComponent`, stricter on punctuation: the decoded value is the same.
pub fn encode_uri_component(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.~".contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// `realpathSync`, without the `\\?\` that Windows puts in front.
pub fn real(path: &Path) -> std::io::Result<PathBuf> {
    let found = std::fs::canonicalize(path)?;
    if cfg!(windows) {
        let shown = text(&found);
        if let Some(rest) = shown.strip_prefix(r"\\?\UNC\") {
            return Ok(PathBuf::from(format!(r"\\{rest}")));
        }
        if let Some(rest) = shown.strip_prefix(r"\\?\") {
            return Ok(PathBuf::from(rest));
        }
    }
    Ok(found)
}

pub fn real_or_same(path: &Path) -> PathBuf {
    real(path).unwrap_or_else(|_| resolve(path))
}

fn same_part(a: Component, b: Component) -> bool {
    if cfg!(windows) {
        a.as_os_str().to_string_lossy().to_lowercase() == b.as_os_str().to_string_lossy().to_lowercase()
    } else {
        a == b
    }
}

/// The part of `path` below `dir` ("" for `dir` itself), or `None` when it is outside.
pub fn below(path: &Path, dir: &Path) -> Option<PathBuf> {
    let (path, dir) = (resolve(path), resolve(dir));
    let mut parts = path.components();
    for expected in dir.components() {
        if !same_part(parts.next()?, expected) {
            return None;
        }
    }
    Some(parts.as_path().to_path_buf())
}

/// Component by component, so a sibling that shares the prefix is not inside.
pub fn is_inside(candidate: &Path, dir: &Path) -> bool {
    below(candidate, dir).is_some()
}

/// What Topics and the agents sign in with, wherever a copy of it stands. The files a
/// project keeps for itself (its `.env`, a certificate) are the person's to edit.
const CREDENTIAL_FILES: [&str; 11] = [
    "daemon-state.json", ".topics-server-env", "session-signing.key", "topics-hook-token", "hook-token", ".credentials.json",
    ".git-credentials", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
];
const CREDENTIAL_FOLDERS: [&str; 2] = [".topics-secrets", "session-tokens"];

/// A path no route of the files opens. Compared without case: the disk of a Mac has none.
pub fn is_secret(path: &str) -> bool {
    let named = |part: &str, names: &[&str]| names.iter().any(|name| part.eq_ignore_ascii_case(name));
    path.split(['\\', '/']).any(|part| named(part, &CREDENTIAL_FOLDERS) || named(part, &CREDENTIAL_FILES))
}

/// A folder that holds keys and is no project, whatever chat was opened on it: the one
/// of Topics and the one of Claude, or anything above them. What lives inside is known
/// when it is recorded on its own.
pub fn is_above_keys(real: &Path, home: &Path, topics_home: &Path) -> bool {
    [topics_home.to_path_buf(), home.join(".claude")].iter().any(|keys| is_inside(&real_or_same(keys), real))
}

/// The real path of an entry that may not exist yet. A dangling symlink is an
/// existing entry: falling back to its parent would let a write follow it out.
pub fn real_for_new_entry(input: &Path) -> Option<PathBuf> {
    let mut ancestor = resolve(input);
    let mut missing = Vec::new();
    loop {
        match real(&ancestor) {
            Ok(mut found) => {
                found.extend(missing.iter().rev());
                return Some(found);
            }
            Err(error) if error.kind() == ErrorKind::NotFound => match std::fs::symlink_metadata(&ancestor) {
                Ok(_) => return None,
                Err(stat) if stat.kind() == ErrorKind::NotFound => {
                    missing.push(ancestor.file_name()?.to_os_string());
                    if !ancestor.pop() {
                        return None;
                    }
                }
                Err(_) => return None,
            },
            Err(_) => return None,
        }
    }
}

pub const PROTECTED_LIBRARY_DIRS: [&str; 6] = ["Containers", "Group Containers", "Mail", "Messages", "Safari", "Calendars"];
const MEDIA_LIBRARY_SUFFIXES: [&str; 6] = [".photoslibrary", ".photolibrary", ".migratedphotolibrary", ".aplibrary", ".musiclibrary", ".tvlibrary"];
const MEDIA_LIBRARY_NAMES: [&str; 1] = ["Photo Booth Library"];
const FOLD_CASE: bool = cfg!(any(windows, target_os = "macos"));

fn fold(name: &str) -> String {
    if FOLD_CASE { name.to_uppercase().to_lowercase() } else { name.to_owned() }
}

fn is_media_library(name: &str) -> bool {
    let name = fold(name);
    MEDIA_LIBRARY_SUFFIXES.iter().any(|suffix| name.ends_with(suffix)) || MEDIA_LIBRARY_NAMES.iter().any(|known| fold(known) == name)
}

/// `isInProtectedArea`: inside another app's folder or a media library.
pub fn is_in_protected_area(path: &Path, home: &Path) -> bool {
    let folded = |p: &Path| PathBuf::from(fold(&text(p)));
    let path = folded(&resolve(path));
    let private = |dir: &&str| is_inside(&path, &folded(&home.join("Library").join(dir)));
    (!home.as_os_str().is_empty() && PROTECTED_LIBRARY_DIRS.iter().any(private))
        || path.components().any(|part| is_media_library(&part.as_os_str().to_string_lossy()))
}

/// `--exclude-dir` names that keep a `grep -r` out of other apps' data.
pub fn protected_dir_excludes(root: &Path, home: &Path) -> Vec<String> {
    let folded = |p: &Path| PathBuf::from(fold(&text(p)));
    let mut names: Vec<String> = Vec::new();
    if !home.as_os_str().is_empty() {
        let library = folded(&home.join("Library"));
        let root = folded(root);
        if root == library {
            names.extend(PROTECTED_LIBRARY_DIRS.map(String::from));
        } else if is_inside(&library, &root) {
            names.push("Library".into());
        }
    }
    let library_names = names.len();
    names.extend(MEDIA_LIBRARY_SUFFIXES.iter().map(|s| format!("*{s}")));
    names.extend(MEDIA_LIBRARY_NAMES.map(String::from));
    let own = root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    names
        .into_iter()
        .enumerate()
        .filter(|(_, n)| if n.starts_with('*') { !is_media_library(&own) } else { fold(n) != fold(&own) })
        .map(|(i, n)| if FOLD_CASE && i >= library_names { caseless(&n) } else { n })
        .collect()
}

fn caseless(pattern: &str) -> String {
    pattern
        .chars()
        .map(|c| if c.is_ascii_alphabetic() { format!("[{}{}]", c.to_ascii_lowercase(), c.to_ascii_uppercase()) } else { c.to_string() })
        .collect()
}
