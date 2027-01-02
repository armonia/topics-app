//! The extra removal allowances of the rm guard (`rm-guard-allow.ts`): build
//! folders inside a worktree, the folders the person listed as erasable, a
//! remote `ssh host rm` under one of them; and the FLOOR, the text guard the
//! parser replaced and that still stands under it.

use crate::guards::Scope;
use crate::js_path::{from_bash, in_windows_temp, inside, relative, resolve, resolve_abs};
use crate::js_text::{is_js_space, words};
use regex::Regex;
use std::sync::OnceLock;

pub const REASON_ROOT: &str = "rm sulla radice o sulla home";
pub const REASON_FORCED: &str = "rm ricorsivo o forzato";

/// Folders a build or install brings back, so removing one inside a worktree loses nothing.
const BUILD_OUTPUT_DIRS: &[&str] = &["node_modules", ".next", "dist", "target", "test-results", "playwright-report"];

/// `buildOutputInWorktree`: a regenerable folder inside a copy (at least `<copy>/<dir>`) under the worktree root.
pub fn build_output_in_worktree(abs: &str, root: Option<&str>) -> bool {
    let Some(root) = root.filter(|r| r.starts_with('/')) else { return false };
    let rel = relative(&resolve_abs(root), abs);
    if rel.is_empty() || rel.starts_with("..") {
        return false;
    }
    let parts: Vec<&str> = rel.split('/').collect();
    parts.len() >= 2 && BUILD_OUTPUT_DIRS.contains(parts.last().unwrap())
}

/// `underErasableFolder`: strictly under one of the listed folders, never the folder itself, never `/`.
pub fn under_erasable_folder(abs: &str, folders: &[String]) -> bool {
    folders.iter().filter(|f| f.starts_with('/')).map(|f| resolve_abs(f)).any(|folder| {
        let rel = relative(&folder, abs);
        folder != "/" && !rel.is_empty() && !rel.starts_with("..")
    })
}

/// What the remote shell reads as syntax or expands.
fn remote_syntax(s: &str) -> bool {
    s.chars().any(|c| is_js_space(c) || c.is_control() || ";<>|&`$\"'\\*?[]{}()!#~".contains(c))
}

/// `proveSshRm`: `ssh [flags] host rm [-rRfvd] /abs/path...`, every path strictly under a listed folder.
pub fn prove_ssh_rm(values: &[String], scope: Option<&Scope>) -> bool {
    let flag = |v: &str| v.len() > 1 && v.starts_with('-') && v[1..].chars().all(|c| "46AaCqTtvx".contains(c));
    let mut i = 0;
    while i < values.len() && flag(&values[i]) {
        i += 1;
    }
    let Some(host) = values.get(i) else { return false };
    i += 1;
    if host.is_empty() || host.starts_with('-') || remote_syntax(host) || values.get(i).map(String::as_str) != Some("rm") {
        return false;
    }
    i += 1;
    let folders: &[String] = scope.map_or(&[], |s| s.deletable);
    let mut over = false;
    let mut targets = 0;
    for v in &values[i..] {
        if !over && v == "--" {
            over = true;
            continue;
        }
        if !over && v.starts_with('-') {
            if !(v.len() > 1 && v[1..].chars().all(|c| "rRfvd".contains(c))) {
                return false;
            }
            continue;
        }
        if !v.starts_with('/') || v.split('/').any(|s| s == "..") || remote_syntax(v) {
            return false;
        }
        if !under_erasable_folder(&resolve_abs(v), folders) {
            return false;
        }
        targets += 1;
    }
    targets > 0
}

/// The place of the host in `ssh [options] host command…`, behind options that start
/// nothing here and send the connection nowhere else.
pub fn ssh_host_at(values: &[String]) -> Option<usize> {
    const QUIET: [&str; 6] = ["BatchMode=", "ConnectTimeout=", "StrictHostKeyChecking=", "ServerAliveInterval=", "ServerAliveCountMax=", "LogLevel="];
    let flag = |v: &str| v.len() > 1 && v.starts_with('-') && v[1..].chars().all(|c| "46AaCqTtvx".contains(c));
    let mut at = 0;
    loop {
        let value = values.get(at + 1).map_or("", String::as_str);
        at += match values.get(at)?.as_str() {
            "-p" if !value.is_empty() && value.chars().all(|c| c.is_ascii_digit()) => 2,
            "-i" if value.starts_with('/') => 2,
            "-o" if value == "ControlPath=none" || (QUIET.iter().any(|q| value.starts_with(q)) && !remote_syntax(value)) => 2,
            v if flag(v) => 1,
            _ => return Some(at),
        };
    }
}

/// What `ssh [options] host command…` runs on the other machine, when the line
/// shows a person where and what: one host, and the command on the line itself.
/// Any other form is `None`.
pub fn plain_ssh(values: &[String]) -> Option<String> {
    let at = ssh_host_at(values)?;
    let host = values.get(at)?;
    let words = &values[at + 1..];
    // ssh reads options after the host too, and a `~` is a home nobody here knows.
    if host.is_empty() || host.starts_with('-') || remote_syntax(host) || words.first()?.starts_with('-') || words.iter().any(|w| w.contains('~')) {
        return None;
    }
    Some(words.join(" ")).filter(|source| !source.trim().is_empty())
}

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| crate::js_text::regex(pattern))
}

