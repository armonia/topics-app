//! The protected places and how a path leads to them: the disk half of the shell guard
//! (`folder_guard.rs`), port of the first part of `server/lib/shell-guard.ts`.

use crate::folder_lexer::expand_tilde;
use std::path::Path;
use unicode_normalization::UnicodeNormalization;

pub(crate) const SECRET_FOLDER: &str = ".topics-secrets";
/// Inside the Topics home. A trailing `*` is a name prefix.
pub(crate) const TOPICS_ITEMS: &[&str] = &["secrets", "secrets-backup-*", "session-signing.key", "session-tokens", "daemon-state.json", "license-token", "protected-paths.json", "command-guard-off"];
/// The person's switch: while it is there command lines are not judged. Only the server writes it.
pub(crate) const SWITCH_FILE: &str = "command-guard-off";
/// Inside the user's home.
pub(crate) const HOME_ITEMS: &[&str] = &[".ssh", ".claude/.credentials.json", ".codex/auth.json", ".topics-server-env"];
pub(crate) const FOLD_CASE: bool = cfg!(target_os = "macos") || cfg!(target_os = "windows");
pub(crate) const WINDOWS: bool = cfg!(windows);

/// A name as the file system compares it.
pub(crate) fn fold(s: &str) -> String {
    if FOLD_CASE {
        s.nfkc().collect::<String>().to_uppercase().to_lowercase()
    } else {
        s.to_string()
    }
}

pub(crate) fn is_sep(c: char) -> bool {
    c == '/' || (WINDOWS && c == '\\')
}

pub(crate) fn parts(p: &str) -> Vec<&str> {
    p.split(is_sep).filter(|s| !s.is_empty()).collect()
}

pub(crate) fn user_home() -> String {
    crate::platform::home_var().map(|h| h.to_string_lossy().into_owned()).filter(|h| !h.is_empty()).unwrap_or_else(|| crate::auth::home().to_string_lossy().into_owned())
}

pub(crate) fn topics_home(home: &str) -> String {
    std::env::var("TOPICS_HOME").ok().filter(|v| !v.is_empty()).unwrap_or_else(|| join(home, ".topics"))
}

/// The length of the root `p` starts with: `/`, `C:\`, `C:`, or none.
pub(crate) fn root_len(p: &str) -> usize {
    let b = p.as_bytes();
    if WINDOWS && b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        return if b.get(2).is_some_and(|c| is_sep(*c as char)) { 3 } else { 2 };
    }
    usize::from(p.chars().next().is_some_and(is_sep))
}

pub(crate) fn is_absolute(p: &str) -> bool {
    let n = root_len(p);
    n > 0 && p[..n].ends_with(is_sep)
}

