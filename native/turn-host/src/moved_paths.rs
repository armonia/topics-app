//! `moved-paths.ts`: where `ln -s` and `mv` put things earlier in the SAME
//! command, so a later delete there is judged on what it will really reach.

use crate::js_path::{basename, from_bash, inside, join, relative, resolve, resolve_abs};
use std::path::Path;

/// `MAX_MOVES`: a delete behind more moves than this is refused unread, since the cost doubles with every one.
pub const MAX_MOVES: usize = 12;

/// `dest` will lead to (`link`) or hold what is at `src` now; `src` is none when nobody can tell what.
#[derive(Clone)]
pub struct Move {
    pub dest: String,
    pub src: Option<String>,
    pub link: bool,
    /// A destination whose name is only partly known: what starts it, inside `dest`.
    pub prefix: Option<String>,
}

/// A name only partly known is written `dir/pre*`.
fn unnamed(path: &str) -> bool {
    basename(path).ends_with('*')
}

fn absolute(path: &str, from: Option<&str>) -> Option<String> {
    if path.starts_with('/') {
        Some(resolve_abs(&from_bash(path)))
    } else {
        from.map(|f| resolve(f, path))
    }
}

/// `movesOf`: the moves of one `mv` or `ln`; `values` are its words, none where not literal.
pub fn moves_of(name: &str, values: &[Option<String>], cwd: Option<&str>, fed: bool) -> Vec<Move> {
    let mut symbolic = false;
    let mut into: Option<Option<String>> = None;
    let mut over = false;
    let mut operands: Vec<Option<String>> = Vec::new();
    let mut i = 0;
    while i < values.len() {
        let word = values[i].as_deref();
        i += 1;
        let Some(v) = word.filter(|v| !over && v.len() >= 2 && v.starts_with('-')) else {
            operands.push(word.map(str::to_string));
            continue;
        };
        if v == "--" {
            over = true;
            continue;
        }
        if let Some(long) = v.strip_prefix("--") {
            let (option, value) = long.split_once('=').map_or((long, None), |(o, val)| (o, Some(val.to_string())));
            if "symbolic".starts_with(option) && option.len() > 1 {
                symbolic = true;
            }
            if "target-directory".starts_with(option) {
                into = Some(value.or_else(|| {
                    i += 1;
                    values.get(i - 1).cloned().flatten()
                }));
            }
            continue;
        }
        for (k, c) in v.char_indices().skip(1) {
            if c == 's' {
                symbolic = true;
            }
            if c == 'S' || c == 't' {
                let value = Some(v[k + 1..].to_string()).filter(|s| !s.is_empty()).or_else(|| {
                    i += 1;
                    values.get(i - 1).cloned().flatten()
                });
                if c == 't' {
                    into = Some(value);
                }
                break;
            }
        }
    }
    // A hard link removes nothing when it goes.
    if name == "ln" && !symbolic {
        return Vec::new();
    }
    let link = name == "ln";
    let had_into = into.is_some();
    // `ln -s target` alone makes the link in the current folder.
    let last = match into {
        Some(v) => v,
        None if link && operands.len() == 1 => Some(".".to_string()),
        None => operands.pop().flatten(),
    };
    let Some(last) = last else { return Vec::new() };
    let Some(target) = absolute(&last, cwd) else { return Vec::new() };
    let folder = |p: &str| Path::new(p).is_dir();
    let partial = unnamed(&target).then(|| basename(&target).trim_end_matches('*').to_string());
    let into_dir = if partial.is_some() { crate::js_path::dirname(&target) } else { target.clone() };
    let as_folder = partial.is_none() && (had_into || operands.len() > 1 || last.ends_with('/') || folder(&target));
    if fed {
        return vec![Move { dest: into_dir, src: None, link, prefix: partial }];
    }
    operands
        .into_iter()
        .map(|source| {
            let dest = match &source {
                Some(s) if as_folder && !unnamed(s) && folder(&into_dir) => join(&into_dir, &[basename(s)]),
                _ => into_dir.clone(),
            };
            // A relative link target is read from the folder that holds the link.
            let holder = crate::js_path::dirname(&dest);
            let src = source.filter(|s| !s.contains("{}")).and_then(|s| absolute(&s, if link { Some(&holder) } else { cwd }));
            Move { dest, src, link, prefix: partial.clone() }
        })
        .collect()
}

fn below(path: &str, folder: &str) -> bool {
    inside(path, folder) && !relative(folder, path).is_empty()
}

/// `reachedThrough`: the paths a delete of `abs` also reaches through `mv`.
pub fn reached_through(mv: &Move, abs: &str, follow: bool) -> Vec<Option<String>> {
    if let Some(prefix) = mv.prefix.as_deref().filter(|_| below(abs, &mv.dest)) {
        // What was moved is one entry of `dest`: only a path through a name it can have reaches it.
        let rel = relative(&mv.dest, abs);
        let (first, rest) = rel.split_once('/').unwrap_or((&rel, ""));
        if !first.starts_with(prefix) || (mv.link && rest.is_empty() && !follow) {
            return Vec::new();
        }
        return vec![mv.src.as_ref().map(|s| join(s, &[rest]))];
    }
    if below(abs, &mv.dest) || (abs == mv.dest && (!mv.link || follow)) {
        let rel = relative(&mv.dest, abs);
        return vec![mv.src.as_ref().map(|s| join(s, &[&rel]))];
    }
    // Removing a folder above a moved thing removes it; above a link it removes only the link.
    if !mv.link && below(&mv.dest, abs) {
        vec![mv.src.clone()]
    } else {
        Vec::new()
    }
}

pub fn missing(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_err()
}

/// `heldByMove`: whether an earlier link or move of the command already holds something at `path`.
pub fn held_by_move(path: &str, moves: &[Move]) -> bool {
    moves.len() > MAX_MOVES || moves.iter().enumerate().any(|(i, mv)| {
        reached_through(mv, path, true).iter().any(|src| {
            // An unknown name is looked for as its folder.
            let at = src.as_deref().map(|s| s.split('/').filter(|c| !c.ends_with('*')).collect::<Vec<_>>().join("/"));
            at.is_none_or(|s| !missing(Path::new(&s)) || held_by_move(&s, &moves[..i]))
        })
    })
}
