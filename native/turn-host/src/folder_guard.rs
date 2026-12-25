//! What no agent reads: Topics' own secrets and the credentials of the home, and
//! the one judgement of a shell line against them. Port of `server/lib/shell-guard.ts`,
//! word for word: the contract asks both the same lines.
//!
//! A word is judged by where it LEADS on this disk, after the line's quotes,
//! variables, braces, globs and folder changes, never by how it is written. It is
//! still not a shell: it stops what a command does by mistake or by habit, not a
//! program written to get around it.

use crate::folder_lexer::{commands_of, glob_matches, has_glob, name_test, trim_sep, under, values, Cmd, Vars, Word};
use crate::folder_places::*;
use regex::Regex;
use std::collections::HashMap;
use std::path::Path;
use std::sync::OnceLock;

pub const REASON_PROTECTED: &str = "Comando bloccato: apre o elenca una cartella o un file protetto (segreti di Topics o credenziali), che gli agenti non leggono. Per una ricerca parti da una cartella più stretta, oppure escludi la voce protetta (per esempio --exclude-dir=.topics-secrets). Per l'API locale usa gli strumenti di Topics (`topics api /api/...` se la CLI installata ha il comando).";
pub const REASON_TOO_LONG: &str = "Comando bloccato: riga troppo lunga per essere controllata. Scrivi il contenuto in un file, o spezza il comando.";

/// Longest line judged, heredoc bodies of data not counted.
const MAX_LINE: usize = 32_768;
/// Folders a line may have moved to and still be judged from.
const MAX_DIRS: usize = 16;
/// Places on disk one line may ask about, repeats not counted. Past it the line is refused unjudged.
const MAX_LOOKUPS: usize = 20_000;
/// What looking below a folder costs, in lookups.
const BELOW_COST: usize = 20;

/// What one judgement has already asked the disk.
#[derive(Default)]
struct Seen {
    reach: HashMap<(bool, String), bool>,
    below: HashMap<String, Vec<Vec<String>>>,
    spent: usize,
}

/// A regex of this file, compiled once. `\w`, `\d` and `\b` are written ASCII, as JavaScript reads them.
macro_rules! rx {
    ($pattern:expr) => {{
        static RE: OnceLock<Regex> = OnceLock::new();
        RE.get_or_init(|| Regex::new($pattern).expect("a fixed pattern"))
    }};
}

pub(crate) use rx;

/// Does a glob word lead into something protected: a name on disk, or an item itself.
fn glob_reaches(abs: &str, items: &[Item]) -> bool {
    let n = root_len(abs);
    let root = if n == 0 { "/".to_string() } else { abs[..n].to_string() };
    let segments = parts(&abs[n..]);
    let mut found = vec![root];
    let mut budget = 512;
    for (i, segment) in segments.iter().enumerate() {
        let rest = &segments[i + 1..];
        let mut next: Vec<String> = Vec::new();
        for dir in &found {
            if !has_glob(segment) {
                next.push(format!("{}/{segment}", trim_sep(dir)));
                continue;
            }
            // The items themselves first: a big folder must not push them past the budget.
            let own = parts(dir);
            for item in items {
                let mut full = parts(&item.base);
                full.extend(item.rel.iter().map(String::as_str));
                let at = own.len();
                if full.len() > at && own.iter().zip(&full).all(|(p, f)| fold(f) == fold(p)) && glob_matches(segment, full[at].strip_suffix('*').unwrap_or(full[at])) {
                    let path = format!("{}/{}", trim_sep(dir), full[at]);
                    if !path.ends_with('*') && walk(&rest.iter().fold(path, |p, s| format!("{p}/{s}")), items).1 {
                        return true;
                    }
                }
            }
            for name in list(dir) {
                if budget == 0 {
                    break;
                }
                if glob_matches(segment, &name) {
                    next.push(format!("{}/{name}", trim_sep(dir)));
                    budget -= 1;
                }
            }
        }
        found = next;
    }
    found.iter().any(|path| walk(path, items).1)
}

fn path_reaches(path: &str, dirs: &[String], items: &[Item], seen: &mut Seen) -> bool {
    if path.is_empty() || path.len() > 4096 || path.contains('\n') {
        return false;
    }
    // A name past the file system's limit matches nothing: prose in quotes (an SQL query) is one such word.
    if path.split(['/', '\\']).any(|s| rx!(r"\[[^\]]*\]").replace_all(s, "x").replace('*', "").chars().count() > 255) {
        return false;
    }
    dirs.iter().any(|dir| {
        let glob = has_glob(path);
        let key = (glob, under(dir, path));
        if let Some(found) = seen.reach.get(&key) {
            return *found;
        }
        seen.spent += if glob { BELOW_COST } else { 1 };
        // Over budget: true, so that everything stops.
        if seen.spent > MAX_LOOKUPS {
            return true;
        }
        let found = if glob { glob_reaches(&key.1, items) } else { walk(&key.1, items).1 };
        seen.reach.insert(key, found);
        found
    })
}

