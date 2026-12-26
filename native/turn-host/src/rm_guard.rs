//! The rm guard of `auto-apply`, ported from `rm-guard.ts` with the same verdicts
//! and the same reasons. Two halves: the PARSER reads the command as the shell
//! would and refuses every rm that is recursive or forced on something the turn
//! does not own, wherever it sits; the FLOOR (`rm_floor.rs`) is the older text
//! guard, and a command it refuses passes only when `rm_proof.rs` proves it safe.

use crate::rm_find::{judge_find, judge_find_runs};
use crate::guards::Scope;
use crate::js_path::{basename, from_bash, resolve, resolve_abs};
use crate::moved_paths::{held_by_move, moves_of, Move};
use crate::rm_floor::{legacy_refusal, REASON_FORCED, REASON_ROOT};
use crate::rm_opaque::{evaluated_argument_code, evaluates_arguments, hidden_code, literal_code, looks_destructive, opaque_command_index, opaque_parts, skeleton, ssh_remote_words, stranded_substitution};
use crate::rm_stdin::{names_stdin, output_feed, redirect_feeds, redirect_words, Feed};
use crate::rm_targets::{absolute_target, glob_allowed, glob_target, has_glob, is_root_or_home, target_allowed, Glob};
use crate::shell_lexer::{Part, Word};
use crate::shell_parser::{nested_scripts, parse, Command, Node, Redirect, Script};
use regex::Regex;
use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::OnceLock;

pub const REASON_UNRESOLVED: &str = "rm con un bersaglio o un'opzione che non si risolve in un percorso letterale";
pub const REASON_OPAQUE: &str = "comando dal nome non letterale con opzioni -r/-f o bersagli fuori dal progetto: non si sa cosa esegue";
pub const REASON_UNPARSED: &str = "comando che non si riesce ad analizzare";

const SHELLS: &[&str] = &["sh", "bash", "zsh", "dash", "ksh"];
const LAUNCHERS: &[&str] = &[
    "sudo", "doas", "env", "nohup", "nice", "ionice", "timeout", "gtimeout", "xargs", "find", "parallel", "command", "builtin", "exec", "stdbuf", "setsid", "caffeinate", "taskpolicy", "chrt", "flock", "unbuffer", "watch",
];
const SOURCE_COMMANDS: &[&str] = &["source", "."];
const TARGET_FEEDERS: &[&str] = &["xargs", "find", "parallel"];
const HARMLESS_LONG: &[&str] = &["interactive", "verbose", "dir", "one-file-system", "preserve-root", "help", "version"];
/// Values one word may expand to through braces, and their total size.
const MAX_BRACE_VALUES: usize = 4096;
const MAX_BRACE_BYTES: usize = 4_000_000;
const PID_PLACEHOLDER: &str = "1";
/// Commands behind a launcher that matter for what they move, make or lose.
const EFFECT_COMMANDS: &[&str] = &["git", "mv", "ln", "mkdir"];

pub type Reason = Option<&'static str>;

#[derive(Clone)]
pub struct St<'a> {
    /// Where a relative path lands; none once a `cd` went somewhere the guard cannot name.
    pub cwd: Option<String>,
    /// The command assigns HOME, TMPDIR or TMP: their value is then unknown.
    pub tainted: bool,
    pub source: &'a str,
    /// The whole command as the agent wrote it, before any `bash -c` or `eval` unwrapping.
    pub root: &'a str,
    pub scope: Option<&'a Scope<'a>>,
    /// Array assignments handed to a command (`declare x=(...)`) read again around this point.
    pub arrays: usize,
    /// The text on stdin at this point, as far as the command shows it; empty when nothing in the command feeds it.
    pub stdin: Rc<Vec<Feed>>,
    /// Shells fed from stdin so far, one count for the whole command.
    pub fed: Rc<Cell<usize>>,
    /// Bytes of code read again (`eval`, `bash -c`, `ssh`, stdin), one count for the whole command.
    pub read: Rc<Cell<usize>>,
    /// `ln -s` and `mv` seen so far in this command: shared by every copy of the state.
    pub moves: Rc<RefCell<Vec<Move>>>,
    /// Set to read what the command creates (`mkdir`, `git worktree add`) instead of judging it.
    pub made: Option<Rc<RefCell<Vec<String>>>>,
}

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| crate::js_text::regex(pattern))
}

