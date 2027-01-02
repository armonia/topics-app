//! Node's POSIX `path` functions on strings (`resolve`, `join`, `relative`,
//! `dirname`, `basename`), so the guards ported from the server compare paths
//! exactly as they do there, trailing slashes and `..` included.
//!
//! On Windows a path is spelled `C:/a/b` here: both separators are read, the
//! drive stays in front, and the file system compares names without case. Read
//! as POSIX, `C:\a\b` was one single name and nothing was inside anything.

use std::borrow::Cow;

/// `p` with the one separator this module splits on.
fn slashed(p: &str) -> Cow<'_, str> {
    if cfg!(windows) && p.contains('\\') {
        return Cow::Owned(p.replace('\\', "/"));
    }
    Cow::Borrowed(p)
}

/// `C:` on Windows.
fn is_drive(seg: &str) -> bool {
    cfg!(windows) && seg.len() == 2 && seg.ends_with(':') && seg.starts_with(|c: char| c.is_ascii_alphabetic())
}

fn same_name(a: &str, b: &str) -> bool {
    a == b || (cfg!(windows) && a.to_lowercase() == b.to_lowercase())
}

/// Folds `.` and `..` of a path that is already absolute.
fn normalize_abs(p: &str) -> String {
    let p = slashed(p);
    let mut out: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if !(out.len() == 1 && is_drive(out[0])) {
                    out.pop();
                }
            }
            s => out.push(s),
        }
    }
    match out.first() {
        Some(d) if is_drive(d) => format!("{d}/{}", out[1..].join("/")),
        _ => format!("/{}", out.join("/")),
    }
}