/// `hasForcedFlag`: a recursive or forced rm in any spelling GNU rm accepts.
fn has_forced_flag(args: &[&str]) -> bool {
    static LONG: OnceLock<Regex> = OnceLock::new();
    for raw in args {
        let a = raw.replace(['"', '\''], "");
        if a == "--" {
            return false;
        }
        let b = a.as_bytes();
        if b.first() == Some(&b'-') && !a.starts_with("--") && b[1..].iter().take_while(|c| c.is_ascii_alphabetic()).any(|c| matches!(c, b'r' | b'R' | b'f')) {
            return true;
        }
        if let Some(l) = re(&LONG, r"^--([a-z]+)(?:=.*)?$").captures(&a).and_then(|c| c.get(1)) {
            if "recursive".starts_with(l.as_str()) || "force".starts_with(l.as_str()) {
                return true;
            }
        }
    }
    false
}

fn legacy_targets(args: &[&str]) -> Vec<String> {
    static REDIR: OnceLock<Regex> = OnceLock::new();
    static ATTACHED: OnceLock<Regex> = OnceLock::new();
    static TMPVAR: OnceLock<Regex> = OnceLock::new();
    let mut out = Vec::new();
    let mut after = false;
    let mut i = 0;
    while i < args.len() {
        let a = args[i];
        i += 1;
        if a.is_empty() {
            continue;
        }
        if re(&REDIR, r"^\d*>>?$").is_match(a) {
            i += 1;
            continue;
        }
        if re(&ATTACHED, r"^\d*>>?\S").is_match(a) {
            continue;
        }
        let bare = a.replace(['"', '\''], "");
        if !after && bare == "--" {
            after = true;
            continue;
        }
        if !after && bare.starts_with('-') {
            continue;
        }
        // `$TMPDIR` is a temp folder, unless single-quoted (then it is literal).
        let fixed = match re(&TMPVAR, r#"^(["']?)\$\{?(?:TMPDIR|TMP)\}?(/|["']?$)"#).captures(a) {
            Some(c) if &c[1] != "'" => {
                let whole = c.get(0).unwrap();
                let rest = &a[c.get(2).map_or(whole.end(), |g| g.start())..];
                format!("{}/tmp{}", &c[1], rest)
            }
            _ => a.to_string(),
        };
        out.push(fixed);
    }
    out
}

/// `LEGACY_TEMP_ROOT`.
fn legacy_temp_root(p: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    re(&RE, r"^(\/tmp|\/private\/tmp|\/var\/folders|\/private\/var\/folders)\/[^\s]+$").is_match(p)
}

fn legacy_target_allowed(t: &str, scope: Option<&Scope>) -> bool {
    if t.contains("..") {
        return false;
    }
    let abs = if t.starts_with('/') {
        resolve_abs(&from_bash(t))
    } else {
        match scope.and_then(|s| s.cwd) {
            Some(cwd) => resolve(&cwd.to_string_lossy(), t),
            None => return false,
        }
    };
    if legacy_temp_root(&abs) || (in_windows_temp(&abs) && !abs.contains(char::is_whitespace)) {
        return true;
    }
    let Some(s) = scope else { return false };
    let temp = s.temp_dir.to_string_lossy();
    (!temp.is_empty() && inside(&abs, &temp)) || s.created.iter().any(|c| c.to_string_lossy() == abs)
}

fn segment_reason(segment: &str, scope: Option<&Scope>) -> Option<&'static str> {
    static ROOT: OnceLock<Regex> = OnceLock::new();
    let root = re(&ROOT, r"\brm\s+.*(\s|^)(\/|~|\$HOME)(\s|$)").is_match(segment);
    let args: Vec<&str> = match find_rm(segment) {
        Some(at) => words(&segment[at..]).skip(1).collect(),
        None => Vec::new(),
    };
    let targets: Vec<String> = legacy_targets(&args).into_iter().map(|t| strip_one_quote(&t)).collect();
    let forced = !targets.is_empty() && has_forced_flag(&args);
    if !forced && !root {
        return None;
    }
    if !targets.is_empty() && targets.iter().all(|t| legacy_target_allowed(t, scope)) {
        return None;
    }
    Some(if root { REASON_ROOT } else { REASON_FORCED })
}

/// `t.replace(/^["']|["']$/g, "")`.
fn strip_one_quote(t: &str) -> String {
    let t = t.strip_prefix(['"', '\'']).unwrap_or(t);
    t.strip_suffix(['"', '\'']).unwrap_or(t).to_string()
}

fn find_rm(s: &str) -> Option<usize> {
    let b = s.as_bytes();
    let word = |c: u8| c.is_ascii_alphanumeric() || c == b'_';
    s.match_indices("rm").map(|(i, _)| i).find(|&i| (i == 0 || !word(b[i - 1])) && b.get(i + 2).is_none_or(|c| !word(*c)))
}

/// `legacyRmRefusal`: the text guard on each `;&|`-segment.
pub fn legacy_refusal(command: &str, scope: Option<&Scope>) -> Option<&'static str> {
    command.split([';', '&', '|', '\n']).filter(|s| !s.is_empty()).find_map(|seg| segment_reason(seg, scope))
}