/// `/\brm\b/` with JavaScript's ASCII word boundaries.
pub fn mentions_rm(s: &str) -> bool {
    let b = s.as_bytes();
    let word = |c: u8| c.is_ascii_alphanumeric() || c == b'_';
    s.match_indices("rm").any(|(i, _)| (i == 0 || !word(b[i - 1])) && b.get(i + 2).is_none_or(|c| !word(*c)))
}

/// `String.prototype.slice` on byte offsets: clamped, and moved to char boundaries.
pub fn slice(s: &str, a: usize, b: usize) -> &str {
    let mut a = a.min(s.len());
    let mut b = b.min(s.len());
    while !s.is_char_boundary(a) {
        a -= 1;
    }
    while !s.is_char_boundary(b) {
        b += 1;
    }
    if a >= b {
        ""
    } else {
        &s[a..b]
    }
}

fn env_value(name: &str, st: &St) -> Option<String> {
    if st.tainted || !["HOME", "TMPDIR", "TMP"].contains(&name) {
        return None;
    }
    let value = if name == "HOME" { Some(home()) } else { std::env::var(name).ok() };
    value.filter(|v| v.starts_with('/'))
}

pub fn home() -> String {
    crate::platform::home_var().map(|h| h.to_string_lossy().into_owned()).unwrap_or_else(|| "/".into())
}

pub fn parts_of(w: &Word) -> Cow<'_, [Part]> {
    match &w.parts {
        Some(p) => Cow::Borrowed(p.as_slice()),
        None => Cow::Owned(vec![Part::Literal { value: w.value.clone(), text: w.text.clone() }]),
    }
}

/// `plainParameter`: the name of a plain `$x` / `${x}`, else none.
pub fn plain_parameter(part: &Part) -> Option<&str> {
    match part {
        Part::Simple { text } => Some(&text[1..]),
        Part::Param(p) if !p.modified => Some(&p.parameter),
        _ => None,
    }
}

pub fn literal_word(w: &Word, st: &St) -> Option<String> {
    word_values(w, st, false).map(|mut v| v.swap_remove(0))
}

fn brace_alternatives(text: &str) -> Option<Vec<String>> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let inner = &text[1..text.len() - 1];
    let ok = re(&RE, r"^([A-Za-z0-9_+][A-Za-z0-9_.+-]*)?(,([A-Za-z0-9_+][A-Za-z0-9_.+-]*)?)+$").is_match(inner) && !inner.contains("..");
    ok.then(|| inner.split(',').map(str::to_string).collect())
}

/// `wordValues`: every value the shell gives `w`, or none when one depends on an expansion not resolved here.
pub fn word_values(w: &Word, st: &St, braces: bool) -> Option<Vec<String>> {
    let parts = parts_of(w);
    let mut outs = vec![String::new()];
    let mut longest = 0usize;
    for (k, part) in parts.iter().enumerate() {
        if let Part::Brace { text, .. } = part {
            let alts = if braces { brace_alternatives(text)? } else { return None };
            // Braces multiply: past the cap the word is not read (the server runs out of memory there).
            longest = longest.saturating_add(alts.iter().map(String::len).max().unwrap_or(0));
            let count = outs.len().saturating_mul(alts.len());
            if count > MAX_BRACE_VALUES || count.saturating_mul(longest) > MAX_BRACE_BYTES {
                return None;
            }
            outs = outs.iter().flat_map(|o| alts.iter().map(move |a| format!("{o}{a}"))).collect();
            continue;
        }
        let piece = literal_part(part, k == 0, st)?;
        for o in outs.iter_mut() {
            o.push_str(&piece);
        }
    }
    Some(outs)
}

fn literal_part(part: &Part, leading: bool, st: &St) -> Option<String> {
    match part {
        Part::Literal { value, text } => {
            if has_glob(value) {
                return None;
            }
            if !text.contains('~') {
                return Some(value.clone());
            }
            let home = if leading && (text == "~" || text.starts_with("~/")) { env_value("HOME", st) } else { None };
            home.map(|h| format!("{h}{}", &value[1..]))
        }
        Part::Single { value, .. } | Part::AnsiC { value, .. } => Some(value.clone()),
        Part::Double { parts, .. } => {
            let mut out = String::new();
            for child in parts {
                if let Part::Literal { value, .. } = child {
                    out.push_str(value);
                    continue;
                }
                out.push_str(&parameter_value(child, leading && out.is_empty(), st)?);
            }
            Some(out)
        }
        _ => parameter_value(part, leading, st).filter(|v| !v.contains(|c: char| crate::js_text::is_js_space(c) || matches!(c, '*' | '?' | '['))),
    }
}