fn base_name(s: &str) -> &str {
    let name = s.rsplit(['/', '\\']).next().unwrap_or("");
    match name.len().checked_sub(4) {
        Some(at) if name.is_char_boundary(at) && name[at..].eq_ignore_ascii_case(".exe") => &name[..at],
        _ => name,
    }
}

struct Walker {
    starts: Vec<String>,
    excludes: Vec<String>,
    hidden: bool,
    depth: f64,
    /// Name tests every printed entry passes, when the walk prints nothing else.
    only: Vec<String>,
}

fn flag_letters(args: &[String], letters: &str) -> bool {
    args.iter().any(|a| a.len() > 1 && a.starts_with('-') && a[1..].bytes().all(|b| b.is_ascii_alphanumeric()) && a[1..].chars().any(|c| letters.contains(c)))
}

fn long_option(args: &[String], names: &[&str]) -> bool {
    args.iter().any(|a| names.contains(&a.split('=').next().unwrap_or("")))
}

fn value_of(args: &[String], option: &Regex) -> Vec<String> {
    let mut out = Vec::new();
    for (i, a) in args.iter().enumerate() {
        if option.is_match(a) {
            out.push(args.get(i + 1).cloned().unwrap_or_default());
        } else if let Some((name, value)) = a.split_once('=') {
            if option.is_match(name) {
                out.push(value.to_string());
            }
        }
    }
    out
}

fn positional(args: &[String], skip_value_of: &Regex) -> Vec<String> {
    args.iter().enumerate().filter(|(i, a)| !a.starts_with('-') && !skip_value_of.is_match(if *i > 0 { &args[i - 1] } else { "" })).map(|(_, a)| a.clone()).collect()
}

fn from_index(mut list: Vec<String>, at: usize) -> Vec<String> {
    list.drain(..at.min(list.len()));
    list
}

/// What a recursive reader or lister starts from, or `None` when the command is not one.
/// A perl program that only substitutes: no `e` flag, nothing run or read in what it writes.
fn perl_substitution(program: &str) -> bool {
    rx!(r"^\s*(s|y|tr)/(?:\\.|[^\\/])*/(?:\\.|[^\\/<`@{])*/[gimsxrpI0-9]*\s*;?\s*$").is_match(program) && !rx!(r"\(\?\??\{").is_match(program)
}

/// The one word of `sed`, `awk` or `perl` whose wildcards are a regex: the program, written whole inside quotes.
/// For sed and awk it is the first word that is no option, and only when no option gives a program; for perl,
/// which takes its program from `-e`, only a plain substitution. Anything that could run or read is judged whole.
fn program_word<'a>(name: &str, words: &'a [Word]) -> Option<&'a Word> {
    let found = if name == "perl" {
        let at: Vec<usize> = words.iter().enumerate().filter(|(_, w)| rx!(r"^-[a-zA-Z0-9]*[eE]$").is_match(&w.text)).map(|(i, _)| i).collect();
        match at[..] {
            [only] => words.get(only + 1).filter(|w| perl_substitution(&w.text)),
            _ => None,
        }
    } else if rx!(r"^(g?sed|[gmn]?awk)$").is_match(name) {
        let sed = name.ends_with("sed");
        let gives_program = if sed { rx!(r"^-[a-zA-Z]*[ef]|^--(exp|fil)") } else { rx!(r"^-[a-zA-Z]*[efE]|^--(fil|sou|exe)") };
        if words.iter().any(|w| gives_program.is_match(&w.text)) {
            return None;
        }
        let first = words.iter().enumerate().find(|(i, w)| !w.text.is_empty() && !w.text.starts_with('-') && !(!sed && *i > 0 && matches!(words[i - 1].text.as_str(), "-F" | "-v"))).map(|(_, w)| w);
        // Sed's `e` runs a command; an awk string can name a file to open or a command to run.
        let runs = if sed { rx!(r"(^|[;{}0-9$/\s])e(\s|;|$)|/[gpimI0-9]*e[gpimI0-9]*\s*(;|\}|$)") } else { rx!(r#""|system|getline"#) };
        first.filter(|w| !runs.is_match(&w.text))
    } else {
        None
    };
    found.filter(|w| w.quoted && !w.bare)
}

/// The words whose wildcards are a regex: the lone program, or each plain substitution `sed` takes after `-e`.
fn program_words<'a>(name: &str, words: &'a [Word]) -> Vec<&'a Word> {
    let mut out: Vec<&Word> = program_word(name, words).into_iter().collect();
    if matches!(name, "sed" | "gsed") {
        out.extend(words.windows(2).filter(|p| p[0].text == "-e" && p[1].quoted && !p[1].bare && perl_substitution(&p[1].text)).map(|p| &p[1]));
    }
    out
}

