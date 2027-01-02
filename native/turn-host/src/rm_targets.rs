//! Which folders an rm of `auto-apply` may touch (`rm-guard-targets.ts`): what the
//! turn owns, read both as written and with the symlinks followed,
//! after what a link or a move made earlier in the same command puts there.

use crate::guards::{Approved, Scope};
use crate::js_path::{basename, exists, from_bash, in_windows_temp, inside, join, realpath, resolve, resolve_abs};
use crate::moved_paths::{reached_through, Move, MAX_MOVES};
use crate::rm_floor::{build_output_in_worktree, under_erasable_folder};
use crate::rm_guard::{home, parts_of};
use crate::shell_lexer::{Part, Word};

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

pub fn has_glob(s: &str) -> bool {
    s.contains(['*', '?', '['])
}

pub fn follows_last(t: &str) -> bool {
    t.ends_with('/') || t.ends_with("/.")
}

pub fn absolute_target(t: &str, cwd: Option<&str>) -> Option<String> {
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

/// macOS reaches the same folders through these two.
fn without_system_prefix(path: &str) -> &str {
    let strip = |path, prefix: &str| str::strip_prefix(path, prefix).filter(|rest| rest.is_empty() || rest.starts_with('/')).unwrap_or(path);
    strip(strip(path, "/System/Volumes/Data"), "/private")
}

/// Every folder of the path is where it is written. A link among them, made before
/// the click or after it, takes the command somewhere the person did not read.
pub fn is_where_written(abs: &str, real: &str) -> bool {
    let (abs, real) = (resolve_abs(abs), resolve_abs(real));
    without_system_prefix(&abs) == without_system_prefix(&real)
}

/// The same, for a folder a command works in.
pub fn folder_is_where_written(path: &str) -> bool {
    let abs = resolve_abs(&from_bash(path));
    path.starts_with('/') && !path.split('/').any(|s| s == "..") && real_target(&abs, true).is_some_and(|real| is_where_written(&abs, &real))
}

fn approved(scope: Option<&Scope>) -> bool {
    scope.is_some_and(|s| s.approved != Approved::No)
}

/// `/`, a folder right under it, anybody's home: too much for one yes, here or on
/// another machine. Read from the name alone, since over there it is all there is.
pub fn near_the_root(path: &str) -> bool {
    let path = without_system_prefix(path);
    let parts: Vec<&str> = path.split('/').filter(|p| !p.is_empty() && *p != "." && !p.ends_with(':')).collect();
    let is = |part: &str, names: &[&str]| names.iter().any(|name| part.eq_ignore_ascii_case(name));
    match parts.as_slice() {
        [] | [_] => true,
        // Other names of the folders above.
        [first, ..] if is(first, &["proc", "dev", "sys", "System"]) => true,
        [parent, name] => is(parent, &["home", "Users"]) || (is(parent, &["var"]) && is(name, &["root"])),
        // `/usr/home/name`; a share called `home` is not one.
        [first, parent, _] => is(parent, &["home", "Users"]) && !is(first, &["Volumes"]),
        _ => false,
    }
}

/// A target over there, for a person who approved it: a whole path, and nothing moved
/// first. Any host may be this one by another name, so the checkout counts there too.
fn remote_allowed(path: &str, scope: Option<&Scope>, moves: &[Move]) -> Option<bool> {
    scope.filter(|s| s.approved == Approved::Remote).map(|s| moves.is_empty() && path.starts_with('/') && !path.split('/').any(|s| s == "..") && !near_the_root(path) && !reaches_checkout(path, s.production_root))
}

/// What no click reaches, by whatever name or link: what is [`near_the_root`], the home and the folders above it,
/// and the checkout the server runs from with what is above and inside it.
pub fn beyond_permission(path: &str, production: Option<&str>) -> bool {
    near_the_root(path) || lineage(&resolve_abs(&home())).any(|folder| same_place(path, &folder)) || reaches_checkout(path, production)
}

/// The checkout the server runs from, what is inside it and the folders above it.
pub fn reaches_checkout(path: &str, production: Option<&str>) -> bool {
    let Some(root) = production.filter(|root| !root.is_empty()).map(resolve_abs) else { return false };
    let path = resolve_abs(path);
    lineage(&root).any(|folder| same_place(&path, &folder)) || lineage(&path).any(|folder| same_place(&folder, &root))
}

/// A path and the folders above it.
fn lineage(path: &str) -> impl Iterator<Item = String> {
    std::iter::successors(Some(path.to_string()), |at| Some(crate::js_path::dirname(at)).filter(|up| up.len() < at.len()))
}

/// The names first, as a disk that ignores case reads them, then the folder itself:
/// macOS reaches the same one through `/System/Volumes/Data` too.
fn same_place(a: &str, b: &str) -> bool {
    without_system_prefix(a).to_lowercase() == without_system_prefix(b).to_lowercase() || same_file(a, b)
}

#[cfg(unix)]
fn same_file(a: &str, b: &str) -> bool {
    use std::os::unix::fs::MetadataExt;
    let id = |path: &str| std::fs::metadata(path).ok().map(|m| (m.dev(), m.ino()));
    id(a).is_some_and(|found| id(b) == Some(found))
}

#[cfg(not(unix))]
fn same_file(_: &str, _: &str) -> bool {
    false
}

fn owned(path: &str, scope: Option<&Scope>, include_created: bool) -> bool {
    if temp_root(path) {
        return true;
    }
    if approved(scope) && scope.is_some_and(|s| !beyond_permission(path, s.production_root)) {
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
        // `made/*` as the source of a move: what is inside a folder the turn made.
        c == path || real_target(&c, false).as_deref() == Some(path) || (basename(path).ends_with('*') && c == crate::js_path::dirname(path))
    })
}