fn parameter_value(part: &Part, leading: bool, st: &St) -> Option<String> {
    let name = plain_parameter(part)?;
    if name == "$" && !leading {
        return Some(PID_PLACEHOLDER.into());
    }
    if leading {
        env_value(name, st)
    } else {
        None
    }
}

/// `partialWord`: `dir/pre*` for a word whose name is only partly known, or none when not even its folder is.
pub fn partial_word(w: &Word, st: &St) -> Option<String> {
    let parts = parts_of(w);
    let pieces = parts.iter().flat_map(|p| match p {
        Part::Double { parts, .. } => parts.iter().collect::<Vec<_>>(),
        other => vec![other],
    });
    let pieces: Vec<&Part> = pieces.collect();
    let mut known = String::new();
    let mut read = 0;
    for &piece in &pieces {
        let glob = matches!(piece, Part::Literal { value, .. } if value.contains(['*', '?', '[']));
        if let Some(value) = (!glob).then(|| literal_part(piece, known.is_empty(), st)).flatten() {
            known.push_str(&value);
            read += 1;
            continue;
        }
        // A glob still says where it starts; an expansion with nothing before it can be anything.
        match piece {
            Part::Literal { value, .. } if !value.starts_with('~') => known.push_str(&value[..value.find(['*', '?', '[']).unwrap_or(0)]),
            _ if known.is_empty() => return None,
            _ => {}
        }
        break;
    }
    // A `..` folder written after the unknown part can climb anywhere; `$A..$B` or one inside `$(...)` climbs nothing.
    let rest: String = pieces[read..].iter().map(|p| match p {
        Part::Literal { value, .. } | Part::Single { value, .. } | Part::AnsiC { value, .. } => value.as_str(),
        _ => "_",
    }).collect();
    if rest.split('/').any(|segment| segment == "..") {
        return None;
    }
    let (folder, name) = match known.rfind('/') {
        Some(0) => ("", &known[1..]),
        Some(at) => (&known[..at], &known[at + 1..]),
        None => (".", known.as_str()),
    };
    Some(format!("{folder}/{name}*"))
}

fn harmful_option(option: &str) -> bool {
    if !option.starts_with("--") {
        return !(option.len() > 1 && option[1..].bytes().all(|c| matches!(c, b'i' | b'd' | b'v' | b'I')));
    }
    let name = option[2..].split('=').next().unwrap_or("");
    !HARMLESS_LONG.iter().any(|o| o.starts_with(name))
}

/// `rmVerdict`: one rm invocation, `args` being what follows `rm`.
fn rm_verdict(args: &[Word], st: &St, cwd: Option<&str>, feeder: bool) -> Reason {
    let mut harmful = false;
    let mut unresolved = feeder;
    let mut over = false;
    let mut targets: Vec<String> = Vec::new();
    let mut globs: Vec<Glob> = Vec::new();
    for w in args {
        let values = word_values(w, st, true);
        let glob = if values.is_none() && (over || !w.value.starts_with('-')) { glob_target(w) } else { None };
        if let Some(g) = glob {
            globs.push(g);
            continue;
        }
        let Some(values) = values else {
            harmful = true;
            unresolved = true;
            continue;
        };
        let value = &values[0];
        if values.len() > 1 && !over && values.iter().any(|v| v.starts_with('-')) {
            harmful = true;
            unresolved = true;
            continue;
        }
        if values.len() == 1 && !over && value == "--" {
            over = true;
            continue;
        }
        if values.len() == 1 && !over && value.len() > 1 && value.starts_with('-') {
            harmful |= harmful_option(value);
            continue;
        }
        targets.extend(values.into_iter().filter(|v| !v.is_empty()));
    }
    if st.made.is_some() {
        return None;
    }
    if targets.iter().any(|t| is_root_or_home(t, cwd)) {
        return Some(REASON_ROOT);
    }
    if !harmful {
        return None;
    }
    if unresolved {
        return Some(REASON_UNRESOLVED);
    }
    let moves = st.moves.borrow();
    let allowed = targets.iter().all(|t| target_allowed(t, cwd, st.scope, &moves)) && globs.iter().all(|g| glob_allowed(g, cwd, st.scope, &moves));
    (!allowed).then_some(REASON_FORCED)
}