/// A path written in the code handed to an interpreter; a hidden name after a slash is also tried from the home.
fn code_reaches(body: &str, dirs: &[String], vars: &Vars, items: &[Item], seen: &mut Seen) -> bool {
    rx!(r#"[\s'"()=,;<>`]+"#).split(body).filter(|p| p.contains(['\\', '/', '~'])).any(|piece| {
        let mut tried = values(piece, vars);
        if let Some(hidden) = rx!(r"[\\/]\.[A-Za-z0-9_][\s\S]*").find(piece) {
            tried.push(format!("{}{}", user_home(), hidden.as_str()));
        }
        tried.iter().any(|v| path_reaches(v, dirs, items, seen))
    })
}

/// The files a sed program reads or writes (`r`, `R`, `w`, `W`): the rest of the command, after an address or a flag.
fn sed_files(program: &str) -> Vec<String> {
    let mut out = Vec::new();
    for part in program.split([';', '\n', '{', '}']).filter(|p| p.len() <= 4096) {
        for (i, _) in part.match_indices(['r', 'R', 'w', 'W']) {
            let file = crate::js_text::trim(&part[i + 1..]);
            // Sed expands no wildcard in these names.
            if !file.is_empty() && !file.contains(['*', '?', '[']) && rx!(r"(^|[0-9$!/]|/[gpimI0-9]*)\s*$").is_match(&part[..i]) {
                out.push(file.to_string());
            }
        }
    }
    out
}

/// The string `xargs` replaces with each name it is fed, and where the words that hold it start.
fn replaced(words: &[Word]) -> Option<(String, usize)> {
    let at = words.iter().position(|w| base_name(&w.text) == "xargs")?;
    for (i, w) in words.iter().enumerate().skip(at + 1) {
        let text = w.text.as_str();
        if !text.starts_with('-') {
            break;
        }
        if text == "-I" {
            return words.get(i + 1).map(|m| (m.text.clone(), i + 2));
        }
        if let Some(attached) = rx!(r"^-I(.+)$").captures(text).or_else(|| rx!(r"^(?:-i|--replace)(?:=?(.+))?$").captures(text)) {
            return Some((attached.get(1).map_or("{}", |m| m.as_str()).to_string(), i + 1));
        }
    }
    None
}

/// A line that only prints names and sizes on screen: no pipe, no file written, nothing else that could take them.
fn only_names(commands: &[Cmd]) -> bool {
    let acts = rx!(r"^(-exec|-execdir|-ok|-okdir|-delete|-fls|-fprint|-X$|-files0-from|--files0-from|--exclude-from)");
    commands.iter().all(|c| {
        !c.piped
            && c.heredocs.is_empty()
            && c.words.iter().all(|w| w.subs.is_empty())
            && c.words.first().is_some_and(|w| matches!(w.text.as_str(), "ls" | "du" | "find" | "cd" | "pwd" | "echo"))
            && c.redirects.iter().all(|r| r.text == "/dev/null")
            && !c.words.iter().skip(1).any(|w| acts.is_match(&w.text))
    })
}

