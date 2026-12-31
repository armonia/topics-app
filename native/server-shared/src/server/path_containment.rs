//! `scripts/lib/bundle/path-containment.ts`: is a path inside a directory, by the rules
//! of a platform. The caller passes REAL paths: `..` is normalised, a symlink
//! is not.
//!
//! `topics_server_files::paths` answers for the platform it runs on only, so
//! the two `node:path` rules are written here: the answer for Windows is
//! testable anywhere, as in Bun.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Posix,
    Win32,
}

impl Platform {
    /// `process.platform`.
    pub fn current() -> Self {
        if cfg!(windows) { Platform::Win32 } else { Platform::Posix }
    }
}

fn cwd() -> String {
    std::env::current_dir().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default()
}

/// Segments with `.` and `..` applied; `..` above a relative start is kept.
fn normalize<'a>(parts: impl Iterator<Item = &'a str>, above_root: bool) -> Vec<&'a str> {
    let mut out: Vec<&str> = Vec::new();
    for part in parts {
        match part {
            "" | "." => {}
            ".." => match out.last() {
                Some(&last) if last != ".." => {
                    out.pop();
                }
                _ if above_root => out.push(".."),
                _ => {}
            },
            other => out.push(other),
        }
    }
    out
}

fn posix_resolve(path: &str, cwd: &str) -> String {
    let full = if path.starts_with('/') {
        path.to_string()
    } else {
        // On a Windows host Node turns the working folder into a posix one.
        let cwd = if cfg!(windows) { cwd.replace('\\', "/") } else { cwd.to_string() };
        let cwd = cwd.find('/').map_or("", |at| &cwd[at..]);
        format!("{cwd}/{path}")
    };
    let absolute = full.starts_with('/');
    let joined = normalize(full.split('/'), !absolute).join("/");
    match (absolute, joined.is_empty()) {
        (true, _) => format!("/{joined}"),
        (false, true) => ".".into(),
        (false, false) => joined,
    }
}

fn is_sep(c: char) -> bool {
    c == '/' || c == '\\'
}

/// `(device, is absolute, the rest)` of a Windows path.
fn win_split(path: &str) -> (String, bool, &str) {
    let bytes = path.as_bytes();
    let sep = |i: usize| bytes.get(i).is_some_and(|b| *b == b'/' || *b == b'\\');
    if sep(0) {
        if !sep(1) {
            return (String::new(), true, &path[1..]);
        }
        // `\\server\share`
        let after = &path[2..];
        if let Some(end) = after.find(is_sep).filter(|end| *end > 0) {
            let (server, rest) = after.split_at(end);
            let rest = rest.trim_start_matches(is_sep);
            if !rest.is_empty() {
                let end = rest.find(is_sep).unwrap_or(rest.len());
                let (share, tail) = rest.split_at(end);
                return (format!("\\\\{server}\\{share}"), true, tail);
            }
        }
        return (String::new(), true, &path[1..]);
    }
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let absolute = sep(2);
        return (path[..2].to_string(), absolute, &path[if absolute { 3 } else { 2 }..]);
    }
    (String::new(), false, path)
}

fn win_resolve(path: &str, cwd: &str) -> String {
    let (mut device, mut absolute, mut tail) = (String::new(), false, String::new());
    // The path, then the working folder; Node's per-drive folders are not a thing off Windows.
    for (i, candidate) in [path, cwd].into_iter().enumerate() {
        let candidate = if i == 1 {
            if absolute && !device.is_empty() {
                break;
            }
            let (own, _, _) = win_split(candidate);
            let elsewhere = !device.is_empty() && !own.eq_ignore_ascii_case(&device) && candidate.chars().nth(2) == Some('\\');
            if elsewhere { format!("{device}\\") } else { candidate.to_string() }
        } else {
            candidate.to_string()
        };
        if candidate.is_empty() {
            continue;
        }
        let (found, rooted, rest) = win_split(&candidate);
        if !found.is_empty() {
            if device.is_empty() {
                device = found;
            } else if found.to_lowercase() != device.to_lowercase() {
                continue;
            }
        }
        if !absolute {
            tail = format!("{rest}\\{tail}");
            absolute = rooted;
        }
        if absolute && !device.is_empty() {
            break;
        }
    }
    let joined = normalize(tail.split(is_sep), !absolute).join("\\");
    let out = if absolute { format!("{device}\\{joined}") } else { format!("{device}{joined}") };
    if out.is_empty() { ".".into() } else { out }
}

/// `relative(root, child)` of two resolved paths neither climbs nor changes
/// volume: the segments of `root` open `child`. Bun folds the case of ASCII
/// letters only on Windows.
fn is_below(root: &str, child: &str, platform: Platform) -> bool {
    let (sep, any_case) = match platform {
        Platform::Posix => ('/', false),
        Platform::Win32 => ('\\', true),
    };
    let mut parts = child.split(sep).filter(|p| !p.is_empty());
    let opened = root
        .split(sep)
        .filter(|p| !p.is_empty())
        .all(|want| parts.next().is_some_and(|got| got == want || (any_case && got.eq_ignore_ascii_case(want))));
    // What is left is the relative path. On Windows one that reads absolute is
    // refused: a drive with something after it (`D:\a` from `D:\` for
    // `D:\D:\a`), while a bare `D:` passes. Bun's quirk, kept.
    let first = parts.next().unwrap_or("").as_bytes();
    let drive = first.len() == 2 && first[0].is_ascii_alphabetic() && first[1] == b':';
    opened && !(any_case && drive && parts.next().is_some())
}

/// `isInsideDir`: `candidate` is `dir` or below it.
pub fn is_inside_dir(candidate: &str, dir: &str, platform: Platform) -> bool {
    let cwd = cwd();
    let resolve: fn(&str, &str) -> String = match platform {
        Platform::Posix => posix_resolve,
        Platform::Win32 => win_resolve,
    };
    is_below(&resolve(dir, &cwd), &resolve(candidate, &cwd), platform)
}

/// `anyInsideDir`.
pub fn any_inside_dir<S: AsRef<str>>(paths: &[S], dir: &str, platform: Platform) -> bool {
    paths.iter().any(|p| !p.as_ref().is_empty() && is_inside_dir(p.as_ref(), dir, platform))
}

