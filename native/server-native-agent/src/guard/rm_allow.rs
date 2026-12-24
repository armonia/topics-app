//! `rm-guard-allow.ts`: the extra removal allowances, and the text floor the
//! parser replaced but that still refuses whatever it cannot prove safe.

use super::js::{self, re};
use super::TurnScope;

/// Folders a build or an install brings back.
const BUILD_OUTPUT_DIRS: [&str; 6] = ["node_modules", ".next", "dist", "target", "test-results", "playwright-report"];

pub const REASON_ROOT: &str = "rm sulla radice o sulla home"; // allow-italian: the refusal the model reads
pub const REASON_FORCED: &str = "rm ricorsivo o forzato"; // allow-italian: the refusal the model reads

fn outside(rel: &str) -> bool {
    rel.starts_with("..") || js::is_absolute(rel)
}

/// True when `abs` is a regenerable folder inside a copy under the worktree root.
pub fn build_output_in_worktree(abs: &str, root: Option<&str>) -> bool {
    let Some(root) = root.filter(|r| js::is_absolute(r)) else { return false };
    let rel = js::relative(&js::resolve(&[root]), abs);
    if rel.is_empty() || outside(&rel) {
        return false;
    }
    let parts: Vec<&str> = rel.split('/').collect();
    parts.len() >= 2 && parts.last().is_some_and(|l| BUILD_OUTPUT_DIRS.contains(l))
}

fn strictly_under(folder: &str, abs: &str) -> bool {
    if folder == "/" {
        return false;
    }
    let rel = js::relative(folder, abs);
    !rel.is_empty() && !outside(&rel)
}

/// Strictly under one of the listed folders.
pub fn under_erasable_folder(abs: &str, folders: &[String]) -> bool {
    folders.iter().any(|raw| js::is_absolute(raw) && strictly_under(&js::resolve(&[raw]), abs))
}

