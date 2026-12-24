//! `shell-read-only.ts`: shell lines let through without asking the model, pure
//! reads from a CLOSED list of commands, each with a CLOSED list of options.
//! Anything not recognised goes to the model, never to a permission. A relative
//! path, and any command that reads the current folder, counts only after
//! `cd <the agent's folder>` as the first command of the line.

use super::line::line_commands;
use super::read_paths::{below, names_secret, opens_own_path};
use crate::guard::js::{self, re};

#[derive(Clone, Copy)]
struct Place<'a> {
    folder: Option<&'a str>,
    /// The shell is known to be in the folder.
    located: bool,
    /// The command reads what the one before it in the pipe writes.
    fed: bool,
}

type Check = fn(&str) -> bool;

struct Reader {
    /// The options that may be written, each word on its own.
    option: Check,
    /// Options whose value is the next word.
    valued: &'static [(&'static str, Check)],
    operands: fn(&[String], Place) -> bool,
}

fn no_option(_: &str) -> bool {
    false
}

fn count(v: &str) -> bool {
    re!(r"^[0-9]+$").is_match(v)
}

fn operands_of(args: &[String], reader: &Reader) -> Option<Vec<String>> {
    let mut operands = Vec::new();
    let mut words = args.iter();
    while let Some(word) = words.next() {
        if word == "--" {
            operands.extend(words.cloned());
            break;
        }
        if !word.starts_with('-') {
            operands.push(word.clone());
        } else if let Some((_, check)) = reader.valued.iter().find(|(name, _)| name == word) {
            if !check(words.next().map_or("", String::as_str)) {
                return None;
            }
        } else if !(reader.option)(word) {
            return None;
        }
    }
    Some(operands)
}

fn has_glob(word: &str) -> bool {
    word.contains(['*', '?', '['])
}

fn opens(word: &str, place: Place, only_files: bool) -> bool {
    if has_glob(word) || !(js::is_absolute(word) || (place.located && place.folder.is_some())) {
        return false;
    }
    opens_own_path(&js::resolve(&[place.folder.unwrap_or("/"), word]), place.folder, only_files)
}

/// Named files, or the pipe when there is none.
fn files(operands: &[String], place: Place) -> bool {
    if operands.is_empty() {
        place.fed
    } else {
        operands.iter().all(|o| opens(o, place, true))
    }
}

fn search(operands: &[String], place: Place) -> bool {
    operands.split_first().is_some_and(|(_, named)| files(named, place))
}

fn paths(operands: &[String], place: Place) -> bool {
    !operands.is_empty() && operands.iter().all(|w| opens(w, place, false))
}

/// Revisions and paths of the repository of the agent's folder: nothing outside it, no secret, no pathspec magic.
fn in_repository(operands: &[String], place: Place) -> bool {
    let Some(root) = place.folder.and_then(js::realpath) else { return false };
    operands.iter().all(|operand| {
        !operand.starts_with(':')
            && !has_glob(operand)
            && operand.split(':').all(|piece| {
                let path = js::resolve(&[&root, piece]);
                let real = js::realpath(&path);
                !names_secret(below(&path, &root).unwrap_or(piece)) && below(&path, &root).is_some() && below(real.as_deref().unwrap_or(&path), &root).is_some()
            })
    })
}

/// `--format=` / `--pretty=`: `%G…`, also with a modifier, runs the configured gpg program.
fn format_option(word: &str) -> bool {
    ["--format=", "--pretty="].iter().any(|p| word.strip_prefix(p).is_some_and(|v| !v.contains(['\n', '\r', '\u{2028}', '\u{2029}']) && !re!(r"%[-+ ]?G").is_match(v)))
}

macro_rules! diff_options {
    () => {
        r"--stat|--shortstat|--numstat|--name-only|--name-status|--summary|--check|--no-color|--no-ext-diff|--no-textconv|--diff-filter=[A-Za-z]+|-U[0-9]+|--unified=[0-9]+|-w|-b|-M"
    };
}