/// `judgeNested`: the code in these words, arithmetic and `[[ ]]` included, judged as on its own line.
fn judge_nested(words: &[Option<&Word>], st: &St) -> Reason {
    let mut scripts: Vec<&Script> = Vec::new();
    for w in words.iter().flatten() {
        if let Some(p) = &w.parts {
            nested_scripts(p, &mut scripts);
        }
    }
    if let Some(v) = scripts.into_iter().find_map(|s| judge_script(s, &mut st.clone())) {
        return Some(v);
    }
    if let Some(v) = words.iter().flatten().filter_map(|w| stranded_substitution(w)).find_map(|source| judge_source(source, st)) {
        return Some(v);
    }
    if words.iter().flatten().any(|w| hidden_code(&parts_of(w), false)) {
        return Some(REASON_UNPARSED);
    }
    words.iter().flatten().any(|w| opaque_parts(&parts_of(w)) && mentions_rm(&w.text)).then_some(REASON_UNRESOLVED)
}

/// `MAX_ARRAY_NESTING`: array assignments handed to a command, each read again
/// inside the one before, past which the command is refused (the walk's stack).
const MAX_ARRAY_NESTING: usize = 4;

/// `MAX_FED_SHELLS`: how many times one command may hand text on stdin to a shell:
/// each is judged again, and shells inside that text multiply.
const MAX_FED_SHELLS: usize = 64;

/// `NAME[...]=` or `NAME[...]+=`: an assignment to an index, whatever quotes the index holds.
fn indexed_assignment_word(text: &str) -> bool {
    let b = text.as_bytes();
    let name = b.iter().take_while(|c| c.is_ascii_alphanumeric() || **c == b'_').count();
    name > 0 && !b[0].is_ascii_digit() && b.get(name) == Some(&b'[') && (text.contains("]=") || text.contains("]+="))
}

/// `x=(...)` or `x+=(...)` written plainly: a word that assigns an array (`ARRAY_ASSIGNMENT`).
pub fn array_assignment(text: &str) -> bool {
    let b = text.as_bytes();
    if !b.first().is_some_and(|c| c.is_ascii_alphabetic() || *c == b'_') {
        return false;
    }
    let mut i = 1;
    while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
        i += 1;
    }
    if b.get(i) == Some(&b'+') {
        i += 1;
    }
    b.get(i) == Some(&b'=') && b.get(i + 1) == Some(&b'(') && b.last() == Some(&b')')
}

/// `judgeArrayArguments`: `declare -a x=($(...))`, `local`, `export`. The parser keeps
/// such an argument as text and bash expands its elements: it is read again and judged.
fn judge_array_arguments(args: &[Word], st: &St) -> Reason {
    for w in args.iter().filter(|w| array_assignment(&w.text)) {
        if st.arrays >= MAX_ARRAY_NESTING {
            return Some(REASON_UNPARSED);
        }
        if let Some(v) = judge_source(&w.text, &St { arrays: st.arrays + 1, ..st.clone() }) {
            return Some(v);
        }
    }
    None
}

fn judge_opaque_run(args: &[Word], st: &St, cwd: Option<&str>) -> Reason {
    looks_destructive(args, |w| literal_word(w, st), |t| target_allowed(t, cwd, st.scope, &st.moves.borrow()), cwd).then_some(REASON_OPAQUE)
}

/// Every level of `eval eval …` reads the rest again and keeps it: past this much
/// the command is not read (the process would run out of memory).
const MAX_REREAD: usize = 20_000_000;

fn too_much_to_reread(source: &str, st: &St) -> bool {
    st.read.set(st.read.get().saturating_add(source.len() + 1));
    st.read.get() > MAX_REREAD
}

fn judge_opaque_source(words: &[&Word], st: &St) -> Reason {
    let source: String = words.iter().map(|w| skeleton(w)).collect::<Vec<_>>().join(" ");
    if too_much_to_reread(&source, st) {
        return Some(REASON_UNPARSED);
    }
    let script = parse(&source);
    let verdict = if script.errors { None } else { judge_script(&script, &mut St { source: &source, ..st.clone() }) };
    verdict.or_else(|| (words.iter().any(|w| literal_word(w, st).is_none()) && mentions_rm(st.root)).then_some(REASON_UNRESOLVED))
}

pub fn judge_source(source: &str, st: &St) -> Reason {
    if too_much_to_reread(source, st) {
        return Some(REASON_UNPARSED);
    }
    let script = parse(source);
    if script.errors {
        return Some(REASON_UNPARSED);
    }
    judge_script(&script, &mut St { source, ..st.clone() })
}

