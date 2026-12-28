//! `server/lib/shell-read-only.ts`: shell lines the permission reviewer lets
//! through without asking the model. Pure reads, from a closed list of
//! commands, each with its closed list of options; anything else goes to the
//! model, so a missing case costs a few seconds, never a permission.
//!
//! The path helpers are those of `server/lib/read-paths.ts` this file needs.

use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;

use super::shell_line::line_commands;
use super::topics_secret_path::is_topics_secret_path;

fn re(source: &str) -> Regex {
    Regex::new(source).unwrap_or_else(|_| unreachable!("a fixed pattern"))
}

macro_rules! patterns {
    ($($name:ident = $source:expr;)*) => { $(static $name: LazyLock<Regex> = LazyLock::new(|| re($source));)* };
}

patterns! {
    SECRET_NAME = r"(?i)\.env|\.key|\.tfvars|kubeconfig|key.*\.json$|service[-_.]?account.*\.json$|token|secret|credential|passw|keychain|^\.(ssh|aws|gnupg|netrc|npmrc|pypirc|pgpass|docker|kube|dev\.vars|git|claude\.json)$|^id_(rsa|dsa|ecdsa|ed25519)|\.(pem|p8|p12|pfx|jks|asc|keystore|ovpn)|^auth\.json|^hosts\.yml$|^rclone\.conf$|_history$";
    // `%G…`, also with a modifier (`%+GK`), runs the configured gpg program.
    GPG_FORMAT = r"%[-+ ]?G";
    COUNT = r"^\d+$";
    SIGNED = r"^[+-]?\d+$";
    PRINT_BY_LINE = r"^(\d+|\$)(,(\d+|\$))?p(;(\d+|\$)(,(\d+|\$))?p)*$";
    // No backslash and no bracket: `\/` or `[/]` would move the end of the pattern.
    PRINT_BY_MATCH = r"^/[^/\\\[\n]*/(,/[^/\\\[\n]*/)?p$";
    STATUS = r"^(-s|-b|-sb|--short|--branch|--porcelain(=v[12])?|-uno|-unormal|-uall|--untracked-files=(no|normal|all))$";
    DIFF = r"^(--stat|--shortstat|--numstat|--name-only|--name-status|--summary|--check|--no-color|--no-ext-diff|--no-textconv|--diff-filter=[A-Za-z]+|-U\d+|--unified=\d+|-w|-b|-M|--cached|--staged|--quiet|--exit-code)$";
    LOG = r"^(--oneline|-\d+|-n\d+|--stat|--shortstat|--numstat|--name-only|--name-status|--no-merges|--merges|--first-parent|--graph|--decorate|--no-decorate|--reverse|--abbrev-commit|--(since|until|author|grep|date)=.*|--no-color)$";
    SHOW = r"^(--stat|--shortstat|--numstat|--name-only|--name-status|--summary|--check|--no-color|--no-ext-diff|--no-textconv|--diff-filter=[A-Za-z]+|-U\d+|--unified=\d+|-w|-b|-M|--oneline|-s|--no-patch)$";
    REV_PARSE = r"^(--short(=\d+)?|--abbrev-ref|--symbolic-full-name|--show-toplevel|--verify|-q|--quiet|--git-dir|--git-common-dir)$";
    LS_FILES = r"^(-c|-m|-d|-o|-s|--cached|--modified|--deleted|--others|--stage|--exclude-standard|--error-unmatch)$";
    MERGE_BASE = r"^(--is-ancestor|--all|--fork-point)$";
    BRANCH = r"^(--list|-a|-r|-v|-vv|--all|--remotes|--verbose|--(sort|contains|merged|no-merged)=.*)$";
    JSON_FIELDS = r"^[\w,]+$";
    WORD = r"^\w+$";
    REF = r"^[\w./-]+$";
    AUTHOR = r"^@?[\w-]+$";
    CAT = r"^-[nbsevt]+$";
    HEAD = r"^-(\d+|[nc]\d+|q|v)$";
    TAIL = r"^-(\d+|[nc][+-]?\d+|q|v)$";
    WC = r"^-[lwcm]+$";
    GREP = r"^-([nicvwxoHhslqEF]+|[ABCm]\d+)$";
    RG = r"^-([nNicvwxoHIlqFS]+|[ABCm]\d+)$";
    LS = r"^-[aAlhtrS1dFpis]+$";
    STAT = r"^-[xsL]+$";
    STAT_FORMAT = r"^[%\w :.-]+$";
    DATE = r"^-[uR]$";
}