fn recursion(name: &str, args: &[String], piped: bool, alone: bool) -> Option<Walker> {
    let mut excludes = value_of(args, rx!(r"^(--exclude(-dir)?|--ignore|--ignore-dir|-I|-Exclude)$"));
    excludes.extend(value_of(args, rx!(r"^(-g|--glob|--iglob)$")).iter().filter_map(|g| g.strip_prefix('!').map(str::to_string)));
    let walker = |mut starts: Vec<String>, hidden: bool| {
        if starts.is_empty() {
            starts.push(".".into());
        }
        Some(Walker { starts, excludes: excludes.clone(), hidden, depth: f64::INFINITY, only: Vec::new() })
    };
    let pattern_given = long_option(args, &["--regexp", "--file", "--files"]) || args.iter().any(|a| a == "-e" || a == "-f");
    let valued = rx!(r"^(-[efmABCdDgtTj]|--regexp|--file|--glob|--iglob|--type|--exclude|--exclude-dir|--include|--max-count|--context)$");
    if matches!(name, "grep" | "egrep" | "fgrep" | "zgrep") {
        if !flag_letters(args, "rR") && !long_option(args, &["--recursive", "--dereference-recursive"]) {
            return None;
        }
        return walker(from_index(positional(args, valued), usize::from(!pattern_given)), true);
    }
    if matches!(name, "rg" | "ag" | "ack" | "fd" | "fdfind") {
        // These skip hidden names unless told otherwise.
        let hidden_flag = if name == "rg" { rx!(r"^-[a-zA-Z]*(\.|uu)") } else { rx!(r"^-[a-zA-Z]*[Hu]") };
        let all = long_option(args, &["--hidden", "--unrestricted", "--no-hidden"]) || args.iter().any(|a| hidden_flag.is_match(a));
        let fd = name.starts_with("fd");
        // `rg x` with something piped in reads that, not the folder.
        let free = positional(args, valued);
        if piped && free.len() <= usize::from(!pattern_given) {
            return None;
        }
        let skip = usize::from(!pattern_given && !(fd && free.is_empty()));
        return walker(from_index(free, skip), all);
    }
    if name == "find" {
        let mut starts: Vec<String> = Vec::new();
        for a in args {
            if starts.is_empty() && rx!(r"^-[HLPO]").is_match(a) {
                continue;
            }
            if a.starts_with('-') || a == "!" || a == "(" {
                break;
            }
            starts.push(a.clone());
        }
        let test = rx!(r"^-(i?path|i?name|i?wholename)$");
        let pruned: Vec<String> = args
            .iter()
            .enumerate()
            .filter(|(i, a)| test.is_match(a) && (args.get(i + 2).is_some_and(|x| x == "-prune") || (*i > 0 && (args[i - 1] == "-not" || args[i - 1] == "!"))))
            .map(|(i, _)| args.get(i + 1).cloned().unwrap_or_default())
            .collect();
        // Folder names are not content: `-type d` with nothing that acts on them or turns the test around.
        if alone && args.windows(2).any(|w| w[0] == "-type" && w[1] == "d") && !args.iter().any(|a| rx!(r"^(!|-not|-o|-or|\(|,|-exec|-execdir|-ok|-okdir|-fls|-fprintf?)$").is_match(a)) {
            return None;
        }
        let depth = value_of(args, rx!(r"^-maxdepth$")).first().map_or(f64::INFINITY, |v| if v.trim().is_empty() { 0.0 } else { v.trim().parse().unwrap_or(f64::INFINITY) });
        // A plain `find -name X` prints names only, and only those: harmless when nothing protected is called X.
        let combined = rx!(r"^(-o|-or|\(|,|-exec|-execdir|-ok|-okdir|-fls|-fprintf?)$");
        let name_test = rx!(r"^-i?name$");
        let only: Vec<String> = if args.iter().any(|a| combined.is_match(a)) {
            Vec::new()
        } else {
            args.iter()
                .enumerate()
                .filter(|(i, a)| name_test.is_match(a) && !(*i > 0 && (args[i - 1] == "-not" || args[i - 1] == "!")))
                .map(|(i, _)| args.get(i + 1).cloned().unwrap_or_default())
                .collect()
        };
        return walker(starts, true).map(|w| Walker { excludes: pruned, depth, only, ..w });
    }
    if name == "ls" || name == "tree" {
        if name != "tree" && !flag_letters(args, "R") && !long_option(args, &["--recursive"]) {
            return None;
        }
        return walker(positional(args, rx!(r"^-[ILP]$")), flag_letters(args, "aA") || long_option(args, &["--all", "--almost-all"]));
    }
    if matches!(name, "tar" | "bsdtar" | "gtar") {
        let first = args.first().map(String::as_str).unwrap_or("");
        let creates = rx!(r"^-?[a-zA-Z]*c").is_match(first) && !first.starts_with("--");
        if !creates && !long_option(args, &["--create"]) && !flag_letters(args, "c") {
            return None;
        }
        let free = positional(args, rx!(r"^(-[a-zA-Z]*[fCX]|[a-zA-Z]*f|--file|--directory|--exclude)$"));
        return walker(free.into_iter().filter(|a| a != first || a.starts_with('-')).collect(), true);
    }
    if name == "zip" || name == "7z" {
        if name == "zip" && !flag_letters(args, "r") && !long_option(args, &["--recurse-paths"]) {
            return None;
        }
        if name == "7z" && args.first().map(String::as_str) != Some("a") {
            return None;
        }
        return walker(from_index(positional(args, rx!(r"^-x$")), if name == "zip" { 1 } else { 2 }), true);
    }
    if name == "diff" {
        // Between two folders it prints what differs, one level down without `-r`. `-I` is a regex of lines, not a name left out.
        let deep = flag_letters(args, "r") || long_option(args, &["--recursive"]);
        let excludes = value_of(args, rx!(r"^(-x|--exclude)$"));
        let depth = if deep { f64::INFINITY } else { 1.0 };
        return walker(positional(args, rx!(r"^(-[xXUCWILS]|--exclude|--label)$")), true).map(|w| Walker { excludes, depth, ..w });
    }
    if matches!(name, "cp" | "scp" | "rsync") {
        if !flag_letters(args, if name == "rsync" { "ra" } else { "raR" }) && !long_option(args, &["--recursive", "--archive"]) {
            return None;
        }
        let mut free = positional(args, rx!(r"^(-[ieF]|--exclude|--include|--rsh)$"));
        free.pop();
        return walker(free, true);
    }
    let lower = name.to_ascii_lowercase();
    let powershell = matches!(lower.as_str(), "get-childitem" | "gci" | "dir" | "copy-item" | "compress-archive");
    if powershell || (name == "findstr" && args.iter().any(|a| a.eq_ignore_ascii_case("/s"))) {
        let recurse = rx!(r"(?i)^-r(ecurse)?$|^-rec|^-s$|^/s$");
        if name != "findstr" && !args.iter().any(|a| recurse.is_match(a)) && lower != "compress-archive" {
            return None;
        }
        let named = value_of(args, rx!(r"(?i)^-(Path|LiteralPath)$"));
        let valued = rx!(r"(?i)^-(Filter|Include|Exclude|Depth|Destination|DestinationPath)$");
        let switch = rx!(r"(?i)^/[a-z]$");
        let mut free: Vec<String> = positional(args, valued).into_iter().filter(|a| !switch.is_match(a)).collect();
        free = from_index(free, usize::from(name == "findstr"));
        if lower == "copy-item" {
            free.truncate(1);
        }
        return walker(if named.is_empty() { free } else { named }, true);
    }
    None
}

