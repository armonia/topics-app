//! `path` (POSIX) and the few JavaScript behaviours the guards lean on.

use std::path::PathBuf;

use regex::Regex;
use serde_json::Value;

/// `\s` of a JavaScript regex, as a class body.
pub const SPACE: &str = r"\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
/// `.` of a JavaScript regex.
pub const DOT: &str = r"[^\n\r\u{2028}\u{2029}]";

/// A pattern written by us: `%s` is the JavaScript `\s` class body, `%.` its `.`.
pub fn regex(pattern: &str) -> Regex {
    let full = pattern.replace("%s", SPACE).replace("%.", DOT);
    // The patterns are constants of this crate, exercised by every test.
    #[allow(clippy::unwrap_used)]
    Regex::new(&full).unwrap()
}

macro_rules! re {
    ($pattern:expr) => {{
        static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| $crate::guard::js::regex($pattern));
        &*RE
    }};
}
pub(crate) use re;

pub fn is_space(c: char) -> bool {
    u16::try_from(c as u32).is_ok_and(crate::shell::js_space)
}

pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `String(value)`. `None` when JavaScript would throw.
pub fn string(value: Option<&Value>) -> Option<String> {
    Some(match value {
        None | Some(Value::Null) => String::new(),
        Some(v) => element(v)?,
    })
}

fn element(value: &Value) -> Option<String> {
    Some(match value {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(items) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                out.push(if item.is_null() { String::new() } else { element(item)? });
            }
            out.join(",")
        }
        Value::Object(map) if map.contains_key("toString") || map.contains_key("valueOf") => return None,
        Value::Object(_) => "[object Object]".into(),
    })
}

/// JavaScript truthiness of a JSON value.
pub fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

fn cwd() -> String {
    std::env::current_dir().map_or_else(|_| "/".into(), |p| p.to_string_lossy().into_owned())
}

pub fn is_absolute(p: &str) -> bool {
    p.starts_with('/')
}

/// The segments of a path with `.` dropped and `..` applied.
fn segments(path: &str, absolute: bool) -> Vec<&str> {
    let mut out: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if out.last().is_some_and(|l| *l != "..") {
                    out.pop();
                } else if !absolute {
                    out.push("..");
                }
            }
            other => out.push(other),
        }
    }
    out
}

pub fn resolve(paths: &[&str]) -> String {
    let mut full = String::new();
    for p in paths.iter().rev().filter(|p| !p.is_empty()) {
        full = if full.is_empty() { (*p).to_string() } else { format!("{p}/{full}") };
        if is_absolute(p) {
            break;
        }
    }
    if !is_absolute(&full) {
        full = format!("{}/{full}", cwd());
    }
    format!("/{}", segments(&full, true).join("/"))
}

pub fn join(paths: &[&str]) -> String {
    let joined = paths.iter().filter(|p| !p.is_empty()).copied().collect::<Vec<_>>().join("/");
    if joined.is_empty() {
        return ".".into();
    }
    let absolute = is_absolute(&joined);
    let mut out = segments(&joined, absolute).join("/");
    if out.is_empty() && !absolute {
        out = ".".into();
    }
    if joined.ends_with('/') && !out.is_empty() {
        out.push('/');
    }
    if absolute {
        format!("/{out}")
    } else {
        out
    }
}

pub fn relative(from: &str, to: &str) -> String {
    let (from, to) = (resolve(&[from]), resolve(&[to]));
    let a = segments(&from, true);
    let b = segments(&to, true);
    let same = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let mut out: Vec<&str> = vec![".."; a.len() - same];
    out.extend(b.iter().skip(same));
    out.join("/")
}

pub fn basename(p: &str) -> &str {
    let trimmed = p.trim_end_matches('/');
    trimmed.rsplit('/').next().unwrap_or("")
}

pub fn dirname(p: &str) -> String {
    if p.is_empty() {
        return ".".into();
    }
    let trimmed = p.trim_end_matches('/');
    if trimmed.is_empty() {
        return "/".into();
    }
    match trimmed.rfind('/') {
        None => ".".into(),
        Some(0) => "/".into(),
        Some(1) if is_absolute(trimmed) && trimmed.starts_with("//") => "//".into(),
        Some(i) => trimmed.get(..i).unwrap_or("/").into(),
    }
}

/// `process.env.HOME ?? homedir()`.
pub fn home() -> String {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .or_else(std::env::home_dir)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// `os.tmpdir()`.
pub fn tmpdir() -> String {
    let dir = ["TMPDIR", "TMP", "TEMP"]
        .iter()
        .find_map(|name| std::env::var_os(name).filter(|v| !v.is_empty()))
        .map_or_else(|| "/tmp".to_string(), |v| v.to_string_lossy().into_owned());
    if dir.len() > 1 && dir.ends_with('/') {
        dir.get(..dir.len() - 1).unwrap_or("/tmp").to_string()
    } else {
        dir
    }
}

pub fn exists(p: &str) -> bool {
    std::fs::metadata(p).is_ok()
}

/// `realpathSync`.
pub fn realpath(p: &str) -> Option<String> {
    std::fs::canonicalize(p).ok().map(|p| p.to_string_lossy().into_owned())
}