struct Place<'a> {
    /// The agent's folder, as the server knows it.
    folder: Option<&'a str>,
    /// The shell is known to be in it.
    located: bool,
    /// The command reads what the one before it in the pipe writes.
    fed: bool,
}

/// An option written on its own word, or one whose value is the next word.
type Option_ = fn(&str) -> bool;
type Valued = fn(&str) -> Option<fn(&str) -> bool>;

/// The operands left once every option is on the reader's list, or `None`.
fn operands_of<'a>(args: &'a [String], option: Option_, valued: Valued) -> Option<Vec<&'a str>> {
    let mut operands = Vec::new();
    let mut i = 0;
    while let Some(word) = args.get(i).map(String::as_str) {
        if word == "--" {
            operands.extend(args[i + 1..].iter().map(String::as_str));
            return Some(operands);
        }
        if !word.starts_with('-') {
            operands.push(word);
        } else if let Some(accepts) = valued(word) {
            i += 1;
            if !accepts(args.get(i).map_or("", String::as_str)) {
                return None;
            }
        } else if !option(word) {
            return None;
        }
        i += 1;
    }
    Some(operands)
}

fn real_path(path: &Path) -> Option<PathBuf> {
    std::fs::canonicalize(path).ok()
}

/// `path` below `root` (empty for the root itself), or `None` when it lies elsewhere.
fn below(path: &Path, root: &Path) -> Option<PathBuf> {
    path.strip_prefix(root).ok().map(Path::to_path_buf)
}

/// Whether a component of the path says it holds a secret.
pub fn names_secret(path: &Path) -> bool {
    path.to_string_lossy().split(['\\', '/']).any(|name| SECRET_NAME.is_match(name))
}