/// Every name in and below a folder; false when there are too many to tell.
fn names_under(path: &str, out: &mut Vec<String>, depth: usize) -> bool {
    for name in list(path) {
        let below = join(path, &name);
        out.push(name);
        if out.len() > 500 || depth > 8 || !names_under(&below, out, depth + 1) {
            return false;
        }
    }
    true
}

/// Could the walk print anything of this protected item?
fn prints(w: &Walker, from: &str, rel: &[String]) -> bool {
    if w.only.is_empty() {
        return true;
    }
    let item = rel.iter().fold(walk(from, &[]).0, |p, s| join(&p, s));
    let mut names = rel.to_vec();
    if !names_under(&item, &mut names, 0) {
        return true;
    }
    names.iter().any(|name| w.only.iter().all(|pattern| name_test(pattern).is_some_and(|re| re.is_match(name))))
}

/// Does a walk from one of the starts meet a protected item it does not leave out?
fn walk_reaches(w: &Walker, dirs: &[String], items: &[Item], seen: &mut Seen) -> bool {
    let left: Vec<String> = w.excludes.iter().map(|e| rx!(r"[\\/]\*{0,2}$").replace(e, "").into_owned()).filter(|e| !e.is_empty()).collect();
    w.starts.iter().any(|start| {
        dirs.iter().any(|dir| {
            let from = under(dir, start);
            if !seen.below.contains_key(&from) {
                seen.spent += BELOW_COST;
                if seen.spent > MAX_LOOKUPS {
                    return true;
                }
                seen.below.insert(from.clone(), protected_below(&from, items));
            }
            seen.below.get(&from).into_iter().flatten().any(|rel| {
                if (!w.hidden && rel.iter().any(|r| r.starts_with('.'))) || rel.len() as f64 > w.depth || !prints(w, &from, rel) {
                    return false;
                }
                !left.iter().any(|pattern| {
                    let tail = parts(pattern).last().copied().unwrap_or("");
                    tail != "*" && tail != "**" && name_test(tail).is_some_and(|re| rel.iter().any(|r| re.is_match(r)))
                })
            })
        })
    })
}