/// `targetAllowed`: both the written path and the real one belong to the turn,
/// after the links and moves the command itself makes first.
pub fn target_allowed(t: &str, cwd: Option<&str>, scope: Option<&Scope>, moves: &[Move]) -> bool {
    target_followed(t, cwd, scope, moves, follows_last(t))
}

pub fn target_followed(t: &str, cwd: Option<&str>, scope: Option<&Scope>, moves: &[Move], follow: bool) -> bool {
    if let Some(allowed) = remote_allowed(t, scope, moves) {
        return allowed;
    }
    if moves.len() > MAX_MOVES || t.split('/').any(|s| s == "..") {
        return false;
    }
    let Some(abs) = absolute_target(t, cwd) else { return false };
    let Some(real) = real_target(&abs, follow) else { return false };
    // Where a move or a link of the same command leads is not what the target says.
    if approved(scope) && (!moves.is_empty() || !is_where_written(&abs, &real)) {
        return false;
    }
    if !owned(&abs, scope, true) || !owned(&real, scope, true) {
        return false;
    }
    // Each move is judged against the ones before it only, so a move back and forth ends.
    moves.iter().enumerate().all(|(i, mv)| {
        let mut reached = reached_through(mv, &abs, follow);
        // The same path asked twice would triple the cost of each move instead of doubling it.
        if real != abs {
            reached.extend(reached_through(mv, &real, follow));
        }
        reached.iter().all(|src| src.as_deref().is_some_and(|s| target_followed(s, None, scope, &moves[..i], follow)))
    })
}

pub struct Glob {
    pub dir: String,
    pub prefix: String,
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

pub fn glob_allowed(g: &Glob, cwd: Option<&str>, scope: Option<&Scope>, moves: &[Move]) -> bool {
    if let Some(allowed) = remote_allowed(&g.dir, scope, moves) {
        return allowed;
    }
    if moves.len() > MAX_MOVES || g.dir.split('/').any(|s| s == "..") {
        return false;
    }
    let Some(dir) = absolute_target(&g.dir, cwd) else { return false };
    let Some(real_dir) = real_target(&dir, true) else { return false };
    // `~/P*`: what a glob picks in the home is not written anywhere.
    if approved(scope) && (!moves.is_empty() || !is_where_written(&dir, &real_dir) || scope.is_some_and(|s| beyond_permission(&dir, s.production_root))) {
        return false;
    }
    if !owned(&join(&dir, &[&g.prefix]), scope, false) || !owned(&join(&real_dir, &[&g.prefix]), scope, false) {
        return false;
    }
    moves.iter().enumerate().all(|(i, mv)| {
        let before = &moves[..i];
        // The folder of the glob is inside what was linked or moved: judge the same glob at the source.
        let sources = reached_through(mv, &dir, true);
        if !sources.is_empty() {
            return sources.into_iter().all(|src| src.is_some_and(|s| glob_allowed(&Glob { dir: s, prefix: g.prefix.clone() }, None, scope, before)));
        }
        // Or a match of the glob is what was moved there.
        let rel = crate::js_path::relative(&dir, &mv.dest);
        let matched = !mv.link && !rel.starts_with("..") && rel.starts_with(&g.prefix);
        !matched || mv.src.as_deref().is_some_and(|s| target_allowed(s, None, scope, before))
    })
}

pub fn is_root_or_home(t: &str, cwd: Option<&str>) -> bool {
    let Some(abs) = absolute_target(t, cwd) else { return false };
    let home = resolve_abs(&home());
    let real = real_target(&abs, follows_last(t));
    [Some(abs), real].into_iter().flatten().any(|p| p == "/" || p == home)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::path::Path;

    /// `ssh localhost` is another machine only by name.
    ///
    /// @covers AGENT-PERMIT-01
    #[test]
    fn a_yes_over_ssh_does_not_reach_the_checkout_of_the_server() {
        let created = std::collections::HashSet::new();
        let scope = Scope {
            cwd: None,
            created: &created,
            temp_dir: Path::new(""),
            production_root: Some("/srv/Apps/topics"),
            worktree_root: None,
            deletable: &[],
            leased_push_is_reviewed: false,
            approved: Approved::Remote,
        };
        let allowed = |path: &str| target_allowed(path, None, Some(&scope), &[]);
        let inside = |dir: &str| glob_allowed(&Glob { dir: dir.into(), prefix: "x".into() }, None, Some(&scope), &[]);
        for path in [
            "/srv/Apps/topics", "/srv/Apps/topics/", "/srv/Apps/topics/data/x", "/srv/Apps", "/SRV/apps/TOPICS/data", "//srv/./Apps//topics", "/private/srv/Apps/topics", "/System/Volumes/Data/srv/Apps/topics/data",
        ] {
            assert!(!allowed(path), "{path}");
            assert!(!inside(path), "{path}/x*");
        }
        for path in ["/srv/Apps/topics-old", "/srv/Apps/other/topics", "/srv/a/one"] {
            assert!(allowed(path), "{path}");
        }
        assert!(target_allowed("/srv/Apps/topics", None, Some(&Scope { production_root: None, ..scope }), &[]));
    }
}