/// `judgeStdin`: the text a shell reads from stdin, judged as the commands it is. Text
/// the guard could not read in full is judged for what it shows, and refused when
/// the command names rm, quotes and backslashes inside the name put aside.
fn judge_stdin(st: &St) -> Reason {
    for feed in st.stdin.iter() {
        st.fed.set(st.fed.get() + 1);
        if st.fed.get() > MAX_FED_SHELLS || feed.too_long || too_much_to_reread(&feed.source, st) {
            return Some(REASON_UNPARSED);
        }
        let script = parse(&feed.source);
        if script.errors {
            if feed.known {
                return Some(REASON_UNPARSED);
            }
        } else if let Some(v) = judge_script(&script, &mut St { source: &feed.source, stdin: Rc::default(), ..st.clone() }) {
            return Some(v);
        }
        if !feed.known && mentions_rm(&st.root.replace(['\'', '"', '\\'], "")) {
            return Some(REASON_UNRESOLVED);
        }
    }
    None
}

/// `judgeRedirected`: the redirects' own words, then `node` with the text they put on stdin.
/// A `cd` in the node stays, the text on stdin does not.
fn judge_redirected(redirects: &[Redirect], st: &mut St, node: impl FnOnce(&mut St) -> Reason) -> Reason {
    if let Some(v) = judge_redirect_words(redirects, st) {
        return Some(v);
    }
    let Some(own) = redirect_feeds(redirects, st) else { return node(st) };
    let outer = std::mem::replace(&mut st.stdin, Rc::new(own));
    let verdict = node(st);
    st.stdin = outer;
    verdict
}

fn judge_redirect_words(redirects: &[Redirect], st: &St) -> Reason {
    let words = redirect_words(redirects);
    judge_nested(&words.iter().map(|w| Some(w.as_ref())).collect::<Vec<_>>(), st)
}

fn change_dir(args: &[Word], st: &mut St, name: &str) {
    if name == "popd" {
        st.cwd = None;
        return;
    }
    let operands: Vec<&Word> = args.iter().filter(|w| !(w.value.len() > 1 && w.value.starts_with('-') && w.value[1..].bytes().all(|c| matches!(c, b'L' | b'P' | b'e' | b'@')))).collect();
    let Some(first) = operands.first() else {
        st.cwd = env_value("HOME", st);
        return;
    };
    st.cwd = match literal_word(first, st) {
        None => None,
        Some(d) if d == "-" => None,
        Some(d) if d.starts_with('/') => Some(resolve_abs(&from_bash(&d))),
        Some(d) => st.cwd.as_deref().map(|c| resolve(c, &d)),
    };
}

/// `shellOperand`: where a shell's own options end, and what they say about its code.
struct ShellOperand {
    index: usize,
    /// `-c`: the first operand is the code, else a script file.
    inline: bool,
    /// `-s`: the operands are only arguments, the code comes from stdin.
    stdin: bool,
}

fn shell_operand(args: &[Word], st: &St) -> ShellOperand {
    let mut inline = false;
    let mut stdin = false;
    let mut i = 0;
    while i < args.len() {
        let Some(v) = literal_word(&args[i], st) else { break };
        if v == "--" || v == "-" {
            i += 1;
            break;
        }
        let b = v.as_bytes();
        // `/^[-+]./`: the second character is no line terminator.
        if !((b.first() == Some(&b'-') || b.first() == Some(&b'+')) && v[1..].chars().next().is_some_and(|c| !crate::js_text::is_js_line_terminator(c))) {
            break;
        }
        if v.starts_with("--") {
            if v == "--rcfile" || v == "--init-file" {
                i += 1;
            }
            i += 1;
            continue;
        }
        let letters: &[u8] = if b[0] == b'-' { &b[1..] } else { &[] };
        let has = |letter: u8| letters.iter().take_while(|c| c.is_ascii_alphabetic()).any(|c| *c == letter);
        inline |= has(b'c');
        stdin |= has(b's');
        if v.ends_with('o') || v.ends_with('O') {
            i += 1;
        }
        i += 1;
    }
    ShellOperand { index: i, inline, stdin: stdin && !inline }
}

fn judge_shell(args: &[Word], st: &St) -> Reason {
    let ShellOperand { index, inline, stdin } = shell_operand(args, st);
    let Some(operand) = args.get(index) else { return judge_stdin(st) };
    let value = literal_word(operand, st);
    if stdin || (!inline && value.as_deref().is_none_or(names_stdin)) {
        if let Some(v) = judge_stdin(st) {
            return Some(v);
        }
    }
    match value {
        None if inline => judge_opaque_source(&[operand], st),
        None => mentions_rm(st.root).then_some(REASON_UNRESOLVED),
        Some(v) if inline => judge_source(&v, st),
        Some(_) => None,
    }
}

