//! `live-checkout-branch-guard.ts`: an agent never moves the branch, the index or
//! the tree of a live checkout, a main working tree somebody else works or runs
//! from. A linked worktree has a HEAD and an index of its own: anything goes there.

use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;
use serde_json::{json, Value};

use crate::api::{git, run_git};

/// Runs git in a folder; `None` when it fails.
pub type GuardGit<'a> = &'a dyn Fn(&str, &[&str]) -> Option<String>;

fn ask_git(dir: &str, args: &[&str]) -> Option<String> {
    let out = run_git(Path::new(dir), args, Vec::new(), Duration::from_secs(5));
    out.ok().then_some(out.stdout)
}

/// The production checkout: the configured one (`TOPICS_LIVE_CHECKOUT`), or the
/// main working tree the server's own source sits in.
pub fn production_checkout_root(configured: Option<&str>, source_dir: &Path) -> Option<String> {
    if let Some(root) = configured.filter(|root| !root.is_empty()) {
        return Some(root.to_owned());
    }
    let out = git(source_dir, &["rev-parse", "--show-toplevel"]);
    out.ok().then(|| out.stdout.trim().to_owned())
}

/// Why a native `bash` must not run: it would change the checkout at `production_root`.
pub fn live_checkout_refusal(command: &str, cwd: &str, production_root: &str) -> Option<String> {
    evaluate_branch_change(command, cwd, Some(production_root), &ask_git)
}

/// The `PreToolUse` hook of a dispatched CLI session, from the JSON on its stdin:
/// `Some` is the refusal (print it, exit 2). An unreadable request is an error.
pub fn live_checkout_guard_hook(request: &str, process_dir: &str) -> Result<Option<String>, String> {
    let request: Value = serde_json::from_str(request).map_err(|error| error.to_string())?;
    let command = request["tool_input"]["command"].as_str().unwrap_or_default();
    let cwd = request["cwd"].as_str().unwrap_or(process_dir);
    Ok(evaluate_branch_change(command, cwd, None, &ask_git))
}

/// The `--settings` of a dispatched session; `command` runs [`live_checkout_guard_hook`].
pub fn live_checkout_guard_settings(command: &str) -> Value {
    json!({ "hooks": { "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": command }] }] } })
}

const SEPARATORS: [char; 2] = ['/', '\\'];

fn is_absolute(path: &str) -> bool {
    let rest = match path.as_bytes() {
        [drive, b':', ..] if drive.is_ascii_alphabetic() => &path[2..],
        _ => path,
    };
    rest.starts_with(SEPARATORS)
}

fn join(base: &str, tail: &str) -> String {
    if is_absolute(tail) { tail.to_owned() } else { format!("{}/{tail}", base.trim_end_matches(SEPARATORS)) }
}

/// `~/x` and `$HOME/x` must reach the live checkout as its absolute path does.
fn expand_home(path: &str) -> String {
    for name in ["${HOME}", "$HOME", "~"] {
        if let Some(rest) = path.strip_prefix(name).filter(|rest| rest.is_empty() || rest.starts_with(SEPARATORS)) {
            return format!("{}{rest}", std::env::var("HOME").unwrap_or_else(|_| "~".into()));
        }
    }
    path.to_owned()
}

fn normalize(path: &str) -> String {
    let mut out = Vec::new();
    for part in path.split(SEPARATORS) {
        match part {
            ".." => drop(out.pop()),
            "." | "" => {}
            part => out.push(part),
        }
    }
    format!("/{}", out.join("/"))
}

/// The folder as the kernel walks it: every link followed, `..` taken after it,
/// and the part that does not exist yet kept as written. On macOS `/tmp` and
/// `/var` are links into `/private`, and git prints what they point at.
fn resolved(path: &str) -> String {
    if cfg!(windows) {
        return normalize(path);
    }
    let mut real = PathBuf::new();
    for part in Path::new(path).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => drop(real.pop()),
            other => {
                real.push(other);
                if let Ok(target) = std::fs::canonicalize(&real) {
                    real = target;
                }
            }
        }
    }
    real.to_string_lossy().into_owned()
}