/// What the remote shell reads as syntax or expands.
fn remote_syntax(s: &str) -> bool {
    re!(r#"[%s\p{Cc};<>|&`$"'\\*?\[\]{}()!#~]"#).is_match(s)
}

/// `ssh [flags] host rm [-rRfvd] /abs/path…` with every path under a listed folder.
pub fn prove_ssh_rm(values: &[String], scope: Option<&TurnScope>) -> bool {
    let mut args = values.iter().map(String::as_str).skip_while(|v| re!(r"^-[46AaCqTtvx]+$").is_match(v));
    let Some(host) = args.next() else { return false };
    if host.is_empty() || host.starts_with('-') || remote_syntax(host) || args.next() != Some("rm") {
        return false;
    }
    let folders: &[String] = scope.map_or(&[], |s| &s.deletable_folders);
    let mut options_over = false;
    let mut targets = 0;
    for v in args {
        if !options_over && v == "--" {
            options_over = true;
            continue;
        }
        if !options_over && v.starts_with('-') {
            if !re!(r"^-[rRfvd]+$").is_match(v) {
                return false;
            }
            continue;
        }
        if !v.starts_with('/') || v.split('/').any(|p| p == "..") || remote_syntax(v) {
            return false;
        }
        // A remote path is POSIX whatever this machine is.
        let abs = js::resolve(&[v]);
        if !folders.iter().any(|raw| raw.starts_with('/') && strictly_under(&js::resolve(&[raw]), &abs)) {
            return false;
        }
        targets += 1;
    }
    targets > 0
}

/// A recursive or forced rm in any spelling GNU rm accepts.
fn has_forced_flag(args: &[&str]) -> bool {
    for raw in args {
        let a = raw.replace(['"', '\''], "");
        if a == "--" {
            return false;
        }
        if re!(r"^-[a-zA-Z]*[rRf]").is_match(&a) && !a.starts_with("--") {
            return true;
        }
        if let Some(long) = re!(r"^--([a-z]+)(?:=%.*)?$").captures(&a).and_then(|c| c.get(1)) {
            if "recursive".starts_with(long.as_str()) || "force".starts_with(long.as_str()) {
                return true;
            }
        }
    }
    false
}

/// `^(["']?)\$\{?(?:TMPDIR|TMP)\}?(?=\/|["']?$)` rewritten to `/tmp`, unless single-quoted.
fn temp_variable(a: &str) -> String {
    let quote = a.chars().next().filter(|c| matches!(c, '"' | '\''));
    let after_quote = a.get(quote.map_or(0, char::len_utf8)..).unwrap_or("");
    let Some(mut rest) = after_quote.strip_prefix('$') else { return a.to_string() };
    rest = rest.strip_prefix('{').unwrap_or(rest);
    let ends = |tail: &str| tail.starts_with('/') || matches!(tail, "" | "\"" | "'");
    for name in ["TMPDIR", "TMP"] {
        let Some(tail) = rest.strip_prefix(name) else { continue };
        let found = tail.strip_prefix('}').filter(|t| ends(t)).or_else(|| Some(tail).filter(|t| ends(t)));
        if let Some(tail) = found {
            return match quote {
                Some('\'') => a.to_string(),
                Some(q) => format!("{q}/tmp{tail}"),
                None => format!("/tmp{tail}"),
            };
        }
    }
    a.to_string()
}

fn targets(args: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    let mut after_dashes = false;
    let mut i = 0;
    while let Some(&a) = args.get(i) {
        i += 1;
        if a.is_empty() {
            continue;
        }
        if re!(r"^[0-9]*>>?$").is_match(a) {
            i += 1;
            continue;
        }
        if re!(r"^[0-9]*>>?[^%s]").is_match(a) {
            continue;
        }
        let bare = a.replace(['"', '\''], "");
        if !after_dashes && bare == "--" {
            after_dashes = true;
            continue;
        }
        if !after_dashes && bare.starts_with('-') {
            continue;
        }
        out.push(temp_variable(a));
    }
    out
}

/// True when the absolute path `abs` sits inside (or is) `dir`.
pub fn inside_dir(abs: &str, dir: &str) -> bool {
    let rel = js::relative(&js::resolve(&[dir]), abs);
    rel.is_empty() || !outside(&rel)
}

fn target_allowed(target: &str, scope: Option<&TurnScope>) -> bool {
    if target.contains("..") {
        return false;
    }
    let abs = if js::is_absolute(target) {
        js::resolve(&[target])
    } else {
        match scope.and_then(|s| s.cwd.as_deref()).filter(|c| !c.is_empty()) {
            Some(cwd) => js::resolve(&[cwd, target]),
            None => return false,
        }
    };
    if re!(r"^(/tmp|/private/tmp|/var/folders|/private/var/folders)/[^%s]+$").is_match(&abs) {
        return true;
    }
    if scope.and_then(|s| s.temp_dir.as_deref()).filter(|t| !t.is_empty()).is_some_and(|t| inside_dir(&abs, t)) {
        return true;
    }
    scope.is_some_and(|s| s.created_paths.contains(&abs))
}

fn segment_reason(segment: &str, scope: Option<&TurnScope>) -> Option<&'static str> {
    let root = re!(r"(?-u:\b)rm[%s]+%.*([%s]|^)(/|~|\$HOME)([%s]|$)").is_match(segment);
    let args: Vec<&str> = match re!(r"(?-u:\b)rm(?-u:\b)").find(segment) {
        Some(m) => re!(r"[%s]+").split(segment.get(m.start()..).unwrap_or("")).skip(1).collect(),
        None => Vec::new(),
    };
    let targets: Vec<String> = targets(&args)
        .into_iter()
        .map(|t| re!(r#"^["']|["']$"#).replace_all(&t, "").into_owned())
        .collect();
    // A flag with no target removes nothing (`echo rm -rf`).
    let forced = !targets.is_empty() && has_forced_flag(&args);
    if !forced && !root {
        return None;
    }
    if !targets.is_empty() && targets.iter().all(|t| target_allowed(t, scope)) {
        return None;
    }
    Some(if root { REASON_ROOT } else { REASON_FORCED })
}

pub fn legacy_rm_refusal(command: &str, scope: Option<&TurnScope>) -> Option<&'static str> {
    re!(r"[;&|\n]+").split(command).find_map(|segment| segment_reason(segment, scope))
}