/// `env -S '...'` splits its string into the command it runs; `None` outer = no split.
fn judge_env_split(args: &[Word], st: &St) -> Option<Reason> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let split = re(&RE, r"^(-[a-zA-Z]*S|--split-string=?)");
    let at = args.iter().position(|w| split.is_match(&w.value))?;
    let attached = split.replace(&args[at].value, "").into_owned();
    let words: Vec<Option<String>> = args[at + 1..].iter().map(|w| literal_word(w, st)).collect();
    if words.iter().any(Option::is_none) {
        return Some(mentions_rm(st.root).then_some(REASON_UNRESOLVED));
    }
    let joined: Vec<String> = std::iter::once(attached).chain(words.into_iter().flatten()).filter(|s| !s.is_empty()).collect();
    Some(judge_source(&joined.join(" "), st))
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

fn judge_invocation(name: &str, args: &[Word], st: &St, cwd: Option<&str>, feeder: bool) -> Reason {
    if name == "rm" {
        return rm_verdict(args, st, cwd, feeder);
    }
    if name == "ssh" {
        return judge_ssh(args, st, false);
    }
    if SHELLS.contains(&name) {
        return judge_shell(args, &St { cwd: cwd.map(str::to_string), ..st.clone() });
    }
    if name == "eval" {
        let moved = St { cwd: cwd.map(str::to_string), ..st.clone() };
        let code: Vec<Option<String>> = args.iter().map(|w| literal_word(w, st)).collect();
        if code.iter().any(Option::is_none) {
            return judge_opaque_source(&args.iter().collect::<Vec<_>>(), &moved);
        }
        return judge_source(&code.into_iter().flatten().collect::<Vec<_>>().join(" "), &moved);
    }
    if SOURCE_COMMANDS.contains(&name) {
        let file = args.first().map(|w| literal_word(w, st));
        if file.as_ref().is_some_and(|f| f.as_deref().is_some_and(names_stdin)) {
            return judge_stdin(&St { cwd: cwd.map(str::to_string), ..st.clone() });
        }
        let unknown = file.is_some_and(|f| f.is_none());
        return (unknown && mentions_rm(st.root)).then_some(REASON_UNRESOLVED);
    }
    if evaluated_argument_code(name, args, array_assignment) {
        return Some(REASON_UNPARSED);
    }
    if EFFECT_COMMANDS.contains(&name) {
        return judge_effects(name, args, st, cwd, feeder);
    }
    if name == "find" {
        if let Some(v) = judge_find(args, st, cwd).or_else(|| judge_find_runs(args, st, cwd)) {
            return Some(v);
        }
    }
    if !LAUNCHERS.contains(&name) {
        return None;
    }
    if name == "env" {
        if let Some(v) = judge_env_split(args, st) {
            return v;
        }
    }
    let at = args.iter().position(|w| {
        literal_word(w, st).is_some_and(|v| {
            let inner = basename(&v);
            matches!(inner, "rm" | "ssh" | "eval") || SHELLS.contains(&inner) || LAUNCHERS.contains(&inner) || evaluates_arguments(inner)
        })
    });
    let Some(at) = at else {
        if let Some(opaque) = opaque_command_index(name, args, |w| literal_word(w, st)) {
            return judge_opaque_run(&args[opaque + 1..], st, cwd);
        }
        if name == "find" {
            return None;
        }
        let effect = args.iter().position(|w| literal_word(w, st).is_some_and(|v| EFFECT_COMMANDS.contains(&basename(&v))))?;
        let inner = literal_word(&args[effect], st).unwrap();
        return judge_effects(basename(&inner), &args[effect + 1..], st, cwd, feeder || TARGET_FEEDERS.contains(&name));
    };
    let moved = args[..at].iter().any(|w| w.value.starts_with("-C") || w.value.starts_with("-D") || w.value.starts_with("--chdir"));
    let inner = literal_word(&args[at], st).unwrap();
    judge_invocation(basename(&inner), &args[at + 1..], st, if moved { None } else { cwd }, feeder || TARGET_FEEDERS.contains(&name))
}