/// The root of the live checkout `dir` is in; `None` when it is not in one.
fn live_top(dir: &str, only_root: Option<&str>, git: GuardGit) -> Option<String> {
    let out = git(dir, &["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"])?;
    let mut lines = out.split('\n').map(str::trim);
    let (git_dir, common, top) = (lines.next()?, lines.next()?, lines.next().unwrap_or_default());
    if git_dir.is_empty() || git_dir != common {
        return None;
    }
    let wanted = only_root.filter(|root| !root.is_empty()).map(|root| root.trim_end_matches(SEPARATORS));
    // As written first: on Windows `resolved` only tidies the separators.
    wanted.is_none_or(|root| root == top || resolved(root) == resolved(top)).then(|| top.to_owned())
}

fn moves_head(sub: &str, rest: &[&str]) -> bool {
    if sub != "checkout" && sub != "switch" {
        return false;
    }
    let long = |arg: &str| arg == "--orphan" || arg == "--detach";
    let short = |arg: &str| arg.starts_with("-b") || arg.starts_with("-B") || arg.starts_with("-c") || arg.starts_with("-C");
    // File restores never move HEAD.
    if rest.contains(&"--") && !rest.iter().any(|arg| long(arg) || (arg.len() == 2 && short(arg))) {
        return false;
    }
    if rest.iter().any(|arg| matches!(*arg, "-p" | "--patch" | "--ours" | "--theirs" | "--merge")) {
        return false;
    }
    if rest.iter().any(|arg| long(arg) || short(arg) || *arg == "-d") {
        return true;
    }
    let positional: Vec<&str> = rest.iter().copied().filter(|arg| !arg.starts_with('-')).collect();
    // `git checkout .` restores the tree; anything else here names a ref.
    !(positional.is_empty() || sub == "checkout" && positional == ["."])
}

/// `scratch_index`: `GIT_INDEX_FILE` is set, so index-only commands are harmless.
fn rewrites_index_or_tree(sub: &str, rest: &[&str], scratch_index: bool, top: &str, dir: &str) -> bool {
    match sub {
        "read-tree" | "update-index" => !scratch_index,
        "checkout-index" => {
            // `--prefix=<dir>` may write outside the checkout.
            let prefix = rest.iter().enumerate().find_map(|(i, arg)| match arg.strip_prefix("--prefix")? {
                "" => Some(rest.get(i + 1).copied().unwrap_or_default()),
                value => value.strip_prefix('='),
            });
            let Some(prefix) = prefix.filter(|value| !value.is_empty() && !value.contains(['$', '`'])) else { return true };
            let target = resolved(&join(dir, &expand_home(prefix)));
            target.strip_prefix(&resolved(top)).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        }
        "rm" => true,
        "stash" => !matches!(rest.first(), Some(&("list" | "show"))),
        "clean" => {
            let dry = |arg: &&str| {
                *arg == "--dry-run" || arg.strip_prefix('-').is_some_and(|f| f.contains('n') && f.bytes().all(|b| b.is_ascii_alphabetic()))
            };
            !rest.iter().any(dry)
        }
        "reset" => {
            let paths_at = rest.iter().position(|arg| *arg == "--");
            let before = &rest[..paths_at.unwrap_or(rest.len())];
            if before.iter().any(|arg| matches!(*arg, "--hard" | "--soft" | "--keep" | "--merge")) {
                return true;
            }
            // A path list never moves HEAD; without it another positional names a commit.
            paths_at.is_none() && before.iter().any(|arg| !arg.starts_with('-') && !matches!(*arg, "HEAD" | "@"))
        }
        _ => false,
    }
}

