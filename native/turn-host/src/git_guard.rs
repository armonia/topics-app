//! `git-guard.ts`: git invocations that drop uncommitted or untracked work,
//! read from their arguments. A word that is not literal is none.

const GLOBAL_VALUE_OPTIONS: &[&str] = &["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"];
const WHOLE_TREE: &[&str] = &[".", "./", ":/", ":/.", "*", ":(top)"];

struct Args<'a> {
    longs: Vec<&'a str>,
    shorts: String,
    operands: Vec<&'a str>,
    dashes: bool,
}

fn read_args<'a>(values: &'a [Option<String>], valued: &[&str]) -> Args<'a> {
    let mut out = Args { longs: Vec::new(), shorts: String::new(), operands: Vec::new(), dashes: false };
    let mut i = 0;
    while i < values.len() {
        let at = i;
        i += 1;
        let Some(v) = values[at].as_deref() else { continue };
        if !out.dashes && v == "--" {
            out.dashes = true;
            continue;
        }
        if !out.dashes && v.starts_with("--") {
            out.longs.push(v[2..].split('=').next().unwrap_or(""));
        } else if !out.dashes && v.len() > 1 && v.starts_with('-') {
            out.shorts.push_str(&v[1..]);
        } else {
            out.operands.push(v);
            continue;
        }
        if valued.contains(&v) {
            i += 1;
        }
    }
    out
}

/// git accepts any unambiguous prefix of a long option.
fn has_long(args: &Args, name: &str, min: usize) -> bool {
    args.longs.iter().any(|l| l.len() >= min && name.starts_with(l))
}

fn verb_index(values: &[Option<String>]) -> Option<usize> {
    let mut i = 0;
    while i < values.len() {
        let v = values[i].as_deref()?;
        if !v.starts_with('-') {
            return Some(i);
        }
        i += if GLOBAL_VALUE_OPTIONS.contains(&v) { 2 } else { 1 };
    }
    None
}

/// The folders a `git` names with `-C`, in order; `None` when one is not literal.
pub fn named_folders(values: &[Option<String>]) -> Option<Vec<&str>> {
    let mut folders = Vec::new();
    let mut i = 0;
    while let Some(v) = values.get(i) {
        let v = v.as_deref()?;
        if !v.starts_with('-') {
            break;
        }
        if v == "-C" {
            folders.push(values.get(i + 1)?.as_deref()?);
        }
        i += if GLOBAL_VALUE_OPTIONS.contains(&v) { 2 } else { 1 };
    }
    Some(folders)
}

/// `gitRefusal`: the operation `git <values...>` would lose work with.
pub fn refusal(values: &[Option<String>]) -> Option<&'static str> {
    let at = verb_index(values)?;
    let rest = &values[at + 1..];
    match values[at].as_deref()? {
        "clean" => {
            let args = read_args(rest, &["-e", "--exclude"]);
            let forced = args.shorts.contains('f') || has_long(&args, "force", 1);
            let dry = args.shorts.contains('n') || has_long(&args, "dry-run", 2);
            (forced && !dry).then_some("git clean -f")
        }
        "reset" => has_long(&read_args(rest, &[]), "hard", 2).then_some("git reset --hard"),
        "checkout" => {
            let args = read_args(rest, &["-b", "-B", "--orphan"]);
            if args.operands.iter().any(|o| WHOLE_TREE.contains(o)) {
                return Some("git checkout -- .");
            }
            (!args.dashes && (args.shorts.contains('f') || has_long(&args, "force", 1))).then_some("git checkout -f")
        }
        "switch" => {
            let args = read_args(rest, &["-c", "-C", "--create", "--force-create", "--orphan"]);
            (args.shorts.contains('f') || has_long(&args, "force", 5) || has_long(&args, "discard-changes", 2)).then_some("git switch --force")
        }
        "restore" => {
            let args = read_args(rest, &["-s", "--source"]);
            let index_only = (args.shorts.contains('S') || has_long(&args, "staged", 2)) && !(args.shorts.contains('W') || has_long(&args, "worktree", 1));
            (!index_only && args.operands.iter().any(|o| WHOLE_TREE.contains(o))).then_some("git restore .")
        }
        "stash" => match read_args(rest, &[]).operands.first() {
            Some(&"clear") => Some("git stash clear"),
            Some(&"drop") => Some("git stash drop"),
            _ => None,
        },
        _ => None,
    }
}

/// `gitWorktreePath`: the folder `git worktree add` creates, as written.
pub fn worktree_path(values: &[Option<String>]) -> Option<String> {
    let at = verb_index(values)?;
    let word = |k: usize| values.get(k).and_then(|v| v.as_deref());
    if word(at) != Some("worktree") || word(at + 1) != Some("add") {
        return None;
    }
    read_args(&values[at + 2..], &["-b", "-B", "--reason"]).operands.first().map(|s| s.to_string())
}