/// `path.resolve(base, p)`; `base` is absolute.
pub fn resolve(base: &str, p: &str) -> String {
    if is_absolute(p) {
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
    let common = fs.iter().zip(ts.iter()).take_while(|(a, b)| same_name(a, b)).count();
    let mut out: Vec<&str> = vec![".."; fs.len() - common];
    out.extend(&ts[common..]);
    out.join("/")
}

/// `path.basename`.
pub fn basename(p: &str) -> &str {
    let separator = |c: char| c == '/' || (cfg!(windows) && c == '\\');
    let trimmed = p.trim_end_matches(separator);
    if trimmed.is_empty() {
        return "";
    }
    trimmed.rsplit(separator).next().unwrap_or(trimmed)
}

/// `path.dirname` of an absolute path.
pub fn dirname(p: &str) -> String {
    let p = slashed(p);
    let trimmed = p.trim_end_matches('/');
    match trimmed.rfind('/') {
        Some(0) | None => "/".to_string(),
        Some(i) if is_drive(&trimmed[..i]) => format!("{}/", &trimmed[..i]),
        Some(i) => trimmed[..i].to_string(),
    }
}

/// True when the absolute `abs` is `dir` or under it (`insideDir`).
pub fn inside(abs: &str, dir: &str) -> bool {
    let rel = relative(dir, abs);
    rel.is_empty() || !rel.starts_with("..")
}

/// `realpathSync`, or none when the file system refuses. Windows answers with
/// `\\?\C:\...`, a spelling nothing else here uses: without the prefix, as Node.
pub fn realpath(p: &str) -> Option<String> {
    let real = std::fs::canonicalize(p).ok()?.to_string_lossy().into_owned();
    match real.strip_prefix(r"\\?\") {
        Some(plain) if !plain.starts_with("UNC") => Some(plain.to_string()),
        _ => Some(real),
    }
}

/// The path a word of a command names. Commands run in Git Bash on Windows, which
/// has a tree of its own: `/c/x` is `C:/x` and `/tmp` the user's temp folder.
/// Judged as written, neither was ever inside anything. Elsewhere a word is a path.
pub fn from_bash(word: &str) -> String {
    if cfg!(windows) {
        return from_git_bash(word, &std::env::temp_dir().to_string_lossy());
    }
    word.to_string()
}

/// `..` folds first, as bash does before it looks. What lives elsewhere under
/// `/` (the Git install, a mount) comes back as it is: a path with no drive,
/// inside no folder of ours, so whoever judges it says no.
fn from_git_bash(word: &str, temp: &str) -> String {
    if !word.starts_with('/') || word.starts_with("//") {
        return word.to_string();
    }
    let mut parts: Vec<&str> = Vec::new();
    for seg in word.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    match parts.split_first() {
        Some((d, rest)) if d.len() == 1 && d.as_bytes()[0].is_ascii_alphabetic() => format!("{}:/{}", d.to_ascii_uppercase(), rest.join("/")),
        Some((&"tmp", rest)) => format!("{}/{}", temp.replace('\\', "/").trim_end_matches('/'), rest.join("/")),
        _ => format!("/{}", parts.join("/")),
    }
}

/// `C:\x` as bash holds it, `/c/x`; anything else with its own separators.
#[cfg_attr(not(all(test, windows)), allow(dead_code))]
pub fn to_git_bash(p: &str) -> String {
    let p = p.strip_prefix(r"\\?\").unwrap_or(p).replace('\\', "/");
    match p.as_bytes() {
        [d, b':', rest @ ..] if d.is_ascii_alphabetic() && rest.first().is_none_or(|c| *c == b'/') => format!("/{}{}", (*d as char).to_ascii_lowercase(), &p[2..]),
        _ => p,
    }
}

/// Is `p` something in the user's temp folder of Windows, where `/tmp` leads?
pub fn in_windows_temp(p: &str) -> bool {
    if !cfg!(windows) {
        return false;
    }
    let temp = std::env::temp_dir().to_string_lossy().into_owned();
    // The variable can hold the short spelling (`C:\Users\PROPRI~1`).
    [Some(temp.clone()), realpath(&temp)].into_iter().flatten().any(|t| inside(p, &t) && !relative(&t, p).is_empty())
}

/// `path.isAbsolute`: from the root, on Windows also from a drive.
pub fn is_absolute(p: &str) -> bool {
    p.starts_with('/') || std::path::Path::new(p).is_absolute()
}

/// `existsSync`: symlinks followed.
pub fn exists(p: &str) -> bool {
    std::path::Path::new(p).exists()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_word_of_git_bash_is_the_folder_bash_would_open() {
        let at = |w: &str| from_git_bash(w, r"C:\Users\me\Temp\\");
        assert_eq!(at("/c/work/repo"), "C:/work/repo");
        assert_eq!(at("/C/work"), "C:/work");
        assert_eq!(at("/d"), "D:/");
        assert_eq!(at("/tmp/x/y"), "C:/Users/me/Temp/x/y");
        assert_eq!(at("/tmp/../c/./work/a/../b"), "C:/work/b");
        // Not a drive, not the temp folder: no guess.
        for w in ["/usr/bin", "/cc/x", "/tmpx/y", "/", "//server/share", "rel/c/x", "D:/x"] {
            assert_eq!(at(w), w);
        }
        assert_eq!(to_git_bash(r"C:\work\a b"), "/c/work/a b");
        assert_eq!(to_git_bash(r"\\?\D:\x"), "/d/x");
        assert_eq!(to_git_bash("/tmp/x"), "/tmp/x");
    }

    #[cfg(windows)]
    #[test]
    fn a_windows_path_keeps_its_drive_and_reads_both_separators() {
        assert_eq!(resolve_abs(r"C:\work\.\a\..\b"), "C:/work/b");
        assert_eq!(resolve_abs(r"C:\..\.."), "C:/");
        assert_eq!(resolve(r"C:\work", r"D:\x"), "D:/x");
        assert_eq!(resolve(r"C:\work", "sub/../c"), "C:/work/c");
        assert_eq!(relative(r"C:\Work", "c:/work/sub/f"), "sub/f");
        assert!(relative(r"C:\work", r"C:\workshop\f").starts_with(".."));
        assert!(relative(r"C:\work", r"D:\work\f").starts_with(".."));
        assert_eq!((basename(r"C:\work\f.txt"), dirname(r"C:\work").as_str()), ("f.txt", "C:/"));
    }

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
