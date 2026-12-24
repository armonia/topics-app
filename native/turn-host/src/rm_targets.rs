//! Which folders an rm of `auto-apply` may touch (`rm-guard-targets.ts`): what the
//! turn owns, read both as written and with the symlinks followed.

use crate::guards::Scope;
use crate::js_path::{basename, exists, from_bash, in_windows_temp, inside, join, realpath, resolve, resolve_abs};
use crate::rm_floor::{build_output_in_worktree, under_erasable_folder};
use crate::rm_guard::{home, parts_of};
use crate::shell_lexer::{Part, Word};

pub fn has_glob(s: &str) -> bool {
    s.contains(['*', '?', '['])
}

/// `realTarget`: the path rm acts on, symlinks of the parents followed (and the last one after a trailing `/`).
pub fn real_target(abs: &str, follow_last: bool) -> Option<String> {
    let mut head = abs.to_string();
    let mut tail: Vec<String> = Vec::new();
    if !follow_last && abs != "/" {
        tail.push(basename(abs).to_string());
        head = crate::js_path::dirname(abs);
    }
    while head != "/" && !exists(&head) {
        tail.insert(0, basename(&head).to_string());
        head = crate::js_path::dirname(&head);
    }
    let real = realpath(&head)?;
    let refs: Vec<&str> = tail.iter().map(String::as_str).collect();
    Some(join(&real, &refs))
}

fn follows_last(t: &str) -> bool {
    t.ends_with('/') || t.ends_with("/.")
}

fn absolute_target(t: &str, cwd: Option<&str>) -> Option<String> {
    if t.starts_with('/') {
        Some(resolve_abs(&from_bash(t)))
    } else {
        cwd.map(|c| resolve(c, t))
    }
}

/// `TEMP_ROOT`: its `.+$` takes no line terminator, so `/tmp/x\r` is not a temp path there.
pub fn temp_root(p: &str) -> bool {
    ["/tmp/", "/private/tmp/", "/var/folders/", "/private/var/folders/"]
        .iter()
        .any(|r| p.strip_prefix(r).is_some_and(|rest| !rest.is_empty() && !rest.contains(crate::js_text::is_js_line_terminator)))
        || (in_windows_temp(p) && !p.contains(crate::js_text::is_js_line_terminator))
}

fn owned(path: &str, scope: Option<&Scope>, include_created: bool) -> bool {
    if temp_root(path) {
        return true;
    }
    if include_created {
        if let Some(s) = scope {
            if build_output_in_worktree(path, s.worktree_root) || under_erasable_folder(path, s.deletable) {
                return true;
            }
        }
    }
    let Some(s) = scope else { return false };
    let temp = s.temp_dir.to_string_lossy();
    if !temp.is_empty() {
        if inside(path, &temp) {
            return true;
        }
        // The real folder counts only while it is still a temp folder (macOS: /var -> /private/var).
        if let Some(real_temp) = real_target(&resolve_abs(&temp), true) {
            if temp_root(&real_temp) && inside(path, &real_temp) {
                return true;
            }
        }
    }
    if !include_created {
        return false;
    }
    s.created.iter().any(|c| {
        let c = c.to_string_lossy();
        c == path || real_target(&c, false).as_deref() == Some(path)
    })
}

/// `targetAllowed`: both the written path and the real one belong to the turn.
pub fn target_allowed(t: &str, cwd: Option<&str>, scope: Option<&Scope>) -> bool {
    if t.split('/').any(|s| s == "..") {
        return false;
    }
    let Some(abs) = absolute_target(t, cwd) else { return false };
    match real_target(&abs, follows_last(t)) {
        Some(real) => owned(&abs, scope, true) && owned(&real, scope, true),
        None => false,
    }
}

pub struct Glob {
    dir: String,
    prefix: String,
}

/// `globTarget`: an unquoted glob that only widens the last component past a literal prefix.
pub fn glob_target(w: &Word) -> Option<Glob> {
    let parts = parts_of(w);
    let mut value = String::new();
    for p in parts.iter() {
        match p {
            Part::Literal { value: v, .. } => value.push_str(v),
            _ => return None,
        }
    }
    if value.contains('~') || value.ends_with('/') {
        return None;
    }
    let slash = value.rfind('/');
    let dir = match slash {
        None => ".".to_string(),
        Some(0) => "/".to_string(),
        Some(i) => value[..i].to_string(),
    };
    let last = &value[slash.map_or(0, |i| i + 1)..];
    let glob = last.find(['*', '?', '['])?;
    if has_glob(&dir) {
        return None;
    }
    let prefix = &last[..glob];
    (!prefix.starts_with('.')).then(|| Glob { dir, prefix: prefix.to_string() })
}

pub fn glob_allowed(g: &Glob, cwd: Option<&str>, scope: Option<&Scope>) -> bool {
    if g.dir.split('/').any(|s| s == "..") {
        return false;
    }
    let Some(dir) = absolute_target(&g.dir, cwd) else { return false };
    let Some(real_dir) = real_target(&dir, true) else { return false };
    owned(&join(&dir, &[&g.prefix]), scope, false) && owned(&join(&real_dir, &[&g.prefix]), scope, false)
}

pub fn is_root_or_home(t: &str, cwd: Option<&str>) -> bool {
    let Some(abs) = absolute_target(t, cwd) else { return false };
    let home = resolve_abs(&home());
    let real = real_target(&abs, follows_last(t));
    [Some(abs), real].into_iter().flatten().any(|p| p == "/" || p == home)
}
