//! `server/lib/shell-read-only.ts`: shell lines the reviewer lets through without
//! asking the model. Pure reads from a CLOSED list of commands, each with its
//! CLOSED list of options; anything else goes to the model. Tests and checks are
//! not here: they run code.

use regex::Regex;

use super::read_paths::{below, names_secret, opens_own_path, real_path, resolve};
use super::shell_line::{line_commands, LineCommand};

#[derive(Debug, Clone, Copy)]
pub struct Place<'a> {
    /// The agent's folder, as the server knows it.
    pub folder: Option<&'a str>,
    /// The shell is known to be in it.
    pub located: bool,
    /// The command reads what the one before it in the pipe writes.
    pub fed: bool,
}

type Operands = fn(&[&str], Place) -> bool;

struct Reader {
    /// The options that may be written, each word on its own (an anchored body).
    option: &'static str,
    /// Options whose value is the next word, and what that value must match.
    valued: &'static [(&'static str, &'static str)],
    operands: Operands,
}

const NONE: Reader = Reader { option: "", valued: &[], operands: |_, _| false };

fn whole(body: &str, word: &str) -> bool {
    !body.is_empty() && Regex::new(&format!("^({body})$")).is_ok_and(|re| re.is_match(word))
}

/// The value of one `valued` option.
fn value_ok(pattern: &str, value: &str) -> bool {
    match pattern {
        // A `--jq` filter can print the environment, tokens included.
        JQ => !value.to_lowercase().contains("env"),
        _ => whole(pattern, value),
    }
}

/// The operands left once every option is on the reader's list, or `None`.
fn operands_of<'a>(args: &[&'a str], option: &str, valued: &[(&str, &str)]) -> Option<Vec<&'a str>> {
    let mut operands = Vec::new();
    let mut i = 0;
    while let Some(&word) = args.get(i) {
        if word == "--" {
            operands.extend_from_slice(&args[i + 1..]);
            break;
        }
        if !word.starts_with('-') {
            operands.push(word);
        } else if let Some((_, pattern)) = valued.iter().find(|(name, _)| *name == word) {
            i += 1;
            if !value_ok(pattern, args.get(i).copied().unwrap_or("")) {
                return None;
            }
        } else if !option_ok(option, word) {
            return None;
        }
        i += 1;
    }
    Some(operands)
}

fn option_ok(body: &str, word: &str) -> bool {
    // `%G…`, also with a modifier (`%+GK`), runs the configured gpg program.
    if let Some(format) = word.strip_prefix("--format=").or_else(|| word.strip_prefix("--pretty=")) {
        return body.contains("--(format|pretty)=") && !Regex::new(r"%[-+ ]?G").map_or(true, |re| re.is_match(format)) && !format.contains('\n');
    }
    whole(&body.replace("|--(format|pretty)=", "").replace("--(format|pretty)=|", ""), word)
}

fn opens(word: &str, place: Place, only_files: bool) -> bool {
    if word.contains(['*', '?', '[']) || !(word.starts_with('/') || (place.located && place.folder.is_some())) {
        return false;
    }
    opens_own_path(&resolve(place.folder.unwrap_or("/"), word), place.folder, only_files)
}

/// Named files, or the pipe when there is none.
fn files(operands: &[&str], place: Place) -> bool {
    if operands.is_empty() {
        place.fed
    } else {
        operands.iter().all(|o| opens(o, place, true))
    }
}

fn search(operands: &[&str], place: Place) -> bool {
    operands.split_first().is_some_and(|(_, named)| files(named, place))
}

/// Revisions and paths of the repository the agent's folder belongs to: nothing
/// outside it, no secret, no pathspec magic.
fn in_repository(operands: &[&str], place: Place) -> bool {
    let Some(root) = place.folder.and_then(real_path) else { return false };
    operands.iter().all(|operand| {
        !operand.starts_with(':')
            && !operand.contains(['*', '?', '['])
            && operand.split(':').all(|piece| {
                let path = resolve(&root, piece);
                let real = real_path(&path).unwrap_or_else(|| path.clone());
                !names_secret(below(&path, &root).unwrap_or(piece)) && below(&path, &root).is_some() && below(&real, &root).is_some()
            })
    })
}