pub(crate) fn join(dir: &str, name: &str) -> String {
    if dir.ends_with(is_sep) {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

/// Lexical `path.resolve` of an absolute path, with `/` separators.
pub(crate) fn normalize(p: &str) -> String {
    let n = root_len(p);
    let mut out: Vec<&str> = Vec::new();
    for part in parts(&p[n..]) {
        match part {
            "." => {}
            ".." => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    let root: String = if n == 0 { "/".into() } else { p[..n].chars().map(|c| if is_sep(c) { '/' } else { c }).collect() };
    format!("{root}{}", out.join("/"))
}

pub(crate) fn parent_of(p: &str) -> String {
    let n = root_len(p);
    match p.rfind(is_sep) {
        Some(i) if i >= n => p[..i].to_string(),
        _ => p[..n].to_string(),
    }
}

pub struct Item {
    pub(crate) base: String,
    pub(crate) rel: Vec<String>,
}

/// The protected places of this user. `<topics home>/protected-paths.json` adds to the list: an array of paths, `~/` for the home.
pub fn protected_items() -> Vec<Item> {
    let home = user_home();
    let mut homes = vec![join(&home, ".topics")];
    let own = topics_home(&home);
    if !homes.contains(&own) {
        homes.push(own);
    }
    let mut items: Vec<Item> = HOME_ITEMS.iter().map(|i| Item { base: home.clone(), rel: i.split('/').map(str::to_string).collect() }).collect();
    for base in &homes {
        for name in std::iter::once(&SECRET_FOLDER).chain(TOPICS_ITEMS) {
            items.push(Item { base: base.clone(), rel: vec![name.to_string()] });
        }
        // No file, or not an array of texts: no additions.
        let Ok(raw) = std::fs::read_to_string(join(base, "protected-paths.json")) else { continue };
        let Ok(serde_json::Value::Array(extra)) = serde_json::from_str(&raw) else { continue };
        for p in extra.iter().filter_map(|v| v.as_str()).map(str::trim).filter(|p| !p.is_empty()) {
            let p = expand_tilde(p, &home);
            let abs = normalize(&if is_absolute(&p) { p } else { join(&home, &p) });
            let base = parent_of(&abs);
            let name = abs[base.len()..].trim_start_matches(is_sep).to_string();
            items.push(Item { base, rel: vec![name] });
        }
    }
    items
}

pub(crate) fn same_name(name: &str, rule: &str) -> bool {
    match rule.strip_suffix('*') {
        Some(prefix) => fold(name).starts_with(&fold(prefix)),
        None => fold(name) == fold(rule),
    }
}

/// Of `.ssh`, what is public or plain configuration.
pub(crate) fn ssh_public(rest: &[&str]) -> bool {
    matches!(rest, [one] if *one == "known_hosts" || *one == "config" || one.ends_with(".pub"))
}

/// Is `abs`, as written, a protected item or inside one?
pub fn is_protected_path(abs: &str, items: &[Item]) -> bool {
    let own = parts(abs);
    if own.iter().any(|p| fold(p) == SECRET_FOLDER) {
        return true;
    }
    items.iter().any(|item| {
        let b = parts(&item.base);
        if own.len() < b.len() + item.rel.len() {
            return false;
        }
        if !b.iter().zip(&own).all(|(p, o)| fold(o) == fold(p)) {
            return false;
        }
        if !item.rel.iter().zip(&own[b.len()..]).all(|(r, o)| same_name(o, r)) {
            return false;
        }
        !(item.rel[0] == ".ssh" && ssh_public(&own[b.len() + 1..]))
    })
}

pub(crate) fn exists(path: &str) -> bool {
    match std::fs::symlink_metadata(path) {
        Ok(_) => true,
        Err(e) => !matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory),
    }
}

/// `abs` with links and `..` followed as the kernel does, and whether it goes through something protected that exists.
pub(crate) fn walk(abs: &str, items: &[Item]) -> (String, bool) {
    // A network share is not this disk, and asking it can take twenty seconds.
    let b = abs.as_bytes();
    if WINDOWS && b.len() > 2 && is_sep(b[0] as char) && is_sep(b[1] as char) && !matches!(b[2], b'?' | b'.') {
        return (abs.to_string(), false);
    }
    let n = root_len(abs);
    let mut cur = if n == 0 { "/".to_string() } else { abs[..n].to_string() };
    let mut rest: std::collections::VecDeque<String> = parts(&abs[n..]).into_iter().map(str::to_string).collect();
    let mut hops = 0;
    while let Some(part) = rest.pop_front() {
        if part == "." {
            continue;
        }
        if part == ".." {
            cur = parent_of(&cur);
            continue;
        }
        let next = join(&cur, &part);
        let public_key_file = rest.len() == 1 && fold(&part) == ".ssh" && ssh_public(&[rest[0].as_str()]);
        // The switch counts before it exists: creating it is what an agent must not do.
        if !public_key_file && is_protected_path(&next, items) && (exists(&next) || next.ends_with(SWITCH_FILE)) {
            return (next, true);
        }
        match std::fs::symlink_metadata(&next) {
            Err(_) => return (normalize(&rest.iter().fold(next, |p, s| join(&p, s))), false),
            Ok(m) if !m.file_type().is_symlink() => {
                cur = next;
                continue;
            }
            Ok(_) => {}
        }
        hops += 1;
        if hops > 32 {
            break;
        }
        let Ok(target) = std::fs::read_link(&next) else { break };
        let target = target.to_string_lossy().into_owned();
        let target = target.strip_prefix(r"\\?\").or_else(|| target.strip_prefix(r"\??\")).unwrap_or(&target);
        let start = if is_absolute(target) { root_len(target) } else { 0 };
        if start > 0 {
            cur = target[..start].to_string();
        }
        for (i, seg) in parts(&target[start..]).into_iter().enumerate() {
            rest.insert(i, seg.to_string());
        }
    }
    (cur, false)
}

/// Does this path lead into something protected?
pub fn reaches_protected(path: &Path, items: &[Item]) -> bool {
    let p = path.to_string_lossy();
    if is_absolute(&p) {
        walk(&p, items).1
    } else {
        let cwd = std::env::current_dir().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default();
        walk(&join(&cwd, &p), items).1
    }
}

pub(crate) fn list(dir: &str) -> Vec<String> {
    let Ok(read) = std::fs::read_dir(dir) else { return Vec::new() };
    read.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect()
}

/// The protected items that exist below `dir`, each as its path from there.
pub fn protected_below(dir: &str, items: &[Item]) -> Vec<Vec<String>> {
    let real_path = walk(dir, items).0;
    let real = parts(&real_path);
    let mut out = Vec::new();
    for item in items {
        let base = item.rel.iter().fold(item.base.clone(), |p, s| join(&p, s));
        let last = item.rel.last().map(String::as_str).unwrap_or("");
        let full = if last.ends_with('*') {
            let parent = parent_of(&base);
            list(&parent).iter().filter(|n| same_name(n, last)).map(|n| join(&parent, n)).collect()
        } else {
            vec![base]
        };
        for path in full {
            if !exists(&path) {
                continue;
            }
            let parent = walk(&parent_of(&path), items).0;
            let mut own = parts(&parent);
            own.extend(parts(&path).last().copied());
            if own.len() > real.len() && real.iter().zip(&own).all(|(p, o)| fold(o) == fold(p)) {
                out.push(own[real.len()..].iter().map(|s| s.to_string()).collect());
            }
        }
    }
    out
}

