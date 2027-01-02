//! What `rm_guard` reads in the commands that delete nothing by name: git's work,
//! moved and linked paths, the folders a command creates.

use crate::moved_paths::{held_by_move, moves_of};
use crate::guards::Approved;
use crate::rm_guard::{literal_word, partial_word, Reason, St};
use crate::rm_targets::{absolute_target, folder_is_where_written, target_allowed};
use crate::shell_lexer::Word;

/// Read as approved, every `git` says on the panel which folder it works in: with a
/// whole path after `-C`, or in the declared folder. `cwd` is that one, if any.
pub fn git_shows_its_folder(values: &[Option<String>], st: &St, cwd: Option<&str>) -> bool {
    let Some(scope) = st.scope.filter(|s| s.approved != Approved::No) else { return true };
    let Some(folders) = crate::git_guard::named_folders(values) else { return false };
    let mut at = cwd.map(str::to_string);
    for folder in folders {
        if folder.split('/').any(|s| s == "..") {
            return false;
        }
        at = absolute_target(folder, at.as_deref());
    }
    at.is_some_and(|at| match scope.approved {
        Approved::Remote => target_allowed(&at, None, Some(scope), &[]),
        _ => folder_is_where_written(&at),
    })
}

/// What a command leaves behind or loses without rm: git's work, moved and linked paths, new folders.
pub fn judge_effects(name: &str, args: &[Word], st: &St, cwd: Option<&str>, fed: bool) -> Reason {
    let values: Vec<Option<String>> = args.iter().map(|w| literal_word(w, st)).collect();
    let make = |path: &str| {
        if let (Some(made), Some(abs)) = (&st.made, absolute_target(path, cwd)) {
            if !held_by_move(&abs, &st.moves.borrow()) {
                made.borrow_mut().push(abs);
            }
        }
    };
    if name == "git" {
        if st.made.is_some() {
            if let Some(p) = crate::git_guard::worktree_path(&values) {
                make(&p);
            }
            return None;
        }
        if st.scope.is_some_and(|s| s.approved != Approved::No) {
            return (!git_shows_its_folder(&values, st, cwd)).then_some("git");
        }
        return crate::git_guard::refusal(&values);
    }
    if name == "mv" || name == "ln" {
        let sources: Vec<Option<String>> = args.iter().zip(values).map(|(w, v)| v.or_else(|| partial_word(w, st))).collect();
        let found = moves_of(name, &sources, cwd, fed);
        st.moves.borrow_mut().extend(found);
        return None;
    }
    if name == "mkdir" && st.made.is_some() {
        let mut i = 0;
        while i < values.len() {
            match values[i].as_deref() {
                Some("-m" | "--mode") => i += 1,
                Some(v) if !v.is_empty() && !v.starts_with('-') => make(v),
                _ => {}
            }
            i += 1;
        }
    }
    None
}