/// The body of a heredoc is data for another program, never a command.
fn strip_heredocs(command: &str) -> String {
    static OPENER: LazyLock<Option<Regex>> =
        LazyLock::new(|| Regex::new(r#"<<(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z0-9_.-]+))"#).ok());
    let mut kept = Vec::new();
    let mut open: Option<(String, bool)> = None;
    for line in command.split('\n') {
        if let Some((delimiter, tabs)) = &open {
            let line = if *tabs { line.trim_start_matches('\t') } else { line };
            if line.strip_suffix('\r').unwrap_or(line) == delimiter {
                open = None;
            }
            continue;
        }
        kept.push(line);
        if let Some(found) = OPENER.as_ref().and_then(|opener| opener.captures(line)).filter(|_| !line.contains("<<<")) {
            let delimiter = (2..=4).find_map(|group| found.get(group));
            open = delimiter.map(|text| (text.as_str().to_owned(), &found[1] == "-"));
        }
    }
    kept.join("\n")
}

/// Words split on blanks, a quoted run kept whole and stripped of its quotes.
fn tokens(segment: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = segment.trim_start();
    while let Some(first) = rest.chars().next() {
        let quoted = matches!(first, '"' | '\'').then(|| rest[1..].find(first)).flatten();
        let end = quoted.map_or_else(|| rest.find(char::is_whitespace).unwrap_or(rest.len()), |at| at + 2);
        let word = &rest[..end];
        let bare = ['"', '\''].into_iter().find_map(|quote| word.strip_prefix(quote)?.strip_suffix(quote));
        out.push(bare.unwrap_or(word));
        rest = rest[end..].trim_start();
    }
    out
}

/// Why `command` must not run in `cwd`. With `only_root`, only the main working
/// tree at that path is live.
pub fn evaluate_branch_change(command: &str, cwd: &str, only_root: Option<&str>, git: GuardGit) -> Option<String> {
    let sets_index = |word: &&str| word.strip_prefix("GIT_INDEX_FILE=").is_some_and(|value| !value.is_empty());
    let mut dir = cwd.to_owned();
    // An `export` in an earlier segment covers the later ones.
    let mut exported_index = false;
    let command = strip_heredocs(command);
    for segment in command.split("&&").flat_map(|part| part.split([';', '|', '\n'])) {
        let words = tokens(segment);
        if let ["cd", target, ..] = words[..] {
            if !target.is_empty() {
                dir = join(&dir, &expand_home(target));
                continue;
            }
        }
        exported_index |= words.first() == Some(&"export") && words.iter().any(sets_index);
        // `x=$(git ...)` and a backtick put git in the same word as the opener.
        let Some(at) = words.iter().position(|w| *w == "git" || w.ends_with("(git") || w.ends_with("`git")) else { continue };
        let scratch_index = exported_index || words[..at].iter().any(sets_index);
        let mut place = dir.clone();
        let mut args = &words[at + 1..];
        while let Some(option) = args.first().filter(|word| word.starts_with('-')) {
            let value = args.get(1).filter(|value| !value.is_empty());
            let taken = match (*option, value) {
                ("-C", Some(folder)) => {
                    place = join(&place, &expand_home(folder));
                    2
                }
                ("-c", _) => 2,
                _ => 1,
            };
            args = args.get(taken..).unwrap_or_default();
        }
        let Some((sub, rest)) = args.split_first() else { continue };
        let moves = moves_head(sub, rest);
        if !moves && !matches!(*sub, "read-tree" | "update-index" | "checkout-index" | "rm" | "stash" | "clean" | "reset") {
            continue;
        }
        let Some(top) = live_top(&place, only_root, git) else { continue };
        if moves {
            return Some(
                "Refused: this is a live checkout, and a board agent never changes its branch. \
                 Work in your own worktree (the working directory you were started in) and commit there."
                    .to_owned(),
            );
        }
        if rewrites_index_or_tree(sub, rest, scratch_index, &top, &place) {
            return Some(format!(
                "Refused: `git {sub}` here would rewrite the index or the tree of a live checkout (the one the production server runs from). \
                 To read a file at a commit use `git show <sha>:<file>`; to inspect a merge use `git merge-tree --write-tree` and `git archive <tree> | tar -x -C <dir>`, which never touch the index; \
                 for a scratch index run `GIT_INDEX_FILE=$(mktemp) git read-tree ...`; or do the work in your own worktree. \
                 Plain `git reset` and `git reset -- <path>` stay allowed (they rebuild the index from HEAD)."
            ));
        }
    }
    None
}