fn status_option(w: &str) -> bool {
    re!(r"^(-s|-b|-sb|--short|--branch|--porcelain(=v[12])?|-uno|-unormal|-uall|--untracked-files=(no|normal|all))$").is_match(w)
}
fn diff_option(w: &str) -> bool {
    re!(concat!("^(", diff_options!(), "|--cached|--staged|--quiet|--exit-code)$")).is_match(w)
}
/// Without `-p` and `--all`: together they print every file the repository ever held.
fn log_option(w: &str) -> bool {
    format_option(w)
        || re!(r"^(--oneline|-[0-9]+|-n[0-9]+|--stat|--shortstat|--numstat|--name-only|--name-status|--no-merges|--merges|--first-parent|--graph|--decorate|--no-decorate|--reverse|--abbrev-commit|--(since|until|author|grep|date)=.*|--no-color)$").is_match(w)
}
fn show_option(w: &str) -> bool {
    format_option(w) || re!(concat!("^(", diff_options!(), "|--oneline|-s|--no-patch)$")).is_match(w)
}
fn rev_parse_option(w: &str) -> bool {
    re!(r"^(--short(=[0-9]+)?|--abbrev-ref|--symbolic-full-name|--show-toplevel|--verify|-q|--quiet|--git-dir|--git-common-dir)$").is_match(w)
}
fn ls_files_option(w: &str) -> bool {
    re!(r"^(-c|-m|-d|-o|-s|--cached|--modified|--deleted|--others|--stage|--exclude-standard|--error-unmatch)$").is_match(w)
}
fn merge_base_option(w: &str) -> bool {
    re!(r"^(--is-ancestor|--all|--fork-point)$").is_match(w)
}
fn branch_option(w: &str) -> bool {
    format_option(w) || re!(r"^(--list|-a|-r|-v|-vv|--all|--remotes|--verbose|--(sort|contains|merged|no-merged)=.*)$").is_match(w)
}

fn git_reader(verb: &str) -> Option<Reader> {
    let repo = |option: Check, valued: &'static [(&'static str, Check)]| Some(Reader { option, valued, operands: in_repository });
    match verb {
        "status" => repo(status_option, &[]),
        "diff" => repo(diff_option, &[]),
        "log" => repo(log_option, &[("-n", count)]),
        "show" => repo(show_option, &[]),
        "rev-parse" => repo(rev_parse_option, &[]),
        "ls-files" => repo(ls_files_option, &[]),
        "merge-base" => repo(merge_base_option, &[]),
        // The operands of `--list` are patterns on branch names: they open nothing.
        "branch" => Some(Reader { option: branch_option, valued: &[], operands: |_, _| true }),
        _ => None,
    }
}

const SEARCH_CONTEXT: &[(&str, Check)] = &[("-A", count), ("-B", count), ("-C", count), ("-m", count)];

fn simple_word(v: &str) -> bool {
    re!(r"^[A-Za-z0-9_./-]+$").is_match(v)
}
/// A `--jq` filter can print the environment, tokens included.
fn jq(v: &str) -> bool {
    !v.to_ascii_lowercase().contains("env")
}
const GH_VALUES: &[(&str, Check)] = &[
    ("--json", |v| re!(r"^[A-Za-z0-9_,]+$").is_match(v)),
    ("--jq", jq),
    ("-q", jq),
    ("--state", |v| re!(r"^[A-Za-z0-9_]+$").is_match(v)),
    ("--limit", count),
    ("-L", count),
    ("--head", simple_word),
    ("--base", simple_word),
    ("--author", |v| re!(r"^@?[A-Za-z0-9_-]+$").is_match(v)),
];

fn plain_reader(name: &str) -> Option<Reader> {
    let reader = |option: Check, valued: &'static [(&'static str, Check)], operands: fn(&[String], Place) -> bool| Some(Reader { option, valued, operands });
    match name {
        "cat" => reader(|w| re!(r"^-[nbsevt]+$").is_match(w), &[], files),
        "head" => reader(|w| re!(r"^-([0-9]+|[nc][0-9]+|q|v)$").is_match(w), &[("-n", count), ("-c", count)], files),
        "tail" => reader(
            |w| re!(r"^-([0-9]+|[nc][+-]?[0-9]+|q|v)$").is_match(w),
            &[("-n", |v| re!(r"^[+-]?[0-9]+$").is_match(v)), ("-c", |v| re!(r"^[+-]?[0-9]+$").is_match(v))],
            files,
        ),
        "wc" => reader(|w| re!(r"^-[lwcm]+$").is_match(w), &[], files),
        "grep" => reader(|w| re!(r"^-([nicvwxoHhslqEF]+|[ABCm][0-9]+)$").is_match(w), SEARCH_CONTEXT, search),
        "rg" => reader(|w| re!(r"^-([nNicvwxoHIlqFS]+|[ABCm][0-9]+)$").is_match(w), SEARCH_CONTEXT, search),
        "ls" => reader(|w| re!(r"^-[aAlhtrS1dFpis]+$").is_match(w), &[], |o, place| if o.is_empty() { place.located } else { o.iter().all(|w| opens(w, place, false)) }),
        "stat" => reader(
            |w| re!(r"^-[xsL]+$").is_match(w),
            &[("-f", |v| re!(r"^[%A-Za-z0-9_ :.-]+$").is_match(v)), ("-c", |v| re!(r"^[%A-Za-z0-9_ :.-]+$").is_match(v))],
            paths,
        ),
        "pwd" => reader(no_option, &[], |o, _| o.is_empty()),
        // Without a leading `+` a word sets the clock.
        "date" => reader(|w| re!(r"^-[uR]$").is_match(w), &[], |o, _| o.iter().all(|w| w.starts_with('+'))),
        _ => None,
    }
}