/// The word, an option with its value attached, and its parts (`--file=x`, `<x`, `x:/y`, code in quotes).
fn pieces(value: &str) -> Vec<String> {
    let mut out = vec![value.to_string(), rx!(r"^-[A-Za-z0-9_]([~/.$])").replace(value, "${1}").into_owned()];
    let c: Vec<char> = value.chars().collect();
    let mut piece = String::new();
    let mut i = 0;
    while i < c.len() {
        // `C:/x` keeps its drive; any other `a:/b` is two paths.
        let drive = i > 0 && c[i - 1].is_ascii_alphabetic() && (i == 1 || "=@'\"(<".contains(c[i - 2]));
        if "=()<>`@,'\"".contains(c[i]) {
            out.push(std::mem::take(&mut piece));
        } else if c[i] == ':' && !drive {
            out.push(std::mem::take(&mut piece));
        } else {
            piece.push(c[i]);
        }
        i += 1;
    }
    out.push(piece);
    out.dedup();
    out
}

fn judge(line: &str, dirs: &mut Vec<String>, vars: &mut Vars, items: &[Item], seen: &mut Seen, depth: usize, used: bool) -> bool {
    // Where a walk starts is the folder of the last `cd`; a plain word may still be meant from any folder the line has been in.
    let mut current = dirs.last().cloned().unwrap_or_default();
    let commands = commands_of(line);
    for (at, command) in commands.iter().enumerate() {
        let piped = command.piped;
        let fed = at > 0 && commands[at - 1].piped;
        let xargs = replaced(&command.words);
        let fed_words: Vec<Word>;
        let words: &[Word] = match &xargs {
            Some((mark, from)) => {
                fed_words = command.words.iter().enumerate().map(|(i, w)| {
                    let held = i >= *from && !mark.is_empty() && w.text.contains(mark.as_str());
                    Word {
                        text: if held { w.text.replace(mark.as_str(), "*") } else { w.text.clone() },
                        raw: if held { w.raw.replace(mark.as_str(), "*") } else { w.raw.clone() },
                        quoted: w.quoted,
                        bare: w.bare,
                        subs: w.subs.clone(),
                    }
                }).collect();
                &fed_words
            }
            None => &command.words,
        };
        // Substitutions run first, wherever they sit, and their output is used.
        for w in words.iter().chain(&command.redirects) {
            for sub in &w.subs {
                if depth < 4 && judge(sub, &mut dirs.clone(), &mut vars.clone(), items, seen, depth + 1, true) {
                    return true;
                }
            }
        }
        let mut first = 0;
        while first < words.len() {
            let text = &words[first].text;
            if let Some(assign) = rx!(r"(?s)^([A-Za-z0-9_]+)\+?=(.*)$").captures(text) {
                let found = values(&assign[2], vars);
                let reaches = found.iter().any(|v| path_reaches(v, dirs, items, seen));
                vars.insert(assign[1].to_string(), found);
                if reaches {
                    return true;
                }
            } else if !rx!(r"^(sudo|env|nice|time|nohup|command|builtin|exec|xargs|timeout|stdbuf|then|do|else|elif|if|while|until|!)$").is_match(base_name(text))
                && !(first > 0 && rx!(r"^(-|[0-9]+[smhd]?$)").is_match(text))
                && !xargs.as_ref().is_some_and(|(_, from)| first < *from)
                && !matches!(text.as_str(), "export" | "local" | "declare" | "readonly" | "set")
            {
                break;
            }
            first += 1;
        }
        let head = words.get(first).map(|w| w.text.as_str()).unwrap_or("");
        // PowerShell: `$x = "..."`.
        if let Some(ps) = rx!(r"^\$(?:env:)?([A-Za-z0-9_]+)$").captures(head) {
            if words.get(first + 1).is_some_and(|w| w.text == "=") {
                let found = words.iter().skip(first + 2).flat_map(|w| values(&w.raw, vars)).collect();
                vars.insert(ps[1].to_string(), found);
            }
        }
        let first_value = values(head, vars).into_iter().next().unwrap_or_default();
        let name = base_name(&first_value);
        let rest: &[Word] = words.get(first + 1..).unwrap_or(&[]);
        if name == "for" && rest.get(1).is_some_and(|w| w.text == "in") {
            // Names that come out of a substitution are unknown: any name.
            let found = rest.iter().skip(2).flat_map(|w| if w.subs.is_empty() { values(&w.text, vars) } else { vec!["*".to_string()] }).collect();
            vars.insert(rest[0].text.clone(), found);
        }
        let args: Vec<String> = rest
            .iter()
            .flat_map(|w| {
                let mut own = values(&w.text, vars);
                if WINDOWS && w.raw != w.text && w.raw.contains('\\') {
                    own.extend(values(&w.raw, vars));
                }
                own
            })
            .collect();

        if rx!(r"(?i)^(cd|chdir|pushd|set-location|sl|push-location)$").is_match(name) {
            let option = rx!(r"(?i)^(-[LPe@]*|--|-(Path|LiteralPath))$");
            let mut to: Vec<String> = args.iter().filter(|a| !option.is_match(a)).cloned().collect();
            if to.is_empty() {
                to.push(user_home());
            }
            for target in &to {
                if path_reaches(target, dirs, items, seen) {
                    return true;
                }
                // Every folder the line has been in stays one a later word may start from.
                for dir in dirs.clone().iter().take(8) {
                    let there = under(dir, target);
                    if dirs.len() < MAX_DIRS && !dirs.contains(&there) {
                        dirs.push(there);
                    }
                }
                current = under(&current, target);
            }
            continue;
        }

        let mut here = dirs.clone();
        let mut from = vec![current.clone()];
        // `env` is stepped over as a wrapper, so its own `-C` is looked for in the whole command.
        let wrapped = words[..first].iter().any(|w| base_name(&w.text) == "env");
        if wrapped || matches!(name, "git" | "tar" | "make" | "ninja" | "env" | "bsdtar" | "gtar") {
            let given = if wrapped { words.iter().flat_map(|w| values(&w.text, vars)).collect() } else { args.clone() };
            for (i, a) in given.iter().enumerate() {
                let m = rx!(r"^(?:-C|--directory|--chdir|--work-tree|--git-dir|--cwd)(?:=(.*))?$").captures(a).or_else(|| rx!(r"^-C(.+)$").captures(a));
                let to = m.and_then(|m| m.get(1).map(|g| g.as_str().to_string()).or_else(|| given.get(i + 1).cloned()));
                let Some(to) = to.filter(|t| !t.is_empty()) else { continue };
                for dir in dirs.iter().take(8) {
                    let there = under(dir, &to);
                    if here.len() < MAX_DIRS * 2 && !here.contains(&there) {
                        here.push(there);
                    }
                }
                if from.len() < MAX_DIRS {
                    from.push(under(&current, &to));
                }
            }
        }

        let quiet = depth == 0 && !used && only_names(&commands);
        // One level of `find`, like `ls` and `du`, only names what is there.
        let names = quiet && (matches!(name, "ls" | "du") || (name == "find" && args.windows(2).any(|w| w[0] == "-maxdepth" && matches!(w[1].as_str(), "0" | "1"))));
        let walker = if names && name != "ls" { None } else { recursion(name, &args, fed, quiet) };
        if walker.as_ref().is_some_and(|w| walk_reaches(w, &from, items, seen)) {
            return true;
        }

        let is_shell = rx!(r"(?i)^(ba|z|da|k)?sh$|^(pwsh|powershell)$").is_match(name) || name == "eval";
        for body in &command.heredocs {
            if is_shell {
                if depth < 4 && judge(body, &mut here.clone(), &mut vars.clone(), items, seen, depth + 1, false) {
                    return true;
                }
            } else if rx!(r"(?i)^(python[0-9.]*|node|bun|ruby|perl|php|deno)$").is_match(name)
                && code_reaches(body, &here, vars, items, seen)
            {
                return true;
            }
        }

        // What `echo` only prints is read by nobody.
        let prints = rx!(r"(?i)^(echo|printf|write-output|write-host)$").is_match(name) && !used && !piped;
        let programs = program_words(name, rest);
        let interpreted = words.iter().any(|w| rx!(r"(?i)^(python[0-9.]*|node|bun|ruby|perl|php|deno)$").is_match(base_name(&w.text)));
        // The first word of a search is what it looks for.
        let mut pattern = matches!(name, "grep" | "egrep" | "fgrep" | "rg" | "ag" | "ack") && !args.iter().any(|a| matches!(a.as_str(), "-e" | "-f" | "--regexp" | "--file" | "--files"));
        // Options whose value is a pattern to leave out or to compare, not a path to open.
        let takes_pattern = rx!(r"(?i)^(--(exclude|ignore)[A-Za-z0-9_-]*|--i?glob|-g|-i?path|-i?name|-i?wholename|-i?regex|--include(-dir)?|-Exclude|-Include|-Filter|-Pattern)$");
        let takes_text = rx!(r"^(-m|--message|--body|--title|--grep|--format|--pretty)$");
        let judged: Vec<&Word> = words.iter().take(first + 1).chain(rest).chain(&command.redirects).collect();
        for (i, w) in judged.iter().enumerate() {
            let redirected = i >= words.len();
            if !redirected && i < first {
                continue;
            }
            let before = if redirected || i == 0 { "" } else { judged[i - 1].text.as_str() };
            let text = w.text.as_str();
            if !redirected && i > first {
                if prints {
                    continue;
                }
                if pattern && !text.starts_with('-') && !matches!(before, "-A" | "-B" | "-C" | "-m") {
                    pattern = false;
                    continue;
                }
                if takes_pattern.is_match(before) || takes_pattern.is_match(text.split('=').next().unwrap_or("")) || takes_text.is_match(before) {
                    continue;
                }
                // Commands that read the key they are given without showing it.
                if matches!(name, "ssh" | "scp" | "sftp" | "ssh-add") && (before == "-i" || before == "-F" || rx!(r"(?i)^(-o)?IdentityFile=").is_match(text) || name == "ssh-add") {
                    continue;
                }
                // A line of code handed to another shell.
                if depth < 4
                    && ((is_shell && (rx!(r"(?i)^-[A-Za-z0-9_]*c$|^-command$").is_match(before) || name == "eval")) || (text.contains(crate::js_text::is_js_space) && text.starts_with("GIT_SSH_COMMAND=")))
                {
                    let code = values(text, vars).into_iter().next().unwrap_or_default();
                    if judge(&code, &mut here.clone(), &mut vars.clone(), items, seen, depth + 1, used) {
                        return true;
                    }
                    continue;
                }
            }
            // A plain listing of the key folder shows names, no key.
            if name == "ls" && walker.is_none() && !redirected && rx!(r"(^|[\\/])\.ssh[\\/]?$").is_match(text) {
                continue;
            }
            // Names of what a wildcard or `ls -d` finds are listed or measured, never opened.
            if names && walker.is_none() && !redirected && (text.contains(['*', '?', '[']) || (name == "ls" && args.iter().any(|a| rx!(r"^-[a-zA-Z0-9]*d|^--directory$").is_match(a)))) {
                continue;
            }
            if matches!(name, "sed" | "gsed") && !redirected && i > first && sed_files(text).iter().any(|file| path_reaches(file, &here, items, seen)) {
                return true;
            }
            let program = programs.iter().any(|word| std::ptr::eq(*word, *w));
            if interpreted && !program && rx!(r"^(-[a-zA-Z]*[ecpEr]|--eval|--print|eval)$").is_match(before) && code_reaches(text, &here, vars, items, seen) {
                return true;
            }
            // Commands that open no content: the public side of a key folder stays usable.
            if !redirected && matches!(name, "test" | "[" | "[[" | "chmod" | "chown" | "mkdir") {
                continue;
            }
            let texts: &[&String] = if WINDOWS && w.raw != w.text { &[&w.text, &w.raw] } else { &[&w.text] };
            for value in texts.iter().flat_map(|t| values(t, vars)) {
                if pieces(&value).iter().any(|p| !(program && p.contains(['*', '?', '['])) && path_reaches(p, &here, items, seen)) {
                    return true;
                }
            }
        }
    }
    false
}

