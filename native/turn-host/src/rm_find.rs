//! Judging what a `find` command line deletes, moves or hands to git.

use crate::js_path::basename;
use crate::moved_paths::{moves_of, Move};
use crate::rm_floor::{REASON_FORCED, REASON_ROOT};
use crate::rm_effects::judge_effects;
use crate::rm_guard::{Reason, St, REASON_UNRESOLVED};
use crate::rm_words::{literal_word, partial_word};
use crate::rm_targets::{absolute_target, follows_last, glob_allowed, glob_target, is_root_or_home, target_allowed, target_followed};
use crate::shell_lexer::Word;

/// `find … -delete` and `find … -exec rm`: an rm of everything under the starting folders.
pub fn judge_find(args: &[Word], st: &St, cwd: Option<&str>) -> Reason {
    let values: Vec<Option<String>> = args.iter().map(|w| literal_word(w, st)).collect();
    let texts: Vec<&str> = args.iter().map(|w| w.text.as_str()).collect();
    let plan = crate::find_guard::read(&values, &texts);
    if !plan.deletes || st.made.is_some() {
        return None;
    }
    if plan.embedded || (plan.follow_all && !plan.only_empty) {
        return Some(REASON_UNRESOLVED);
    }
    let moves = st.moves.borrow();
    for &at in &plan.extras {
        let Some(value) = values[at].as_deref() else { return Some(REASON_UNRESOLVED) };
        if is_root_or_home(value, cwd) {
            return Some(REASON_ROOT);
        }
        // `-execdir` runs in each folder found: a relative operand lands somewhere nobody wrote.
        if (plan.execdir && !value.starts_with('/')) || !target_allowed(value, cwd, st.scope, &moves) {
            return Some(REASON_FORCED);
        }
    }
    if plan.only_empty {
        return None;
    }
    let roots: Vec<Option<&Word>> = if plan.roots.is_empty() { vec![None] } else { plan.roots.iter().map(|&i| Some(&args[i])).collect() };
    for word in roots {
        let value = match word {
            Some(w) => match literal_word(w, st) {
                Some(v) => v,
                None => {
                    let Some(glob) = glob_target(w) else { return Some(REASON_UNRESOLVED) };
                    if !glob_allowed(&glob, cwd, st.scope, &moves) {
                        return Some(REASON_FORCED);
                    }
                    continue;
                }
            },
            None => ".".to_string(),
        };
        if is_root_or_home(&value, cwd) {
            return Some(REASON_ROOT);
        }
        // `.` is where the shell is, through a link if it went in by one.
        let follow = plan.follow || value == "." || follows_last(&value);
        if !target_followed(&value, cwd, st.scope, &moves, follow) {
            return Some(REASON_FORCED);
        }
    }
    None
}

/// `find … -exec git|mv|ln`: judged as the command it runs, `{}` standing for anything under the starting folders.
pub fn judge_find_runs(args: &[Word], st: &St, cwd: Option<&str>) -> Reason {
    let values: Vec<Option<String>> = args.iter().map(|w| literal_word(w, st)).collect();
    let texts: Vec<&str> = args.iter().map(|w| w.text.as_str()).collect();
    let plan = crate::find_guard::read(&values, &texts);
    for &(at, end) in &plan.runs {
        let name = basename(values[at].as_deref().unwrap_or(""));
        let words = &values[at + 1..end];
        let from = if plan.execdir { None } else { cwd };
        // Where the found things land, whatever their names: the destination of a move fed by others.
        let named: Vec<Option<String>> = words.iter().zip(&args[at + 1..end]).map(|(v, w)| v.clone().or_else(|| partial_word(w, st))).collect();
        let found = if (name == "mv" || name == "ln") && words.iter().any(|w| w.as_deref() == Some("{}")) { moves_of(name, &named, from, true) } else { Vec::new() };
        if found.first().is_none_or(|m| basename(&m.dest) == "{}") {
            if let Some(v) = judge_effects(name, &args[at + 1..end], st, from, false) {
                return Some(v);
            }
            continue;
        }
        let roots: Vec<Option<usize>> = if plan.roots.is_empty() { vec![None] } else { plan.roots.iter().map(|&i| Some(i)).collect() };
        for index in roots {
            let root = match index {
                None => Some(".".to_string()),
                Some(i) => values[i].clone().or_else(|| glob_target(&args[i]).map(|g| format!("{}/{}*", g.dir, g.prefix))),
            };
            let src = root.and_then(|r| absolute_target(&r, cwd));
            st.moves.borrow_mut().extend(found.iter().map(|m| Move { src: src.clone(), ..m.clone() }));
        }
    }
    None
}
