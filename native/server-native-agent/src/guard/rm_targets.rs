//! `rm-guard-targets.ts`: which paths the rm guard lets a turn remove, the target
//! as written and the real one behind it, judged against the temp folders and
//! what the turn owns.

use super::js::{self, re};
use super::rm_allow;
use super::{Approved, TurnScope};
use crate::rm_targets::{beyond_permission, is_where_written, near_the_root, reaches_checkout};
use crate::shell::{s, Part, Word, U};

/// The real path `rm` acts on: links in the parents followed, and the last
/// component too when the target ends in `/` or `/.`.
fn real_target(abs: &str, follow_last: bool) -> Option<String> {
    let mut head = abs.to_string();
    let mut tail: Vec<String> = Vec::new();
    if !follow_last && abs != "/" {
        tail.push(js::basename(abs).to_string());
        head = js::dirname(abs);
    }
    while head != "/" && head != "." && !js::exists(&head) {
        tail.insert(0, js::basename(&head).to_string());
        head = js::dirname(&head);
        // A path this deep is not one: each step is a system call.
        if tail.len() > 2_000 {
            return None;
        }
    }
    let real = js::realpath(&head)?;
    let mut all = vec![real.as_str()];
    all.extend(tail.iter().map(String::as_str));
    Some(js::join(&all))
}

/// A trailing `/` or `/.` makes rm act on what the last component points to.
fn follows_last(target: &str) -> bool {
    target.ends_with('/') || target.ends_with("/.")
}

fn absolute_target(target: &str, cwd: Option<&str>) -> Option<String> {
    if js::is_absolute(target) {
        return Some(js::resolve(&[target]));
    }
    cwd.map(|c| js::resolve(&[c, target]))
}

fn temp_root(path: &str) -> bool {
    re!(r"^(/tmp|/private/tmp|/var/folders|/private/var/folders)/%.+$").is_match(path)
}

/// The scope, when the command is read as approved by a person.
fn approved(scope: Option<&TurnScope>) -> Option<&TurnScope> {
    scope.filter(|s| s.approved != Approved::No)
}

/// A target on another machine, for a person who approved it: its whole path is all there is to read.
fn remote_allowed(path: &str, scope: Option<&TurnScope>) -> Option<bool> {
    let there = scope.filter(|s| s.approved == Approved::Remote)?;
    Some(path.starts_with('/') && !path.split('/').any(|p| p == "..") && !near_the_root(path) && !reaches_checkout(path, there.live_checkout.as_deref()))
}

fn owned(path: &str, scope: Option<&TurnScope>, include_created: bool) -> bool {
    if temp_root(path) {
        return true;
    }
    if approved(scope).is_some_and(|s| !beyond_permission(path, s.live_checkout.as_deref())) {
        return true;
    }
    let worktree = scope.and_then(|s| s.worktree_root.as_deref());
    let folders: &[String] = scope.map_or(&[], |s| &s.deletable_folders);
    if include_created && (rm_allow::build_output_in_worktree(path, worktree) || rm_allow::under_erasable_folder(path, folders)) {
        return true;
    }
    if let Some(temp) = scope.and_then(|s| s.temp_dir.as_deref()).filter(|t| !t.is_empty()) {
        if rm_allow::inside_dir(path, temp) {
            return true;
        }
        // The real folder counts only while it is still a temp folder (macOS: /var -> /private/var).
        if real_target(&js::resolve(&[temp]), true).is_some_and(|real| temp_root(&real) && rm_allow::inside_dir(path, &real)) {
            return true;
        }
    }
    include_created && scope.is_some_and(|s| s.created_paths.iter().any(|c| c == path || real_target(c, false).as_deref() == Some(path)))
}

/// A literal path, followed through symlinks, that the turn owns.
pub fn target_allowed(target: &str, cwd: Option<&str>, scope: Option<&TurnScope>) -> bool {
    if let Some(allowed) = remote_allowed(target, scope) {
        return allowed;
    }
    if target.split('/').any(|p| p == "..") {
        return false;
    }
    let Some(abs) = absolute_target(target, cwd) else { return false };
    let real = real_target(&abs, follows_last(target)).filter(|real| approved(scope).is_none() || is_where_written(&abs, real));
    real.is_some_and(|real| owned(&abs, scope, true) && owned(&real, scope, true))
}

pub struct Glob {
    dir: String,
    prefix: String,
}

/// An unquoted glob that only widens the last component past a literal prefix.
pub fn glob_target(word: &Word) -> Option<Glob> {
    let value = match word.parts() {
        Some(parts) => {
            let mut out = U::new();
            for part in parts {
                let Part::Literal { value, .. } = part else { return None };
                out.extend_from_slice(value);
            }
            s(&out)
        }
        None => s(&word.value()),
    };
    if value.contains('~') || value.ends_with('/') {
        return None;
    }
    let (dir, last) = match value.rfind('/') {
        None => (".", value.as_str()),
        Some(0) => ("/", value.get(1..)?),
        Some(i) => (value.get(..i)?, value.get(i + 1..)?),
    };
    let glob = |c: char| matches!(c, '*' | '?' | '[');
    if dir.contains(glob) {
        return None;
    }
    let prefix = last.get(..last.find(glob)?)?;
    (!prefix.starts_with('.')).then(|| Glob { dir: dir.to_string(), prefix: prefix.to_string() })
}

pub fn glob_allowed(glob: &Glob, cwd: Option<&str>, scope: Option<&TurnScope>) -> bool {
    if let Some(allowed) = remote_allowed(&glob.dir, scope) {
        return allowed;
    }
    if glob.dir.split('/').any(|p| p == "..") {
        return false;
    }
    let Some(dir) = absolute_target(&glob.dir, cwd) else { return false };
    let Some(real) = real_target(&dir, true) else { return false };
    if approved(scope).is_some_and(|s| !is_where_written(&dir, &real) || beyond_permission(&dir, s.live_checkout.as_deref())) {
        return false;
    }
    owned(&js::join(&[&dir, &glob.prefix]), scope, false) && owned(&js::join(&[&real, &glob.prefix]), scope, false)
}

pub fn is_root_or_home(target: &str, cwd: Option<&str>) -> bool {
    let Some(abs) = absolute_target(target, cwd) else { return false };
    let home = js::resolve(&[&js::home()]);
    let real = real_target(&abs, follows_last(target));
    [Some(abs), real].iter().flatten().any(|p| p == "/" || *p == home)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// @covers AGENT-PERMIT-01
    #[test]
    fn a_yes_over_ssh_does_not_reach_the_checkout_of_the_server() {
        let scope = TurnScope { live_checkout: Some("/srv/Apps/topics".into()), approved: Approved::Remote, ..TurnScope::default() };
        for path in ["/srv/Apps/topics", "/srv/Apps/topics/data/x", "/srv/Apps", "/SRV/apps/TOPICS/data", "/private/srv/Apps/topics"] {
            assert!(!target_allowed(path, None, Some(&scope)), "{path}");
            assert!(!glob_allowed(&Glob { dir: path.into(), prefix: "x".into() }, None, Some(&scope)), "{path}/x*");
        }
        for path in ["/srv/Apps/topics-old", "/srv/a/one"] {
            assert!(target_allowed(path, None, Some(&scope)), "{path}");
        }
    }
}