/// The line without the bodies of heredocs that are only data.
fn measured(command: &str) -> usize {
    let whole = command.encode_utf16().count();
    if whole <= MAX_LINE {
        return whole;
    }
    let mut size = 0;
    let mut end: Option<String> = None;
    for line in command.split('\n') {
        if let Some(e) = &end {
            if crate::js_text::trim(line) == e {
                end = None;
            }
            continue;
        }
        size += line.encode_utf16().count() + 1;
        if size > MAX_LINE {
            break;
        }
        if line.contains("<<<") || rx!(r"(?-u:\b)(ba|z|da|k)?sh(?-u:\b)|(?-u:\b)(pwsh|powershell|eval)(?-u:\b)").is_match(line) {
            continue;
        }
        end = rx!(r#"<<-?\s*['"\\]?([A-Za-z0-9_.-]+)"#).captures(line).map(|c| c[1].to_string());
    }
    size
}

/// `shellRefusal`: why this line must not run in `cwd`, or none.
pub fn reason(command: &str, cwd: &Path) -> Option<&'static str> {
    if measured(command) > MAX_LINE {
        return Some(REASON_TOO_LONG);
    }
    let items = protected_items();
    let cwd = cwd.to_string_lossy().into_owned();
    if walk(&cwd, &items).1 {
        return Some(REASON_PROTECTED);
    }
    let home = user_home();
    let mut vars: Vars = [("HOME", home.clone()), ("USERPROFILE", home.clone()), ("PWD", cwd.clone()), ("TOPICS_HOME", topics_home(&home))].into_iter().map(|(k, v)| (k.to_string(), vec![v])).collect();
    let mut seen = Seen::default();
    let refused = judge(command, &mut vec![cwd], &mut vars, &items, &mut seen, 0, false);
    refused.then_some(if seen.spent > MAX_LOOKUPS { REASON_TOO_LONG } else { REASON_PROTECTED })
}