fn listed(operands: &[&str], place: Place) -> bool {
    if operands.is_empty() {
        place.located
    } else {
        operands.iter().all(|word| opens(word, place, false))
    }
}

fn stated(operands: &[&str], place: Place) -> bool {
    !operands.is_empty() && operands.iter().all(|word| opens(word, place, false))
}

/// `-n` first and one print script: any other sed script can write files and run commands.
fn sed(operands: &[&str], place: Place) -> bool {
    // No backslash and no bracket: `\/` or `[/]` would move the end of the pattern.
    const BY_LINE: &str = r"([0-9]+|\$)(,([0-9]+|\$))?p(;([0-9]+|\$)(,([0-9]+|\$))?p)*";
    const BY_MATCH: &str = r"/[^/\\\[\n]*/(,/[^/\\\[\n]*/)?p";
    operands.split_first().is_some_and(|(script, named)| (whole(BY_LINE, script) || whole(BY_MATCH, script)) && files(named, place))
}

const COUNT: &str = "[0-9]+";
const JQ: &str = "jq";
const DIFF: &str = "--stat|--shortstat|--numstat|--name-only|--name-status|--summary|--check|--no-color|--no-ext-diff|--no-textconv|--diff-filter=[A-Za-z]+|-U[0-9]+|--unified=[0-9]+|-w|-b|-M";
const SEARCH_CONTEXT: &[(&str, &str)] = &[("-A", COUNT), ("-B", COUNT), ("-C", COUNT), ("-m", COUNT)];
const GH_VALUES: &[(&str, &str)] = &[
    ("--json", r"[A-Za-z0-9_,]+"),
    ("--jq", JQ),
    ("-q", JQ),
    ("--state", r"[A-Za-z0-9_]+"),
    ("--limit", COUNT),
    ("-L", COUNT),
    ("--head", r"[A-Za-z0-9_./-]+"),
    ("--base", r"[A-Za-z0-9_./-]+"),
    ("--author", r"@?[A-Za-z0-9_-]+"),
];

/// The git verbs that read, with their options.
fn git_reader(verb: &str) -> Option<(String, &'static [(&'static str, &'static str)], Operands)> {
    const FORMAT: &str = "--(format|pretty)=";
    let repo: Operands = in_repository;
    Some(match verb {
        "status" => (r"-s|-b|-sb|--short|--branch|--porcelain(=v[12])?|-uno|-unormal|-uall|--untracked-files=(no|normal|all)".into(), &[], repo),
        "diff" => (format!("{DIFF}|--cached|--staged|--quiet|--exit-code"), &[], repo),
        // Without `-p` and `--all`: together they print every file the repository ever held.
        "log" => (
            format!("{FORMAT}|--oneline|-[0-9]+|-n[0-9]+|--stat|--shortstat|--numstat|--name-only|--name-status|--no-merges|--merges|--first-parent|--graph|--decorate|--no-decorate|--reverse|--abbrev-commit|--(since|until|author|grep|date)=.*|--no-color"),
            &[("-n", COUNT)],
            repo,
        ),
        "show" => (format!("{FORMAT}|{DIFF}|--oneline|-s|--no-patch"), &[], repo),
        "rev-parse" => (r"--short(=[0-9]+)?|--abbrev-ref|--symbolic-full-name|--show-toplevel|--verify|-q|--quiet|--git-dir|--git-common-dir".into(), &[], repo),
        "ls-files" => ("-c|-m|-d|-o|-s|--cached|--modified|--deleted|--others|--stage|--exclude-standard|--error-unmatch".into(), &[], repo),
        "merge-base" => ("--is-ancestor|--all|--fork-point".into(), &[], repo),
        // The operands of `--list` are patterns on branch names: they open nothing.
        "branch" => (format!("--list|-a|-r|-v|-vv|--all|--remotes|--verbose|--(sort|contains|merged|no-merged)=.*|{FORMAT}"), &[], |_, _| true),
        _ => return None,
    })
}