/// `path.resolve(base, word)`: lexical, `..` included.
fn resolve(base: &str, word: &str) -> PathBuf {
    let mut out = PathBuf::new();
    for part in Path::new(base).join(word).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// Whether an existing path really lies in the agent's folder or in /tmp, with no secret in its name.
fn opens_own_path(path: &Path, agent_folder: Option<&str>, only_files: bool) -> bool {
    let Some(real) = real_path(path) else { return false };
    let places: Vec<(PathBuf, Option<PathBuf>)> =
        agent_folder.into_iter().chain(["/tmp"]).map(|p| (PathBuf::from(p), real_path(Path::new(p)))).collect();
    let Some(inside) = places.iter().find_map(|(_, r)| r.as_ref().and_then(|r| below(&real, r))) else { return false };
    let written = places
        .iter()
        .find_map(|(w, r)| below(path, w).or_else(|| below(path, r.as_ref().unwrap_or(w))))
        .unwrap_or_else(|| path.to_path_buf());
    // `isTopicsSecretPath`: the reserved folder, on the whole path and not only below the agent's one.
    !is_topics_secret_path(&real.to_string_lossy()) && !names_secret(&inside) && !names_secret(&written) && (!only_files || real.is_file())
}

fn opens(word: &str, place: &Place, only_files: bool) -> bool {
    if word.contains(['*', '?', '[']) || !(Path::new(word).is_absolute() || (place.located && place.folder.is_some())) {
        return false;
    }
    opens_own_path(&resolve(place.folder.unwrap_or("/"), word), place.folder, only_files)
}

/// Named files, or the pipe when there is none.
fn files(operands: &[&str], place: &Place) -> bool {
    if operands.is_empty() {
        place.fed
    } else {
        operands.iter().all(|o| opens(o, place, true))
    }
}

/// Revisions and paths of the repository of the agent's folder: nothing outside it, no secret, no pathspec magic.
fn in_repository(operands: &[&str], place: &Place) -> bool {
    let Some(root) = place.folder.and_then(|f| real_path(Path::new(f))) else { return false };
    let root_text = root.to_string_lossy().into_owned();
    operands.iter().all(|operand| {
        !operand.starts_with(':')
            && !operand.contains(['*', '?', '['])
            && operand.split(':').all(|piece| {
                let path = resolve(&root_text, piece);
                let Some(rest) = below(&path, &root) else { return false };
                !names_secret(&rest) && below(&real_path(&path).unwrap_or(path), &root).is_some()
            })
    })
}

fn no_value(_: &str) -> Option<fn(&str) -> bool> {
    None
}

fn format_option(word: &str) -> bool {
    (word.starts_with("--format=") || word.starts_with("--pretty=")) && !GPG_FORMAT.is_match(word)
}

fn count(word: &str) -> bool {
    COUNT.is_match(word)
}

fn git(verb: &str, args: &[String], place: &Place) -> bool {
    let repository = |option: Option_, valued: Valued| operands_of(args, option, valued).is_some_and(|o| in_repository(&o, place));
    match verb {
        "status" => repository(|w| STATUS.is_match(w), no_value),
        "diff" => repository(|w| DIFF.is_match(w), no_value),
        // Without `-p` and `--all`: together they print every file the repository ever held.
        "log" => repository(|w| format_option(w) || LOG.is_match(w), |w| (w == "-n").then_some(count as fn(&str) -> bool)),
        "show" => repository(|w| format_option(w) || SHOW.is_match(w), no_value),
        "rev-parse" => repository(|w| REV_PARSE.is_match(w), no_value),
        "ls-files" => repository(|w| LS_FILES.is_match(w), no_value),
        "merge-base" => repository(|w| MERGE_BASE.is_match(w), no_value),
        // The operands of `--list` are patterns on branch names: they open nothing.
        "branch" => args.iter().any(|a| a == "--list") && operands_of(args, |w| format_option(w) || BRANCH.is_match(w), no_value).is_some(),
        _ => false,
    }
}

fn search_context(word: &str) -> Option<fn(&str) -> bool> {
    matches!(word, "-A" | "-B" | "-C" | "-m").then_some(count as fn(&str) -> bool)
}

fn gh_value(word: &str) -> Option<fn(&str) -> bool> {
    // A `--jq` filter can print the environment, tokens included.
    let no_env: fn(&str) -> bool = |v| !v.to_ascii_lowercase().contains("env");
    Some(match word {
        "--json" => |v: &str| JSON_FIELDS.is_match(v),
        "--jq" | "-q" => no_env,
        "--state" => |v: &str| WORD.is_match(v),
        "--limit" | "-L" => count,
        "--head" | "--base" => |v: &str| REF.is_match(v),
        "--author" => |v: &str| AUTHOR.is_match(v),
        _ => return None,
    })
}

fn is_read_only_command(command: &[String], place: &Place) -> bool {
    let Some((name, args)) = command.split_first() else { return false };
    let with = |args: &[String], option: Option_, valued: Valued, operands: &dyn Fn(&[&str]) -> bool| {
        operands_of(args, option, valued).is_some_and(|o| operands(&o))
    };
    let search = |o: &[&str]| o.split_first().is_some_and(|(_, named)| files(named, place));
    let named = |o: &[&str]| files(o, place);
    let each = |o: &[&str]| o.iter().all(|word| opens(word, place, false));
    match name.as_str() {
        "git" => {
            // Nothing but `--no-pager` may stand before the verb: `-c`, `-C` and `--git-dir` change what git runs.
            let rest = if args.first().is_some_and(|a| a == "--no-pager") { &args[1..] } else { args };
            place.located && rest.split_first().is_some_and(|(verb, rest)| git(verb, rest, place))
        }
        "gh" => {
            place.located
                && args.len() >= 2
                && args[0] == "pr"
                && matches!(args[1].as_str(), "view" | "checks" | "list")
                && with(&args[2..], |_| false, gh_value, &|o| o.iter().all(|w| REF.is_match(w)))
        }
        "cat" => with(args, |w| CAT.is_match(w), no_value, &named),
        "head" => with(args, |w| HEAD.is_match(w), |w| matches!(w, "-n" | "-c").then_some(count as fn(&str) -> bool), &named),
        "tail" => with(args, |w| TAIL.is_match(w), |w| matches!(w, "-n" | "-c").then_some((|v: &str| SIGNED.is_match(v)) as fn(&str) -> bool), &named),
        "wc" => with(args, |w| WC.is_match(w), no_value, &named),
        "grep" => with(args, |w| GREP.is_match(w), search_context, &search),
        "rg" => with(args, |w| RG.is_match(w), search_context, &search),
        "ls" => with(args, |w| LS.is_match(w), no_value, &|o| if o.is_empty() { place.located } else { each(o) }),
        "stat" => with(
            args,
            |w| STAT.is_match(w),
            |w| matches!(w, "-f" | "-c").then_some((|v: &str| STAT_FORMAT.is_match(v)) as fn(&str) -> bool),
            &|o| !o.is_empty() && each(o),
        ),
        // `-n` first and one print script: any other sed script can write files and run commands.
        "sed" => {
            args.first().is_some_and(|a| a == "-n")
                && with(&args[1..], |_| false, no_value, &|o| {
                    o.split_first().is_some_and(|(script, named)| (PRINT_BY_LINE.is_match(script) || PRINT_BY_MATCH.is_match(script)) && files(named, place))
                })
        }
        "pwd" => with(args, |_| false, no_value, &|o| o.is_empty()),
        // Without a leading `+` a word sets the clock.
        "date" => with(args, |w| DATE.is_match(w), no_value, &|o| o.iter().all(|w| w.starts_with('+'))),
        _ => false,
    }
}

/// One command beside a leased push: a listed read, in a shell known to be in `folder`.
pub fn is_read_only_in(words: &[String], folder: &str) -> bool {
    is_read_only_command(words, &Place { folder: Some(folder), located: true, fed: true })
}

/// `cd <the agent's folder>`: the path the server knows, or the real one, and no other.
/// Compared as text: `Path` equality would drop a `/.` that Bun does not accept.
fn enters_own_folder(command: &[String], folder: &str) -> bool {
    let Some(real) = real_path(Path::new(folder)) else { return false };
    let plain = |path: &str| match path.trim_end_matches('/') {
        "" => path.chars().take(1).collect::<String>(),
        trimmed => trimmed.to_string(),
    };
    let [cd, target] = command else { return false };
    let target = plain(target);
    cd == "cd" && (target == plain(folder) || Some(target.as_str()) == real.to_str()) && real_path(Path::new(&target)).as_ref() == Some(&real)
}

/// Whether the whole line is made of reads from the closed list, on paths the agent may open.
/// `starts_there`: a new shell, known to start in the agent's folder. Without it the line says so with a `cd`.
pub fn is_read_only_shell(line: &str, agent_folder: Option<&str>, starts_there: bool) -> bool {
    let Some(commands) = line_commands(line) else { return false };
    let folder = agent_folder.filter(|f| Path::new(f).is_absolute());
    // In a pipe a `cd` moves a shell of its own, and further on in the line it may not run at all.
    let enters = folder.is_some_and(|f| !commands[0].piped && enters_own_folder(&commands[0].words, f));
    let located = enters || (starts_there && folder.is_some());
    commands.iter().skip(usize::from(enters)).all(|c| is_read_only_command(&c.words, &Place { folder, located, fed: c.fed }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_of_the_own_folder_pass_and_nothing_else_does() {
        let root = std::env::temp_dir().join(format!("topics-read-only-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("a.rs"), "x").unwrap();
        std::fs::write(root.join(".env"), "x").unwrap();
        // Forward slashes: in a shell line a backslash is an escape.
        let real = std::fs::canonicalize(&root).unwrap().to_string_lossy().into_owned();
        let folder = real.trim_start_matches(r"\\?\").replace('\\', "/");
        let at = |line: &str| is_read_only_shell(&format!("cd {folder} && {line}"), Some(&folder), false);
        for line in [
            "git status --short", "git log --oneline -3 -n 2", "git diff HEAD~1 -- a.rs", "git branch --list 'claude/*'", "cat a.rs | head -n 1",
            "grep -n x a.rs", "sed -n '1,3p' a.rs", "ls -la", "gh pr view 1 --json title", "date +%s",
        ] {
            assert!(at(line), "{line}");
        }
        for line in [
            "cat .env", "cat /etc/passwd", "cat ../x", "git log -p", "git -c core.pager=sh log", "git log --format=%GK", "git show HEAD:.env",
            "rm a.rs", "sed -n '1w x' a.rs", "gh pr view --jq env", "date -s 1", "cat", "find . -delete",
        ] {
            assert!(!at(line), "{line}");
        }
        // A relative path means nothing without knowing where the shell is.
        assert!(!is_read_only_shell("cat a.rs", Some(&folder), false));
        assert!(is_read_only_shell("cat a.rs", Some(&folder), true));
        std::fs::remove_dir_all(root).ok();
    }
}
