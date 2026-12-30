//! What is inside the live folder, and the refusal of a file tool that would
//! write there (`live-folder.ts`). Part of `live_checkout.rs`.

pub(super) fn home() -> String {
    let set = |key: &str| std::env::var_os(key).filter(|v| !v.is_empty());
    let home = set("HOME").or_else(|| if cfg!(windows) { set("USERPROFILE") } else { None });
    home.map_or_else(|| "~".into(), |h| h.to_string_lossy().into_owned())
}

/// A path as the file system knows it. On Windows Git Bash spells a drive `/c/x`
/// and its temp folder `/tmp`; what only that shell can place is `None`.
fn native(path: &str) -> Option<String> {
    let path = &*unextended(path);
    if !cfg!(windows) || !path.starts_with('/') || path.starts_with("//") {
        return Some(path.to_string());
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => drop(parts.pop()),
            part => parts.push(part),
        }
    }
    match parts.split_first() {
        Some((drive, rest)) if drive.len() == 1 && drive.as_bytes()[0].is_ascii_alphabetic() => Some(format!("{}:/{}", drive.to_ascii_uppercase(), rest.join("/"))),
        Some((&"tmp", rest)) => Some(format!("{}/{}", std::env::temp_dir().to_string_lossy().replace('\\', "/").trim_end_matches('/'), rest.join("/"))),
        _ => None,
    }
}

/// Without the extended-length prefix Windows puts on a canonical path (`\\?\C:\x`).
fn unextended(path: &str) -> std::borrow::Cow<'_, str> {
    let slashed = path.replace('\\', "/");
    match slashed.strip_prefix("//?/").filter(|_| cfg!(windows)) {
        Some(rest) => rest.strip_prefix("UNC/").map_or_else(|| rest.to_string(), |share| format!("//{share}")).into(),
        None => path.into(),
    }
}

fn has_drive(path: &str) -> bool {
    matches!(path.as_bytes(), [d, b':', ..] if d.is_ascii_alphabetic())
}

pub(super) fn is_absolute(path: &str) -> bool {
    (if has_drive(path) { &path[2..] } else { path }).starts_with(['/', '\\'])
}

/// `None` when only the shell knows where `tail` leads.
pub(super) fn join(base: &str, tail: &str) -> Option<String> {
    let tail = native(tail)?;
    Some(if is_absolute(&tail) { tail } else { format!("{}/{tail}", base.trim_end_matches(['/', '\\'])) })
}

fn split(path: &str) -> Vec<String> {
    let parts: Vec<&str> = if cfg!(windows) { path.split(['/', '\\']).collect() } else { path.split('/').collect() };
    parts.into_iter().map(str::to_string).collect()
}

/// The folder as the kernel walks it: links followed, `..` taken after them, what
/// does not exist kept as written. `None` when the links never end.
pub(super) fn resolve(path: &str) -> Option<String> {
    let full = native(path)?;
    let (drive, rest) = if has_drive(&full) {
        full.split_at(2)
    } else if cfg!(windows) && (full.starts_with(r"\\") || full.starts_with("//")) {
        // A network share keeps both its leading separators.
        ("/", &full[1..])
    } else {
        ("", full.as_str())
    };
    let mut todo: std::collections::VecDeque<String> = split(rest).into();
    let mut done: Vec<String> = Vec::new();
    let mut hops = 0;
    while let Some(part) = todo.pop_front() {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            done.pop();
            continue;
        }
        let here = format!("{drive}/{}", done.iter().chain([&part]).cloned().collect::<Vec<_>>().join("/"));
        let Ok(target) = std::fs::read_link(&here) else {
            done.push(part);
            continue;
        };
        hops += 1;
        if hops > 40 {
            return None;
        }
        let target = target.to_string_lossy().into_owned();
        let target = native(&target)?;
        if is_absolute(&target) {
            done.clear();
        }
        let rest = if has_drive(&target) { &target[2..] } else { &target };
        for part in split(rest).into_iter().rev() {
            todo.push_front(part);
        }
    }
    Some(format!("{drive}/{}", done.join("/")))
}

/// The identity of what `path` leads to; `None` when it is missing.
#[cfg(unix)]
fn identity(path: &str) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(path).ok().map(|m| (m.dev(), m.ino()))
}

/// Windows gives no stable inode here: its canonical spelling, case folded.
#[cfg(not(unix))]
fn identity(path: &str) -> Option<String> {
    std::fs::canonicalize(path).ok().map(|p| p.to_string_lossy().to_lowercase())
}

fn parent(path: &str) -> String {
    match path.rfind('/') {
        Some(0) => "/".into(),
        Some(at) => path[..at].to_string(),
        None => path.to_string(),
    }
}

/// A `.git` FILE that points into `worktrees/`: a checkout with a HEAD and an index of its own.
fn is_linked(dir: &str) -> bool {
    let Ok(text) = std::fs::read_to_string(format!("{}/.git", dir.trim_end_matches('/'))) else { return false };
    let Some(target) = text.strip_prefix("gitdir:") else { return false };
    let target = target.trim_end();
    let parts: Vec<&str> = target.trim_end_matches(['/', '\\']).split(['/', '\\']).collect();
    !target.contains(['\n', '\r']) && parts.len() > 2 && parts[parts.len() - 2] == "worktrees"
}

/// True when the folder `root` can be told apart from the others.
pub(super) fn known(root: &str) -> bool {
    resolve(root).and_then(|r| identity(&r)).is_some()
}

pub(super) fn unknown_root(root: &str) -> String {
    format!("Refused: the live checkout {root} cannot be identified on this machine, so nothing can be told apart from it. Report it instead of retrying.")
}

/// True when `path` is in the folder `root`, linked worktrees excepted. In doubt, true.
pub fn inside(path: &str, root: &str) -> bool {
    let Some(wanted) = resolve(root).and_then(|r| identity(&r)) else { return true };
    let Some(mut at) = resolve(path) else { return true };
    loop {
        // By identity: case and any other spelling the file system accepts are the same folder.
        if identity(&at).as_ref() == Some(&wanted) {
            return true;
        }
        if is_linked(&at) {
            return false;
        }
        let up = parent(&at);
        if up == at || (at.len() == 2 && has_drive(&at)) {
            return false;
        }
        at = up;
    }
}

/// The nearest folder at or above `dir` holding a `.git`.
pub(super) fn top_of(dir: &str) -> Option<String> {
    let mut at = resolve(dir)?;
    loop {
        if identity(&format!("{}/.git", at.trim_end_matches('/'))).is_some() {
            return Some(at);
        }
        let up = parent(&at);
        if up == at {
            return None;
        }
        at = up;
    }
}

/// `evaluateFileWrite`: why a file tool must not write `path`.
pub fn file_write(path: Option<&str>, cwd: &str, live_root: &str) -> Option<String> {
    if live_root.is_empty() {
        return None;
    }
    if !known(live_root) {
        return Some(unknown_root(live_root));
    }
    let tail = "Work in your own worktree (the working directory you were started in).";
    let Some(path) = path.filter(|p| !p.is_empty()) else { return Some(format!("Refused: no path to check against the live checkout. {tail}")) };
    let expanded = match path.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with(['/', '\\']) => format!("{}{rest}", home()),
        _ => path.to_string(),
    };
    let refused = join(cwd, &expanded).is_none_or(|p| inside(&p, live_root));
    refused.then(|| format!("Refused: {path} is inside the live checkout the Topics server runs from. {tail}"))
}