fn plain_reader(name: &str) -> Option<Reader> {
    Some(match name {
        "cat" => Reader { option: "-[nbsevt]+", operands: files, ..NONE },
        "head" => Reader { option: "-([0-9]+|[nc][0-9]+|q|v)", valued: &[("-n", COUNT), ("-c", COUNT)], operands: files },
        "tail" => Reader { option: "-([0-9]+|[nc][+-]?[0-9]+|q|v)", valued: &[("-n", "[+-]?[0-9]+"), ("-c", "[+-]?[0-9]+")], operands: files },
        "wc" => Reader { option: "-[lwcm]+", operands: files, ..NONE },
        "grep" => Reader { option: "-([nicvwxoHhslqEF]+|[ABCm][0-9]+)", valued: SEARCH_CONTEXT, operands: search },
        "rg" => Reader { option: "-([nNicvwxoHIlqFS]+|[ABCm][0-9]+)", valued: SEARCH_CONTEXT, operands: search },
        "ls" => Reader { option: "-[aAlhtrS1dFpis]+", operands: listed, ..NONE },
        "stat" => Reader { option: "-[xsL]+", valued: &[("-f", r"[%A-Za-z0-9_ :.-]+"), ("-c", r"[%A-Za-z0-9_ :.-]+")], operands: stated },
        "pwd" => Reader { operands: |o, _| o.is_empty(), ..NONE },
        // Without a leading `+` a word sets the clock.
        "date" => Reader { option: "-[uR]", operands: |o, _| o.iter().all(|w| w.starts_with('+')), ..NONE },
        _ => return None,
    })
}

pub fn is_read_only_command(command: &[String], place: Place) -> bool {
    let words: Vec<&str> = command.iter().map(String::as_str).collect();
    let Some((&name, args)) = words.split_first() else { return false };
    let run = |reader: &Reader, args: &[&str]| operands_of(args, reader.option, reader.valued).is_some_and(|o| (reader.operands)(&o, place));
    match name {
        "git" => {
            // Nothing but `--no-pager` may stand before the verb: `-c`, `-C` and `--git-dir` change what git runs.
            let args = if args.first() == Some(&"--no-pager") { &args[1..] } else { args };
            let Some((&verb, rest)) = args.split_first() else { return false };
            if !place.located || (verb == "branch" && !rest.contains(&"--list")) {
                return false;
            }
            let Some((option, valued, operands)) = git_reader(verb) else { return false };
            operands_of(rest, &option, valued).is_some_and(|o| operands(&o, place))
        }
        "gh" => {
            if !place.located || args.first() != Some(&"pr") || !matches!(args.get(1), Some(&("view" | "checks" | "list"))) {
                return false;
            }
            let reader = Reader { option: "", valued: GH_VALUES, operands: |o, _| o.iter().all(|w| whole(r"[A-Za-z0-9_./-]+", w)) };
            run(&reader, &args[2..])
        }
        "sed" => args.first() == Some(&"-n") && run(&Reader { operands: sed, ..NONE }, &args[1..]),
        _ => plain_reader(name).is_some_and(|reader| run(&reader, args)),
    }
}

/// `cd <the agent's folder>`: the path the server knows, or the real one, and no other.
fn enters_own_folder(command: &[String], folder: &str) -> bool {
    let plain = |path: &str| {
        let trimmed = path.trim_end_matches('/');
        if trimmed.is_empty() { path.to_string() } else { trimmed.to_string() }
    };
    let [cd, target] = command else { return false };
    let Some(real) = real_path(folder) else { return false };
    let target = plain(target);
    cd == "cd" && (target == plain(folder) || target == real) && real_path(&target).as_deref() == Some(real.as_str())
}

/// Whether the whole line is made of reads from the closed list, on paths the
/// agent may open. `starts_there`: a new shell, known to start in the agent's
/// folder; without it the line must say so with a `cd`.
pub fn is_read_only_shell(line: &str, agent_folder: Option<&str>, starts_there: bool) -> bool {
    let Some(commands) = line_commands(line) else { return false };
    let folder = agent_folder.filter(|f| f.starts_with('/'));
    // In a pipe a `cd` moves a shell of its own, and further on in the line it may not run at all.
    let enters = folder.is_some_and(|f| commands.first().is_some_and(|c| !c.piped && enters_own_folder(&c.words, f)));
    let located = enters || (starts_there && folder.is_some());
    commands
        .iter()
        .skip(usize::from(enters))
        .all(|LineCommand { words, fed, .. }| is_read_only_command(words, Place { folder, located, fed: *fed }))
}