/// `ssh [options] host command...`: the remote command is its words joined, read once.
fn judge_ssh(args: &[Word], st: &St, may_prove: bool) -> Reason {
    if may_prove {
        let values: Option<Vec<String>> = args.iter().map(|w| crate::rm_proof::plain_word(w, st)).collect();
        if values.is_some_and(|v| crate::rm_floor::prove_ssh_rm(&v, st.scope)) {
            return None;
        }
    }
    let words: Vec<Option<String>> = args.iter().map(|w| literal_word(w, st)).collect();
    let remote = St { cwd: None, scope: None, moves: Rc::default(), made: None, ..st.clone() };
    let remote_words = ssh_remote_words(args, |w| literal_word(w, st));
    // With no command the remote login shell runs what it reads.
    if remote_words.is_empty() {
        if let Some(v) = judge_stdin(&remote) {
            return Some(v);
        }
    }
    if words.iter().any(Option::is_none) {
        if mentions_rm(st.root) {
            return Some(REASON_UNRESOLVED);
        }
        let verdict = if remote_words.is_empty() { None } else { judge_opaque_source(&remote_words, &remote) };
        return verdict.filter(|v| *v == REASON_OPAQUE || !st.stdin.is_empty());
    }
    let source = remote_words.iter().filter_map(|w| literal_word(w, st)).collect::<Vec<_>>().join(" ");
    if too_much_to_reread(&source, st) {
        return Some(REASON_UNPARSED);
    }
    let script = parse(&source);
    if script.errors {
        return Some(REASON_UNPARSED);
    }
    judge_script(&script, &mut St { source: &source, ..remote.clone() })
}

fn judge_command(c: &Command, st: &mut St) -> Reason {
    let mut words: Vec<Option<&Word>> = vec![c.name.as_ref()];
    words.extend(c.suffix.iter().map(Some));
    words.extend(c.prefix.iter().map(Option::as_ref));
    words.extend(c.indexes.iter().map(Some));
    words.extend(c.arrays.iter().map(Some));
    let redirected = redirect_words(&c.redirects);
    words.extend(redirected.iter().map(|w| Some(w.as_ref())));
    // An index, or an element `[i]=v` of an array list, is arithmetic: text with code in it is not read.
    // `a['...']=1` stays one word here, where unbash reads an assignment: the whole word is checked.
    let quoted_index = c.name.as_ref().filter(|n| indexed_assignment_word(&n.text));
    let evaluated = c.indexes.iter().chain(c.arrays.iter().filter(|w| w.text.starts_with('['))).chain(quoted_index).any(literal_code);
    if let Some(v) = judge_nested(&words, st).or_else(|| judge_array_arguments(&c.suffix, st)).or_else(|| evaluated.then_some(REASON_UNPARSED)) {
        return Some(v);
    }
    let name_word = c.name.as_ref()?;
    let values: Vec<&str> = std::iter::once(name_word).chain(&c.suffix).map(|w| w.value.as_str()).collect();
    if !st.scope.is_some_and(|s| s.leased_push_is_reviewed) && crate::push_guard::rewrites_remote(&values) {
        return Some(crate::push_guard::REASON_PUSH);
    }
    let Some(name_value) = literal_word(name_word, st) else {
        if mentions_rm(slice(st.source, c.pos, c.end)) {
            return Some(REASON_UNRESOLVED);
        }
        // A lone `[` is `test`: its options and paths are not those of an unknown command.
        return if name_word.text == "[" { None } else { judge_opaque_run(&c.suffix, st, st.cwd.as_deref()) };
    };
    let name = basename(&name_value);
    if matches!(name, "cd" | "pushd" | "popd") {
        change_dir(&c.suffix, st, name);
        return None;
    }
    if SHELLS.contains(&name) || name == "eval" || SOURCE_COMMANDS.contains(&name) {
        for r in &c.redirects {
            if let Some(content) = &r.content {
                if let Some(v) = judge_source(content, st) {
                    return Some(v);
                }
            }
        }
    }
    let own = redirect_feeds(&c.redirects, st);
    let fed = St { stdin: own.map_or_else(|| st.stdin.clone(), Rc::new), ..st.clone() };
    if name == "ssh" {
        return judge_ssh(&c.suffix, &fed, c.redirects.is_empty());
    }
    judge_invocation(name, &c.suffix, &fed, st.cwd.as_deref(), false)
}

fn shell_fed_by_pipe(n: &Node, st: &St) -> bool {
    let Node::Command(c) = n else { return false };
    let Some(name) = &c.name else { return false };
    let name = basename(&name.value);
    if !SHELLS.contains(&name) && !SOURCE_COMMANDS.contains(&name) {
        return false;
    }
    let ShellOperand { index, inline, .. } = shell_operand(&c.suffix, st);
    let reads_stdin = !inline && (c.suffix.get(index).is_none() || SOURCE_COMMANDS.contains(&name));
    reads_stdin && mentions_rm(st.root)
}