/// `-n` first and one print script: any other sed script can write files and run commands.
fn sed_operands(operands: &[String], place: Place) -> bool {
    let Some((script, named)) = operands.split_first() else { return false };
    let by_line = re!(r"^([0-9]+|\$)(,([0-9]+|\$))?p(;([0-9]+|\$)(,([0-9]+|\$))?p)*$");
    // No backslash and no bracket: `\/` or `[/]` would move the end of the pattern.
    let by_match = re!(r"^/[^/\\\[\n]*/(,/[^/\\\[\n]*/)?p$");
    (by_line.is_match(script) || by_match.is_match(script)) && files(named, place)
}

fn reader_for(command: &[String], located: bool) -> Option<(Reader, &[String])> {
    let (name, args) = command.split_first()?;
    let first = args.first().map(String::as_str);
    match name.as_str() {
        "git" => {
            // Nothing but `--no-pager` may stand before the verb: `-c`, `-C` and `--git-dir` change what git runs.
            let args = if first == Some("--no-pager") { args.get(1..).unwrap_or(&[]) } else { args };
            let (verb, rest) = args.split_first()?;
            if !located || (verb == "branch" && !rest.iter().any(|a| a == "--list")) {
                return None;
            }
            Some((git_reader(verb)?, rest))
        }
        "gh" => {
            if !located || first != Some("pr") || !matches!(args.get(1).map(String::as_str), Some("view" | "checks" | "list")) {
                return None;
            }
            let reader = Reader { option: no_option, valued: GH_VALUES, operands: |o, _| o.iter().all(|w| simple_word(w)) };
            Some((reader, args.get(2..).unwrap_or(&[])))
        }
        "sed" => (first == Some("-n")).then(|| (Reader { option: no_option, valued: &[], operands: sed_operands }, args.get(1..).unwrap_or(&[]))),
        other => Some((plain_reader(other)?, args)),
    }
}

fn is_read_only_command(command: &[String], place: Place) -> bool {
    let Some((reader, args)) = reader_for(command, place.located) else { return false };
    operands_of(args, &reader).is_some_and(|operands| (reader.operands)(&operands, place))
}

/// `words` as a companion of a leased push, run in `folder`.
pub fn is_read_only_in(words: &[String], folder: &str) -> bool {
    is_read_only_command(words, Place { folder: Some(folder), located: true, fed: true })
}

/// `cd <the agent's folder>`: the path the server knows, or the real one, and no other.
fn enters_own_folder(command: &[String], folder: &str) -> bool {
    let real = js::realpath(folder);
    let plain = |path: &str| if path.len() > 1 { path.trim_end_matches('/').to_string() } else { path.to_string() };
    let [cd, target] = command else { return false };
    let target = plain(target);
    cd == "cd" && real.is_some() && (target == plain(folder) || Some(&target) == real.as_ref()) && js::realpath(&target) == real
}

/// Whether the whole line is made of reads from the closed list, on paths the
/// agent may open. `starts_there`: a new shell, known to start in the folder.
pub fn is_read_only_shell(line: &str, agent_folder: Option<&str>, starts_there: bool) -> bool {
    let Some(commands) = line_commands(line) else { return false };
    let folder = agent_folder.filter(|f| js::is_absolute(f));
    // In a pipe a `cd` moves a shell of its own, and further on it may not run at all.
    let enters = folder.is_some_and(|f| commands.first().is_some_and(|c| !c.piped && enters_own_folder(&c.words, f)));
    let located = enters || (starts_there && folder.is_some());
    commands.iter().skip(usize::from(enters)).all(|c| is_read_only_command(&c.words, Place { folder, located, fed: c.fed }))
}
