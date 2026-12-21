//! Node's POSIX `path` functions on strings (`resolve`, `join`, `relative`,
//! `dirname`, `basename`), so the guards ported from the server compare paths
//! exactly as they do there, trailing slashes and `..` included.

/// Folds `.` and `..` of a path that is already absolute.
fn normalize_abs(p: &str) -> String {
    let mut out: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                out.pop();
            }
            s => out.push(s),
        }
    }
    format!("/{}", out.join("/"))
}

/// `path.resolve(base, p)`; `base` is absolute.
pub fn resolve(base: &str, p: &str) -> String {
    if p.starts_with('/') {
        normalize_abs(p)
    } else {
        normalize_abs(&format!("{base}/{p}"))
    }
}

/// `path.resolve(p)` for an absolute `p`.
pub fn resolve_abs(p: &str) -> String {
    normalize_abs(p)
}

/// `path.join` of an absolute head and more segments.
pub fn join(head: &str, tail: &[&str]) -> String {
    let mut s = head.to_string();
    for t in tail {
        s.push('/');
        s.push_str(t);
    }
    normalize_abs(&s)
}

/// `path.relative(from, to)` between absolute paths.
pub fn relative(from: &str, to: &str) -> String {
    let f = normalize_abs(from);
    let t = normalize_abs(to);
    let fs: Vec<&str> = f.split('/').filter(|s| !s.is_empty()).collect();
    let ts: Vec<&str> = t.split('/').filter(|s| !s.is_empty()).collect();
    let common = fs.iter().zip(ts.iter()).take_while(|(a, b)| a == b).count();
    let mut out: Vec<&str> = vec![".."; fs.len() - common];
    out.extend(&ts[common..]);
    out.join("/")
}

/// `path.basename`.
pub fn basename(p: &str) -> &str {
    let trimmed = p.trim_end_matches('/');
    if trimmed.is_empty() {
        return "";
    }
    trimmed.rsplit('/').next().unwrap_or(trimmed)
}

/// `path.dirname` of an absolute path.
pub fn dirname(p: &str) -> String {
    let trimmed = p.trim_end_matches('/');
    match trimmed.rfind('/') {
        Some(0) | None => "/".to_string(),
        Some(i) => trimmed[..i].to_string(),
    }
}

/// True when the absolute `abs` is `dir` or under it (`insideDir`).
pub fn inside(abs: &str, dir: &str) -> bool {
    let rel = relative(dir, abs);
    rel.is_empty() || !rel.starts_with("..")
}

/// `realpathSync`, or none when the file system refuses.
pub fn realpath(p: &str) -> Option<String> {
    std::fs::canonicalize(p).ok().map(|r| r.to_string_lossy().into_owned())
}

/// `existsSync`: symlinks followed.
pub fn exists(p: &str) -> bool {
    std::path::Path::new(p).exists()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_node() {
        assert_eq!(resolve("/a/b", "../c/./d/"), "/a/c/d");
        assert_eq!(resolve("/a", "/x/../y"), "/y");
        assert_eq!(relative("/a/b", "/a/b"), "");
        assert_eq!(relative("/a/b", "/a/c/d"), "../c/d");
        assert_eq!(basename("/a/b/"), "b");
        assert_eq!(basename("rm"), "rm");
        assert_eq!(dirname("/a"), "/");
        assert_eq!(dirname("/a/b"), "/a");
        assert_eq!(join("/a", &["b", "c"]), "/a/b/c");
        assert!(inside("/a/b", "/a"));
        assert!(!inside("/ab", "/a"));
    }
}