fn judge_branches(bodies: &[Option<&Node>], st: &mut St) -> Reason {
    for body in bodies.iter().flatten() {
        let mut branch = st.clone();
        if let Some(v) = judge_node(body, &mut branch) {
            return Some(v);
        }
        if branch.cwd != st.cwd {
            st.cwd = None;
        }
    }
    None
}

fn judge_node(n: &Node, st: &mut St) -> Reason {
    match n {
        Node::Statement { command, redirects } => judge_redirected(redirects, st, |st| judge_node(command, st)),
        Node::Command(c) => judge_command(c, st),
        Node::Pipeline(items) => {
            let mut stdin = st.stdin.clone();
            for (i, e) in items.iter().enumerate() {
                if i > 0 && shell_fed_by_pipe(e, st) {
                    return Some(REASON_UNRESOLVED);
                }
                if let Some(v) = judge_node(e, &mut St { stdin: stdin.clone(), ..st.clone() }) {
                    return Some(v);
                }
                stdin = Rc::new(vec![output_feed(e, &stdin, st)]);
            }
            None
        }
        Node::AndOr { commands, .. } | Node::List(commands) => commands.iter().find_map(|c| judge_node(c, st)),
        Node::Subshell(b) => judge_node(b, &mut st.clone()),
        Node::Brace(b) => judge_node(b, st),
        Node::If { clause, then, otherwise } => judge_branches(&[Some(clause), Some(then), otherwise.as_deref()], st),
        Node::While { clause, body } => judge_branches(&[Some(clause), Some(body)], st),
        Node::For { wordlist, body } => {
            let words: Vec<Option<&Word>> = wordlist.iter().map(Some).collect();
            judge_nested(&words, st).or_else(|| judge_branches(&[Some(body)], st))
        }
        Node::Case { word, patterns, items } => {
            let words: Vec<Option<&Word>> = std::iter::once(word).chain(patterns).map(Some).collect();
            let bodies: Vec<Option<&Node>> = items.iter().map(Some).collect();
            judge_nested(&words, st).or_else(|| judge_branches(&bodies, st))
        }
        Node::Body { body, redirects } => judge_redirected(redirects, st, |st| judge_branches(&[Some(body)], st)),
        Node::Opaque { pos, end, words, evaluated } => {
            let words: Vec<Option<&Word>> = words.iter().map(Some).collect();
            judge_nested(&words, st)
                .or_else(|| evaluated.iter().any(literal_code).then_some(REASON_UNPARSED))
                .or_else(|| mentions_rm(slice(st.source, *pos, *end)).then_some(REASON_UNRESOLVED))
        }
    }
}

pub fn judge_script(s: &Script, st: &mut St) -> Reason {
    s.commands.iter().find_map(|c| judge_node(c, st))
}

/// `assignsGuardVariable`: HOME, TMPDIR or TMP named bare anywhere.
pub fn assigns_guard_variable(command: &str) -> bool {
    static READS: OnceLock<Regex> = OnceLock::new();
    static NAMED: OnceLock<Regex> = OnceLock::new();
    let rest = re(&READS, r"\$\{?(HOME|TMPDIR|TMP)\b").replace_all(command, "");
    re(&NAMED, r"\b(HOME|TMPDIR|TMP)\b").is_match(&rest)
}

pub fn initial_state<'a>(command: &'a str, scope: Option<&'a Scope<'a>>) -> St<'a> {
    St { cwd: scope.and_then(|s| s.cwd).map(|c| resolve_abs(&c.to_string_lossy())), tainted: assigns_guard_variable(command), source: command, root: command, scope, arrays: 0, stdin: Rc::default(), fed: Rc::default(), read: Rc::default(), moves: Rc::default(), made: None }
}

/// `createdByCommand`: the absolute paths `command` sets out to create, wherever its `cd`s take it.
pub fn created_by_command(command: &str, cwd: &str) -> Vec<String> {
    let made: Rc<RefCell<Vec<String>>> = Rc::default();
    let mut st = St { cwd: Some(resolve_abs(cwd)), made: Some(made.clone()), ..initial_state(command, None) };
    judge_script(&parse(command), &mut st);
    made.take()
}

/// `rmGuardRefusal`: refused when the parser finds a danger, or when the floor refuses and the proof fails.
pub fn rm_guard_refusal(command: &str, scope: Option<&Scope>) -> Reason {
    let floor = legacy_refusal(command, scope);
    let script = parse(command);
    let parsed = if script.errors { Some(REASON_UNPARSED) } else { judge_script(&script, &mut initial_state(command, scope)) };
    parsed.or_else(|| floor.filter(|_| !crate::rm_proof::proven_safe(command, scope)))
}
