//! `rm-guard.ts`, the rm guard of `auto-apply`. The parser reads the command as
//! the shell would and refuses every recursive or forced rm on something the
//! turn does not own; the text floor stays under it, so a form the parser
//! misreads never gets through where the floor stopped it.

use std::cell::Cell;
use std::rc::Rc;

use super::js::{self, re};
use super::push::{self, REASON_PUSH};
use super::rm_allow::{self, REASON_FORCED, REASON_ROOT};
use super::rm_opaque as opaque;
use super::rm_stdin::{self as stdin, Feed};
use super::TurnScope;
use crate::shell::{self, parse, s, u, Command, List, Node, NodeKind, Part, Redirect, Script, Statement, Word, U};

const REASON_UNRESOLVED: &str = "rm con un bersaglio o un'opzione che non si risolve in un percorso letterale"; // allow-italian: the refusal the model reads
const REASON_OPAQUE: &str = "comando dal nome non letterale con opzioni -r/-f o bersagli fuori dal progetto: non si sa cosa esegue"; // allow-italian: the refusal the model reads
pub const REASON_UNPARSED: &str = "comando che non si riesce ad analizzare"; // allow-italian: the refusal the model reads
/// Array assignments handed to a command, each read again inside the one before.
const MAX_ARRAY_NESTING: u32 = 4;
/// How many times one command may hand text on stdin to a shell: each is judged
/// again, and shells inside that text multiply.
const MAX_FED_SHELLS: u32 = 64;
/// Values one word may expand to through braces: past it the word is not read
/// (JavaScript would run out of memory there).
const MAX_BRACE_VALUES: usize = 4096;
/// Targets of one command past which they are not judged: each is system calls.
const MAX_TARGETS: usize = 100_000;

const SHELLS: [&str; 5] = ["sh", "bash", "zsh", "dash", "ksh"];
/// Commands that run the command named in their arguments.
const LAUNCHERS: [&str; 22] = [
    "sudo", "doas", "env", "nohup", "nice", "ionice", "timeout", "gtimeout", "xargs", "find", "parallel", "command", "builtin", "exec", "stdbuf",
    "setsid", "caffeinate", "taskpolicy", "chrt", "flock", "unbuffer", "watch",
];
const SOURCE_COMMANDS: [&str; 2] = ["source", "."];
/// Commands that feed rm targets nobody wrote in the command line.
const TARGET_FEEDERS: [&str; 3] = ["xargs", "find", "parallel"];
/// rm options that remove nothing more than plain `rm` does.
const HARMLESS_LONG: [&str; 7] = ["interactive", "verbose", "dir", "one-file-system", "preserve-root", "help", "version"];

type Verdict = Option<&'static str>;

#[derive(Clone)]
struct State<'a> {
    /// Where a relative path lands; `None` once a `cd` went somewhere unnamed.
    cwd: Option<String>,
    /// The command assigns HOME, TMPDIR or TMP: their value is unknown.
    env_tainted: bool,
    source: Rc<[u16]>,
    /// The command as the agent wrote it.
    root: &'a str,
    arrays: u32,
    /// The text on stdin at this point, as far as the command shows it.
    stdin: Rc<[Feed]>,
    /// Shells fed from stdin so far, one count for the whole command.
    fed: Rc<Cell<u32>>,
    /// Where the nearest redirect list after a compound command starts.
    redirect_at: Option<usize>,
    scope: Option<&'a TurnScope>,
}

fn env_value(name: &str, state: &State) -> Option<String> {
    if state.env_tainted || !["HOME", "TMPDIR", "TMP"].contains(&name) {
        return None;
    }
    let value = if name == "HOME" { Some(js::home()) } else { std::env::var_os(name).map(|v| v.to_string_lossy().into_owned()) };
    value.filter(|v| js::is_absolute(v))
}

fn has_rm(text: &str) -> bool {
    re!(r"(?-u:\b)rm(?-u:\b)").is_match(text)
}

fn has_rm_units(text: &[u16]) -> bool {
    has_rm(&s(text))
}

fn mentions_rm(state: &State) -> bool {
    has_rm(state.root)
}

fn plain_parameter(part: &Part) -> Option<U> {
    match part {
        Part::Simple { text } => Some(shell::slice(text, 1, text.len()).to_vec()),
        Part::Param(p) => {
            let fancy = p.operator.as_ref().is_some_and(|o| !o.is_empty()) || p.index.is_some() || p.indirect || p.length || p.slice.is_some() || p.replace.is_some();
            (!fancy).then(|| p.parameter.clone())
        }
        _ => None,
    }
}

/// The value the shell gives `word`, or `None` when it depends on an expansion
/// the guard does not resolve.
fn literal_word(word: &Word, state: &State) -> Option<String> {
    word_values(word, state, false).and_then(|v| v.into_iter().next())
}

/// `{a,b}` with plain names only.
fn brace_alternatives(text: &[u16]) -> Option<Vec<U>> {
    let inner = s(shell::slice(text, 1, text.len().saturating_sub(1)));
    let plain = re!(r"^([A-Za-z0-9_+][A-Za-z0-9_.+-]*)?(,([A-Za-z0-9_+][A-Za-z0-9_.+-]*)?)+$").is_match(&inner) && !inner.contains("..");
    plain.then(|| inner.split(',').map(u).collect())
}

/// Every value the shell gives `word`; with `braces`, one per `{a,b}` alternative.
fn word_values(word: &Word, state: &State, braces: bool) -> Option<Vec<String>> {
    let fallback;
    let parts: &[Part] = match word.parts() {
        Some(parts) => parts,
        None => {
            fallback = [Part::Literal { value: word.value(), text: word.text.clone() }];
            &fallback
        }
    };
    let mut outs: Vec<U> = vec![U::new()];
    let mut size = 0usize;
    for (i, part) in parts.iter().enumerate() {
        let pieces = if let Part::Brace { text, .. } = part {
            if !braces {
                return None;
            }
            brace_alternatives(text)?
        } else {
            // `$$` is the pid, digits only: it can neither split nor climb.
            vec![literal_part(part, i == 0, state)?]
        };
        let longest = pieces.iter().map(Vec::len).max().unwrap_or(0);
        size = size.saturating_add(longest);
        let count = outs.len().saturating_mul(pieces.len());
        if count > MAX_BRACE_VALUES || count.saturating_mul(size) > 4_000_000 {
            return None;
        }
        if let [piece] = pieces.as_slice() {
            for o in &mut outs {
                o.extend_from_slice(piece);
            }
        } else {
            outs = outs.iter().flat_map(|o| pieces.iter().map(move |a| [o.as_slice(), a.as_slice()].concat())).collect();
        }
    }
    Some(outs.iter().map(|o| s(o)).collect())
}

/// The value of one part; `leading` says it starts the word.
fn literal_part(part: &Part, leading: bool, state: &State) -> Option<U> {
    match part {
        Part::Literal { value, text } => {
            if value.iter().any(|&c| matches!(c, 42 | 63 | 91)) {
                return None;
            }
            if !text.contains(&u16::from(b'~')) {
                return Some(value.clone());
            }
            let home = if leading && re!(r"^~(/|$)").is_match(&s(text)) { env_value("HOME", state) } else { None };
            home.map(|h| {
                let mut out = u(&h);
                out.extend_from_slice(shell::slice(value, 1, value.len()));
                out
            })
        }
        Part::SingleQuoted { value, .. } | Part::AnsiC { value, .. } => Some(value.clone()),
        Part::DoubleQuoted { parts, .. } => {
            let mut out = U::new();
            for child in parts {
                if let Part::Literal { value, .. } = child {
                    out.extend_from_slice(value);
                    continue;
                }
                let value = parameter_value(child, leading && out.is_empty(), state)?;
                out.extend(value);
            }
            Some(out)
        }
        _ => {
            let value = parameter_value(part, leading, state)?;
            // Unquoted, a value with blanks or glob characters would split or expand.
            (!re!(r"[%s*?\[]").is_match(&s(&value))).then_some(value)
        }
    }
}

/// A leading HOME / TMPDIR / TMP, or `$$` past the start.
fn parameter_value(part: &Part, leading: bool, state: &State) -> Option<U> {
    let name = s(&plain_parameter(part)?);
    if name == "$" && !leading {
        return Some(u("1"));
    }
    if leading {
        env_value(&name, state).map(|v| u(&v))
    } else {
        None
    }
}

/// The real path `rm` acts on: links in the parents followed, and the last
/// component too when the target ends in `/` or `/.`.
fn real_target(abs: &str, follow_last: bool) -> Option<String> {
    let mut head = abs.to_string();
    let mut tail: Vec<String> = Vec::new();
    if !follow_last && abs != "/" {
        tail.push(js::basename(abs).to_string());
        head = js::dirname(abs);
    }
    while head != "/" && head != "." && !js::exists(&head) {
        tail.insert(0, js::basename(&head).to_string());
        head = js::dirname(&head);
        // A path this deep is not one: each step is a system call.
        if tail.len() > 2_000 {
            return None;
        }
    }
    let real = js::realpath(&head)?;
    let mut all = vec![real.as_str()];
    all.extend(tail.iter().map(String::as_str));
    Some(js::join(&all))
}

/// A trailing `/` or `/.` makes rm act on what the last component points to.
fn follows_last(target: &str) -> bool {
    target.ends_with('/') || target.ends_with("/.")
}

fn absolute_target(target: &str, cwd: Option<&str>) -> Option<String> {
    if js::is_absolute(target) {
        return Some(js::resolve(&[target]));
    }
    cwd.map(|c| js::resolve(&[c, target]))
}

fn temp_root(path: &str) -> bool {
    re!(r"^(/tmp|/private/tmp|/var/folders|/private/var/folders)/%.+$").is_match(path)
}

fn owned(path: &str, scope: Option<&TurnScope>, include_created: bool) -> bool {
    if temp_root(path) {
        return true;
    }
    let worktree = scope.and_then(|s| s.worktree_root.as_deref());
    let folders: &[String] = scope.map_or(&[], |s| &s.deletable_folders);
    if include_created && (rm_allow::build_output_in_worktree(path, worktree) || rm_allow::under_erasable_folder(path, folders)) {
        return true;
    }
    if let Some(temp) = scope.and_then(|s| s.temp_dir.as_deref()).filter(|t| !t.is_empty()) {
        if rm_allow::inside_dir(path, temp) {
            return true;
        }
        // The real folder counts only while it is still a temp folder (macOS: /var -> /private/var).
        if real_target(&js::resolve(&[temp]), true).is_some_and(|real| temp_root(&real) && rm_allow::inside_dir(path, &real)) {
            return true;
        }
    }
    include_created && scope.is_some_and(|s| s.created_paths.iter().any(|c| c == path || real_target(c, false).as_deref() == Some(path)))
}

/// A literal path, followed through symlinks, that the turn owns.
fn target_allowed(target: &str, cwd: Option<&str>, scope: Option<&TurnScope>) -> bool {
    if target.split('/').any(|p| p == "..") {
        return false;
    }
    let Some(abs) = absolute_target(target, cwd) else { return false };
    let real = real_target(&abs, follows_last(target));
    real.is_some_and(|real| owned(&abs, scope, true) && owned(&real, scope, true))
}

struct Glob {
    dir: String,
    prefix: String,
}

/// An unquoted glob that only widens the last component past a literal prefix.
fn glob_target(word: &Word) -> Option<Glob> {
    let value = match word.parts() {
        Some(parts) => {
            let mut out = U::new();
            for part in parts {
                let Part::Literal { value, .. } = part else { return None };
                out.extend_from_slice(value);
            }
            s(&out)
        }
        None => s(&word.value()),
    };
    if value.contains('~') || value.ends_with('/') {
        return None;
    }
    let (dir, last) = match value.rfind('/') {
        None => (".", value.as_str()),
        Some(0) => ("/", value.get(1..)?),
        Some(i) => (value.get(..i)?, value.get(i + 1..)?),
    };
    let glob = |c: char| matches!(c, '*' | '?' | '[');
    if dir.contains(glob) {
        return None;
    }
    let prefix = last.get(..last.find(glob)?)?;
    (!prefix.starts_with('.')).then(|| Glob { dir: dir.to_string(), prefix: prefix.to_string() })
}

fn glob_allowed(glob: &Glob, cwd: Option<&str>, scope: Option<&TurnScope>) -> bool {
    if glob.dir.split('/').any(|p| p == "..") {
        return false;
    }
    let Some(dir) = absolute_target(&glob.dir, cwd) else { return false };
    let Some(real) = real_target(&dir, true) else { return false };
    owned(&js::join(&[&dir, &glob.prefix]), scope, false) && owned(&js::join(&[&real, &glob.prefix]), scope, false)
}

fn is_root_or_home(target: &str, cwd: Option<&str>) -> bool {
    let Some(abs) = absolute_target(target, cwd) else { return false };
    let home = js::resolve(&[&js::home()]);
    let real = real_target(&abs, follows_last(target));
    [Some(abs), real].iter().flatten().any(|p| p == "/" || *p == home)
}

/// Whether an rm option removes more than plain `rm` would.
fn harmful_option(option: &str) -> bool {
    if !option.starts_with("--") {
        return !re!(r"^-[idvI]+$").is_match(option);
    }
    // GNU accepts any unambiguous prefix of a long option.
    let name = option.get(2..).unwrap_or("").split('=').next().unwrap_or("");
    !HARMLESS_LONG.iter().any(|o| o.starts_with(name))
}

/// The verdict on one rm invocation. `feeder`: its targets come from xargs or find.
fn rm_verdict(args: &[Word], state: &State, cwd: Option<&str>, feeder: bool) -> Verdict {
    let mut harmful = false;
    let mut unresolved = feeder;
    let mut options_over = false;
    let mut targets: Vec<String> = Vec::new();
    let mut globs: Vec<Glob> = Vec::new();
    for word in args {
        let values = word_values(word, state, true);
        if values.is_none() && (options_over || !s(&word.value()).starts_with('-')) {
            if let Some(glob) = glob_target(word) {
                globs.push(glob);
                continue;
            }
        }
        let Some(values) = values else {
            harmful = true;
            unresolved = true;
            continue;
        };
        let single = values.len() == 1;
        let value = values.first().map_or("", String::as_str);
        // `-{r,f}` would reach rm as options.
        if values.len() > 1 && !options_over && values.iter().any(|v| v.starts_with('-')) {
            harmful = true;
            unresolved = true;
            continue;
        }
        if single && !options_over && value == "--" {
            options_over = true;
            continue;
        }
        if single && !options_over && value.encode_utf16().count() > 1 && value.starts_with('-') {
            harmful = harmful || harmful_option(value);
            continue;
        }
        targets.extend(values.into_iter().filter(|v| !v.is_empty()));
        // Each target is system calls: an unbounded list is not judged.
        if targets.len() > MAX_TARGETS {
            shell::give_up();
            return Some(REASON_UNPARSED);
        }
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
    let allowed = targets.iter().all(|t| target_allowed(t, cwd, state.scope)) && globs.iter().all(|g| glob_allowed(g, cwd, state.scope));
    (!allowed).then_some(REASON_FORCED)
}

/// Every `$(…)`, backtick and `<(…)` in these words runs too.
fn judge_nested(words: &[Option<&Word>], state: &State) -> Verdict {
    let mut scripts: Vec<&Script> = Vec::new();
    for word in words.iter().flatten() {
        opaque::nested_scripts(word.parts().unwrap_or(&[]), &mut scripts);
    }
    for script in scripts {
        if let Some(v) = judge_script(script, &mut state.clone()) {
            return Some(v);
        }
    }
    let stranded: Vec<Option<U>> = words.iter().map(|w| w.and_then(opaque::stranded_substitution)).collect();
    for source in stranded.into_iter().flatten() {
        if let Some(v) = judge_source(&source, state) {
            return Some(v);
        }
    }
    if words.iter().flatten().any(|w| opaque::hidden_code(w.parts().unwrap_or(&[]), false)) {
        return Some(REASON_UNPARSED);
    }
    // Text bash reads again as arithmetic or as a pattern is not cleared when it names rm.
    if words.iter().flatten().any(|w| opaque::opaque_parts(w.parts().unwrap_or(&[])) && has_rm_units(&w.text)) {
        return Some(REASON_UNRESOLVED);
    }
    None
}

/// What is left of a node once its code was judged harmless.
fn mentions_rm_in(pos: usize, end: usize, state: &State) -> Verdict {
    has_rm_units(shell::slice(&state.source, pos, end)).then_some(REASON_UNRESOLVED)
}

/// `declare -a x=($(…))`: the parser keeps such an argument as text, bash expands it.
fn judge_array_arguments(args: &[Word], state: &State) -> Verdict {
    for word in args {
        if !opaque::assigns_array(&word.text) {
            continue;
        }
        if state.arrays >= MAX_ARRAY_NESTING {
            return Some(REASON_UNPARSED);
        }
        let mut inner = state.clone();
        inner.arrays += 1;
        if let Some(v) = judge_source(&word.text, &inner) {
            return Some(v);
        }
    }
    None
}

/// A command nobody can name, run with arguments that look destructive.
fn judge_opaque_run(args: &[Word], state: &State, cwd: Option<&str>) -> Verdict {
    opaque::looks_destructive(args, &|w| literal_word(w, state), &|t| target_allowed(t, cwd, state.scope), cwd).then_some(REASON_OPAQUE)
}

fn join_units(words: &[U]) -> U {
    words.join(&u16::from(b' '))
}

/// Code given as words that are not all literal.
fn judge_opaque_source(words: &[Word], state: &State) -> Verdict {
    let source = join_units(&words.iter().map(opaque::word_skeleton).collect::<Vec<_>>());
    let script = parse(&source);
    let mut verdict = None;
    if script.errors.is_empty() {
        verdict = judge_script(&script, &mut state.clone());
    }
    verdict.or_else(|| (words.iter().any(|w| literal_word(w, state).is_none()) && mentions_rm(state)).then_some(REASON_UNRESOLVED))
}

/// Shell code handed over as a string.
fn judge_source(source: &[u16], state: &State) -> Verdict {
    let Some(_frame) = shell::enter() else { return Some(REASON_UNPARSED) };
    let script = parse(source);
    if !script.errors.is_empty() {
        return Some(REASON_UNPARSED);
    }
    judge_script(&script, &mut state.clone())
}

fn without_stdin() -> Rc<[Feed]> {
    Rc::from([])
}

/// The text a shell reads from stdin, judged as the commands it is. Text the
/// guard could not read in full is judged for what it shows, and refused when
/// the command names rm, quotes and backslashes inside the name put aside.
fn judge_stdin(state: &State) -> Verdict {
    for feed in state.stdin.iter() {
        state.fed.set(state.fed.get().saturating_add(1));
        if state.fed.get() > MAX_FED_SHELLS || feed.too_long {
            return Some(REASON_UNPARSED);
        }
        let Some(_frame) = shell::enter() else { return Some(REASON_UNPARSED) };
        let script = parse(&feed.source);
        if !script.errors.is_empty() {
            if feed.known {
                return Some(REASON_UNPARSED);
            }
        } else {
            let mut inner = state.clone();
            inner.stdin = without_stdin();
            if let Some(v) = judge_script(&script, &mut inner) {
                return Some(v);
            }
        }
        if !feed.known && has_rm(&state.root.replace(['\'', '"', '\\'], "")) {
            return Some(REASON_UNRESOLVED);
        }
    }
    None
}

/// Judges what runs under these redirects: their own words, then `run` with the
/// text they put on stdin.
fn judge_redirected<'a>(redirects: &[Redirect], state: &mut State<'a>, run: impl FnOnce(&mut State<'a>) -> Verdict) -> Verdict {
    let words = stdin::redirect_words(redirects);
    if let Some(v) = judge_nested(&words.iter().map(Some).collect::<Vec<_>>(), state) {
        return Some(v);
    }
    // `state` is shared with what follows (a `cd` in a group stays): put back what is only true in here.
    let (stdin_before, redirect_before) = (state.stdin.clone(), state.redirect_at);
    if let Some(own) = stdin::redirect_feeds(redirects, &|w| literal_word(w, state)) {
        state.stdin = own.into();
    }
    state.redirect_at = redirects.first().map(|r| r.pos).or(redirect_before);
    let inside = run(state);
    state.stdin = stdin_before;
    state.redirect_at = redirect_before;
    inside
}

/// `(( … )) > f`: the parser gives such a node the position and the text of what
/// follows the redirect. The real one ends where the redirects start, so every
/// `((` before them that reads as one arithmetic command up to there is judged:
/// the real one is always among those.
fn judge_displaced_arithmetic(state: &State) -> Verdict {
    let mut before = shell::slice(&state.source, 0, state.redirect_at.unwrap_or(0));
    while let Some((&last, rest)) = before.split_last() {
        if !shell::js_space(last) {
            break;
        }
        before = rest;
    }
    let mut found = false;
    for at in (0..before.len().saturating_sub(1)).rev() {
        if before.get(at..at + 2) != Some(&[40, 40]) {
            continue;
        }
        let text = before.get(at..).unwrap_or(&[]);
        let script = parse(text);
        if shell::blown() {
            return Some(REASON_UNPARSED);
        }
        let real = script.errors.is_empty()
            && script.commands.first().is_some_and(|st| matches!(st.command.kind, NodeKind::ArithmeticCommand { .. }) && st.command.end == text.len());
        if !real {
            continue;
        }
        found = true;
        let mut inner = state.clone();
        inner.redirect_at = None;
        if let Some(v) = judge_script(&script, &mut inner) {
            return Some(v);
        }
    }
    (!found).then_some(REASON_UNPARSED)
}

fn change_dir(args: &[Word], state: &mut State, name: &str) {
    if name == "popd" {
        state.cwd = None;
        return;
    }
    let Some(first) = args.iter().find(|w| !re!(r"^-[LPe@]+$").is_match(&s(&w.value()))) else {
        state.cwd = env_value("HOME", state);
        return;
    };
    state.cwd = match literal_word(first, state) {
        Some(dir) if dir != "-" => {
            if js::is_absolute(&dir) {
                Some(js::resolve(&[&dir]))
            } else {
                state.cwd.as_deref().map(|c| js::resolve(&[c, &dir]))
            }
        }
        _ => None,
    };
}

/// Where a shell's own options end and whether `-c` was among them; with `-s`
/// the operands are only arguments and the code comes from stdin.
fn shell_operand(args: &[Word], state: &State) -> (usize, bool, bool) {
    let mut inline = false;
    let mut reads_stdin = false;
    let mut i = 0;
    while let Some(word) = args.get(i) {
        let Some(value) = literal_word(word, state) else { break };
        if value == "--" || value == "-" {
            i += 1;
            break;
        }
        if !re!(r"^[-+]%.").is_match(&value) {
            break;
        }
        if value.starts_with("--") {
            if value == "--rcfile" || value == "--init-file" {
                i += 1;
            }
            i += 1;
            continue;
        }
        if re!(r"^-[a-zA-Z]*c").is_match(&value) {
            inline = true;
        }
        if re!(r"^-[a-zA-Z]*s").is_match(&value) {
            reads_stdin = true;
        }
        if value.ends_with(['o', 'O']) {
            i += 1;
        }
        i += 1;
    }
    (i, inline, reads_stdin && !inline)
}

fn judge_shell(args: &[Word], state: &State) -> Verdict {
    let (index, inline, reads_stdin) = shell_operand(args, state);
    let Some(operand) = args.get(index) else { return judge_stdin(state) };
    let value = literal_word(operand, state);
    if reads_stdin || (!inline && value.as_deref().is_none_or(stdin::names_stdin)) {
        if let Some(v) = judge_stdin(state) {
            return Some(v);
        }
    }
    // `bash -c "$C"`, `bash <(echo rm …)`: the code that will run is not in the command.
    let Some(value) = value else {
        return if inline {
            judge_opaque_source(std::slice::from_ref(operand), state)
        } else {
            mentions_rm(state).then_some(REASON_UNRESOLVED)
        };
    };
    if inline {
        judge_source(&u(&value), state)
    } else {
        None
    }
}

/// `env -S '…'` splits its string into the command it runs; `None` when there is none.
fn judge_env_split(args: &[Word], state: &State) -> Option<Verdict> {
    let at = args.iter().position(|w| re!(r"^(-[a-zA-Z]*S|--split-string)").is_match(&s(&w.value())))?;
    let value = s(&args.get(at)?.value());
    let attached = re!(r"^(-[a-zA-Z]*S|--split-string=?)").replace(&value, "").into_owned();
    let words: Option<Vec<String>> = args.iter().skip(at + 1).map(|w| literal_word(w, state)).collect();
    let Some(words) = words else { return Some(mentions_rm(state).then_some(REASON_UNRESOLVED)) };
    let code: Vec<String> = std::iter::once(attached).chain(words).filter(|w| !w.is_empty()).collect();
    Some(judge_source(&u(&code.join(" ")), state))
}

fn with_cwd<'a>(state: &State<'a>, cwd: Option<&str>) -> State<'a> {
    let mut inner = state.clone();
    inner.cwd = cwd.map(str::to_string);
    inner
}

/// The verdict on `name args…` run by the shell or by a launcher in front of it.
fn judge_invocation(name: &str, args: &[Word], state: &State, cwd: Option<&str>, feeder: bool) -> Verdict {
    let Some(_frame) = shell::enter() else { return Some(REASON_UNPARSED) };
    if name == "rm" {
        return rm_verdict(args, state, cwd, feeder);
    }
    if name == "ssh" {
        return judge_ssh(args, state, false);
    }
    if SHELLS.contains(&name) {
        return judge_shell(args, &with_cwd(state, cwd));
    }
    if name == "eval" {
        let code: Option<Vec<String>> = args.iter().map(|w| literal_word(w, state)).collect();
        return match code {
            None => judge_opaque_source(args, &with_cwd(state, cwd)),
            Some(code) => judge_source(&u(&code.join(" ")), &with_cwd(state, cwd)),
        };
    }
    if SOURCE_COMMANDS.contains(&name) {
        let Some(first) = args.first() else { return None };
        return match literal_word(first, state) {
            Some(file) if stdin::names_stdin(&file) => judge_stdin(&with_cwd(state, cwd)),
            Some(_) => None,
            None => mentions_rm(state).then_some(REASON_UNRESOLVED),
        };
    }
    if opaque::evaluated_argument_code(name, args) {
        return Some(REASON_UNPARSED);
    }
    if !LAUNCHERS.contains(&name) {
        return None;
    }
    if name == "env" {
        if let Some(verdict) = judge_env_split(args, state) {
            return verdict;
        }
    }
    let found = args.iter().enumerate().find_map(|(i, w)| {
        let value = literal_word(w, state)?;
        let inner = js::basename(&value).to_string();
        let known = inner == "rm"
            || inner == "ssh"
            || inner == "eval"
            || SHELLS.contains(&inner.as_str())
            || LAUNCHERS.contains(&inner.as_str())
            || opaque::evaluates_arguments(&inner);
        known.then_some((i, inner))
    });
    // `env $X -rf /etc`: an opaque word where the command goes.
    let Some((at, inner)) = found else {
        let index = opaque::opaque_command_index(name, args, &|w| literal_word(w, state))?;
        return judge_opaque_run(args.get(index + 1..).unwrap_or(&[]), state, cwd);
    };
    // `env -C dir`, `sudo -D dir`: the command does not run where the shell is.
    let moved = args.iter().take(at).any(|w| re!(r"^(-C|-D|--chdir)").is_match(&s(&w.value())));
    let rest = args.get(at + 1..).unwrap_or(&[]);
    judge_invocation(&inner, rest, state, if moved { None } else { cwd }, feeder || TARGET_FEEDERS.contains(&name))
}

fn plain_parts(parts: &[Part]) -> bool {
    parts.iter().all(|part| match part {
        Part::SingleQuoted { .. } | Part::AnsiC { .. } => true,
        Part::Literal { text, .. } => !text.iter().any(|&c| matches!(c, 126 | 42 | 63 | 91)),
        Part::DoubleQuoted { parts, .. } => parts.iter().all(|c| matches!(c, Part::Literal { .. })),
        _ => false,
    })
}

/// The text of a word with no expansion in it.
fn plain_word(word: &Word, state: &State) -> Option<String> {
    let plain = match word.parts() {
        Some(parts) => plain_parts(parts),
        None => !word.text.iter().any(|&c| matches!(c, 126 | 42 | 63 | 91)),
    };
    plain.then(|| literal_word(word, state)).flatten()
}

/// `ssh [options] host command…`: the remote shell parses the joined arguments
/// again. Where the host ends is not read, so every suffix is judged.
fn judge_ssh(args: &[Word], state: &State, may_prove: bool) -> Verdict {
    if may_prove {
        let values: Option<Vec<String>> = args.iter().map(|w| plain_word(w, state)).collect();
        if values.is_some_and(|v| rm_allow::prove_ssh_rm(&v, state.scope)) {
            return None;
        }
    }
    let words: Vec<Option<String>> = args.iter().map(|w| literal_word(w, state)).collect();
    let mut remote = state.clone();
    remote.cwd = None;
    remote.redirect_at = None;
    remote.scope = None;
    let remote_words = opaque::ssh_remote_words(args, &|w| literal_word(w, state));
    // With no command the remote login shell runs what it reads.
    if remote_words.is_empty() {
        if let Some(v) = judge_stdin(&remote) {
            return Some(v);
        }
    }
    if words.iter().any(Option::is_none) {
        if mentions_rm(state) {
            return Some(REASON_UNRESOLVED);
        }
        // Only an opaque command word on the remote side is judged here, and the text sent to it.
        if remote_words.is_empty() {
            return None;
        }
        return judge_opaque_source(remote_words, &remote).filter(|v| *v == REASON_OPAQUE || !state.stdin.is_empty());
    }
    let words: Vec<U> = words.into_iter().flatten().map(|w| u(&w)).collect();
    for k in 0..words.len() {
        let source = join_units(words.get(k..).unwrap_or(&[]));
        let script = parse(&source);
        if !script.errors.is_empty() || shell::blown() {
            return Some(REASON_UNPARSED);
        }
        if let Some(v) = judge_script(&script, &mut remote.clone()) {
            return Some(v);
        }
    }
    None
}

fn judge_command(command: &Command, state: &mut State) -> Verdict {
    // `a[$(…)]=1`: bash expands the index of an assignment too.
    let indexes: Vec<Option<Word>> = command
        .prefix
        .iter()
        .map(|a| {
            a.index.as_ref().map(|index| {
                let parts = a.index_word.as_ref().and_then(Word::parts).map(|p| Rc::new(p.to_vec()));
                Word::fixed(index.clone(), a.pos, a.end, parts)
            })
        })
        .collect();
    // `x=($(…))`: the elements of an array are expanded when it is assigned.
    let elements: Vec<&Word> = command.prefix.iter().flat_map(|a| a.array.iter().flatten()).collect();
    let redirected = stdin::redirect_words(&command.redirects);
    let words: Vec<Option<&Word>> = std::iter::once(command.name.as_ref())
        .chain(command.suffix.iter().map(Some))
        .chain(command.prefix.iter().map(|a| a.value.as_ref()))
        .chain(indexes.iter().map(Option::as_ref))
        .chain(elements.iter().map(|w| Some(*w)))
        .chain(redirected.iter().map(Some))
        .collect();
    // An index, or an element `[i]=v`, is arithmetic: text with code in it is not read.
    let evaluated = indexes.iter().any(|w| opaque::literal_code(w.as_ref()))
        || elements.iter().filter(|w| w.text.first() == Some(&u16::from(b'['))).any(|w| opaque::literal_code(Some(w)));
    let nested = judge_nested(&words, state)
        .or_else(|| judge_array_arguments(&command.suffix, state))
        .or_else(|| evaluated.then_some(REASON_UNPARSED));
    if nested.is_some() {
        return nested;
    }
    let name_word = command.name.as_ref()?;
    if !state.scope.is_some_and(|s| s.leased_push_is_reviewed) {
        let typed: Vec<String> = std::iter::once(name_word).chain(command.suffix.iter()).map(|w| s(&w.value())).collect();
        if push::rewrites_remote(&typed) {
            return Some(REASON_PUSH);
        }
    }
    // A command word that is not a literal can be anything, rm included.
    let Some(name_value) = literal_word(name_word, state) else {
        return if has_rm_units(shell::slice(&state.source, command.pos, command.end)) {
            Some(REASON_UNRESOLVED)
        } else if name_word.text == u("[") {
            // A lone `[` is `test`.
            None
        } else {
            judge_opaque_run(&command.suffix, state, state.cwd.as_deref())
        };
    };
    let name = js::basename(&name_value);
    let args = &command.suffix;
    if ["cd", "pushd", "popd"].contains(&name) {
        change_dir(args, state, name);
        return None;
    }
    let mut fed = state.clone();
    if let Some(own) = stdin::redirect_feeds(&command.redirects, &|w| literal_word(w, state)) {
        fed.stdin = own.into();
    }
    if name == "ssh" {
        return judge_ssh(args, &fed, command.redirects.is_empty());
    }
    judge_invocation(name, args, &fed, state.cwd.as_deref(), false)
}

/// A shell at the end of a pipe runs whatever the pipe writes.
fn shell_fed_by_pipe(node: &Node, state: &State) -> bool {
    let NodeKind::Command(command) = &node.kind else { return false };
    let Some(name_word) = &command.name else { return false };
    let value = s(&name_word.value());
    let name = js::basename(&value);
    if !SHELLS.contains(&name) && !SOURCE_COMMANDS.contains(&name) {
        return false;
    }
    let (index, inline, _) = shell_operand(&command.suffix, state);
    let reads_stdin = !inline && (command.suffix.get(index).is_none() || SOURCE_COMMANDS.contains(&name));
    reads_stdin && mentions_rm(state)
}

#[derive(Clone, Copy)]
enum Body<'a> {
    List(&'a List),
    Node(&'a Node),
}

fn judge_branches(bodies: &[Body], state: &mut State) -> Verdict {
    for body in bodies {
        let mut branch = state.clone();
        let verdict = match body {
            Body::List(list) => judge_statements(&list.commands, &mut branch),
            Body::Node(node) => judge_node(node, &mut branch),
        };
        if verdict.is_some() {
            return verdict;
        }
        // A cd that may or may not have run leaves the cwd unknown.
        if branch.cwd != state.cwd {
            state.cwd = None;
        }
    }
    None
}

fn judge_statements(statements: &[Statement], state: &mut State) -> Verdict {
    statements.iter().find_map(|st| judge_statement(st, state))
}

fn judge_statement(st: &Statement, state: &mut State) -> Verdict {
    let Some(_frame) = shell::enter() else { return Some(REASON_UNPARSED) };
    judge_redirected(&st.redirects, state, |state| judge_node(&st.command, state))
}

fn judge_node(node: &Node, state: &mut State) -> Verdict {
    let Some(_frame) = shell::enter() else { return Some(REASON_UNPARSED) };
    let words = |list: &[Word], state: &State| judge_nested(&list.iter().map(Some).collect::<Vec<_>>(), state);
    match &node.kind {
        NodeKind::Statement(st) => judge_statement(st, state),
        NodeKind::Command(command) => judge_command(command, state),
        NodeKind::Pipeline { commands, .. } => {
            let mut piped = state.stdin.clone();
            for (i, element) in commands.iter().enumerate() {
                if i > 0 && shell_fed_by_pipe(element, state) {
                    return Some(REASON_UNRESOLVED);
                }
                let mut each = state.clone();
                each.stdin = piped.clone();
                if let Some(v) = judge_node(element, &mut each) {
                    return Some(v);
                }
                if i + 1 < commands.len() {
                    piped = Rc::from([stdin::output_feed(element, &piped, &|w| literal_word(w, state))]);
                }
            }
            None
        }
        NodeKind::AndOr { commands, .. } => commands.iter().find_map(|child| judge_node(child, state)),
        NodeKind::CompoundList(list) => judge_statements(&list.commands, state),
        NodeKind::Subshell { body } => judge_statements(&body.commands, &mut state.clone()),
        NodeKind::BraceGroup { body } => judge_statements(&body.commands, state),
        NodeKind::If { clause, then, other } => {
            let mut bodies = vec![Body::List(clause), Body::List(then)];
            bodies.extend(other.as_deref().map(Body::Node));
            judge_branches(&bodies, state)
        }
        NodeKind::While { clause, body, .. } => judge_branches(&[Body::List(clause), Body::List(body)], state),
        NodeKind::For { wordlist, body, .. } | NodeKind::Select { wordlist, body, .. } => {
            words(wordlist, state).or_else(|| judge_branches(&[Body::List(body)], state))
        }
        NodeKind::Case { word, items } => {
            let bodies: Vec<Body> = items.iter().map(|i| Body::List(&i.body)).collect();
            let patterns: Vec<Option<&Word>> = items.iter().flat_map(|i| i.pattern.iter().map(Some)).collect();
            judge_nested(&[Some(word)], state).or_else(|| judge_nested(&patterns, state)).or_else(|| judge_branches(&bodies, state))
        }
        NodeKind::ArithmeticFor { initialize, test, update, body } => {
            let header: Vec<Word> = [initialize, test, update]
                .into_iter()
                .filter_map(|e| e.as_ref().and_then(|e| e.get()))
                .map(|tree| {
                    let (pos, end) = tree.nodes.get(tree.root).map_or((0, 0), |n| (n.pos, n.end));
                    arithmetic_word(Some(tree), shell::slice(&state.source, pos, end).to_vec())
                })
                .collect();
            words(&header, state).or_else(|| judge_branches(&[Body::List(body)], state))
        }
        NodeKind::TestCommand { expression } => {
            let tested: Vec<Option<&Word>> = opaque::test_words(expression).into_iter().map(Some).collect();
            judge_nested(&tested, state)
                .or_else(|| opaque::test_arithmetic_words(expression).into_iter().any(|w| opaque::literal_code(Some(w))).then_some(REASON_UNPARSED))
                .or_else(|| mentions_rm_in(node.pos, node.end, state))
        }
        NodeKind::ArithmeticCommand { expression } => {
            // Past the redirect another `((` may start there, in code whose errors only the nested script knows.
            let opens = shell::slice(&state.source, node.pos, node.pos + 2) == u("((");
            if !opens || state.redirect_at.is_some_and(|at| node.pos >= at) {
                return judge_displaced_arithmetic(state);
            }
            let word = arithmetic_word(expression.get(), expression.body().to_vec());
            judge_nested(&[Some(&word)], state).or_else(|| mentions_rm_in(node.pos, node.end, state))
        }
        NodeKind::Function { body, redirects, .. } | NodeKind::Coproc { body, redirects, .. } => {
            judge_redirected(redirects, state, |state| judge_branches(&[Body::Node(body)], state))
        }
    }
}

/// An arithmetic expression outside a word, as the word `$(( … ))` it reads like.
fn arithmetic_word(tree: Option<&shell::Arith>, text: U) -> Word {
    let part = Part::Arithmetic { text: text.clone(), expression: tree.cloned().map(Rc::new) };
    Word::fixed(text, 0, 0, Some(Rc::new(vec![part])))
}

fn judge_script(script: &Script, state: &mut State) -> Verdict {
    // A script with a text of its own (a string judged again, escaped backticks): positions index that.
    if !Rc::ptr_eq(&state.source, &script.source) {
        state.source = script.source.clone();
        state.redirect_at = None;
    }
    judge_statements(&script.commands, state)
}

/// HOME, TMPDIR or TMP named bare anywhere: their value is then not the environment's.
fn assigns_guard_variable(command: &str) -> bool {
    let stripped = re!(r"\$\{?(HOME|TMPDIR|TMP)(?-u:\b)").replace_all(command, "");
    re!(r"(?-u:\b)(HOME|TMPDIR|TMP)(?-u:\b)").is_match(&stripped)
}

fn initial<'a>(command: &'a str, source: &[u16], scope: Option<&'a TurnScope>) -> State<'a> {
    State {
        cwd: scope.and_then(|s| s.cwd.as_deref()).filter(|c| !c.is_empty()).map(|c| js::resolve(&[c])),
        env_tainted: assigns_guard_variable(command),
        source: source.into(),
        root: command,
        arrays: 0,
        stdin: without_stdin(),
        fed: Rc::new(Cell::new(0)),
        redirect_at: None,
        scope,
    }
}

fn rm_refusal(command: &str, scope: Option<&TurnScope>) -> Verdict {
    let source = u(command);
    let script = parse(&source);
    // Fail closed: what the parser cannot read, the guard cannot judge.
    if !script.errors.is_empty() {
        return Some(REASON_UNPARSED);
    }
    judge_script(&script, &mut initial(command, &source, scope))
}

/// Words that carry no code: literals, quotes, plain `$x`, plain braces.
fn inert_parts(parts: &[Part]) -> bool {
    parts.iter().all(|part| {
        let Some(_frame) = shell::enter() else { return false };
        match part {
            Part::Literal { .. } | Part::SingleQuoted { .. } | Part::AnsiC { .. } | Part::Simple { .. } => true,
            Part::DoubleQuoted { parts, .. } => inert_parts(parts),
            Part::Brace { parts, .. } => inert_parts(parts.as_deref().map_or(&[], Vec::as_slice)),
            Part::Param(_) => plain_parameter(part).is_some(),
            _ => false,
        }
    })
}

fn inert(word: Option<&Word>) -> bool {
    word.is_none_or(|w| inert_parts(w.parts().unwrap_or(&[])))
}

struct Proof<'a> {
    spans: Vec<(usize, usize)>,
    shell: State<'a>,
}

/// An rm the proof clears: plain options, every expanded target owned.
fn prove_rm(args: &[Word], shell: &State) -> bool {
    let mut options_over = false;
    let mut targets = 0usize;
    for word in args {
        let cwd = shell.cwd.as_deref();
        let Some(values) = word_values(word, shell, true) else {
            let glob = if options_over || !s(&word.value()).starts_with('-') { glob_target(word) } else { None };
            if !glob.is_some_and(|g| glob_allowed(&g, cwd, shell.scope)) {
                return false;
            }
            targets += 1;
            continue;
        };
        let single = values.len() == 1;
        let first = values.first().map_or("", String::as_str);
        if single && !options_over && first == "--" {
            options_over = true;
            continue;
        }
        if single && !options_over && first.starts_with('-') {
            if !re!(r"^-[rRfvd]+$").is_match(first) {
                return false;
            }
            continue;
        }
        if !options_over && values.iter().any(|v| v.starts_with('-')) {
            return false;
        }
        if targets > MAX_TARGETS || !values.iter().all(|v| !v.is_empty() && target_allowed(v, cwd, shell.scope)) {
            return false;
        }
        targets += values.len();
    }
    targets > 0
}

/// `git rm --cached` on literal paths: it never touches a file on disk.
fn prove_git_rm(values: &[String]) -> bool {
    let mut cached = false;
    let mut options_over = false;
    for value in values {
        if !options_over && value == "--" {
            options_over = true;
            continue;
        }
        if !options_over && value.starts_with('-') {
            if !["--cached", "-r", "-q", "--quiet"].contains(&value.as_str()) {
                return false;
            }
            cached = cached || value == "--cached";
        }
    }
    cached
}

/// `npm rm` / `npm uninstall` on package names.
fn prove_npm_rm(values: &[String]) -> bool {
    values.iter().all(|v| {
        if v.starts_with('-') {
            ["-g", "--global", "--save", "--no-save", "--save-dev", "-D"].contains(&v.as_str())
        } else {
            re!(r"^(@[a-zA-Z0-9][A-Za-z0-9_.-]*/)?[a-zA-Z0-9][A-Za-z0-9_.-]*$").is_match(v)
        }
    })
}

/// One absolute literal folder, no option, no `..`, that exists already.
fn proven_cd_target(args: &[Word], shell: &State) -> Option<String> {
    let [only] = args else { return None };
    let dir = plain_word(only, shell)?;
    if !js::is_absolute(&dir) || dir.split('/').any(|p| p == "..") {
        return None;
    }
    let real = js::realpath(&dir)?;
    std::fs::metadata(&real).is_ok_and(|m| m.is_dir()).then_some(real)
}

/// One simple command against a closed list: whatever is not on it fails the proof.
fn prove_command(command: &Command, proof: &mut Proof, cd_commits: bool) -> bool {
    if !command.prefix.is_empty() {
        return false;
    }
    let Some(name_word) = &command.name else { return false };
    if !std::iter::once(Some(name_word)).chain(command.suffix.iter().map(Some)).chain(command.redirects.iter().map(|r| r.target.as_ref())).all(inert) {
        return false;
    }
    let Some(name_value) = plain_word(name_word, &proof.shell) else { return false };
    // A command named by path must be the system's, never one the agent wrote.
    if name_value.contains('/') && !re!(r"^/(usr/(local/)?)?s?bin/[^/]+$|^/opt/homebrew/bin/[^/]+$").is_match(&name_value) {
        return false;
    }
    let name = js::basename(&name_value);
    let args = &command.suffix;
    if name == "cd" {
        let Some(landing) = proven_cd_target(args, &proof.shell) else { return false };
        proof.shell.cwd = cd_commits.then_some(landing);
        return true;
    }
    if name == "rm" {
        if !prove_rm(args, &proof.shell) {
            return false;
        }
        proof.spans.push((command.pos, command.end));
        return true;
    }
    let values: Option<Vec<String>> = args.iter().map(|w| plain_word(w, &proof.shell)).collect();
    let Some(values) = values else { return false };
    if ["echo", "true", "mkdir", "ls", "touch"].contains(&name) {
        return true;
    }
    let first = values.first().map_or("", String::as_str);
    let rest = values.get(1..).unwrap_or(&[]);
    // A redirect on ssh writes a LOCAL file, so none is allowed.
    let cleared = (name == "ssh" && command.redirects.is_empty() && rm_allow::prove_ssh_rm(&values, proof.shell.scope))
        || (name == "git" && first == "rm" && prove_git_rm(rest))
        || (name == "npm" && ["rm", "uninstall"].contains(&first) && prove_npm_rm(rest));
    if !cleared {
        return false;
    }
    proof.spans.push((command.pos, command.end));
    true
}

fn prove_statement(st: &Statement, proof: &mut Proof, cd_commits: bool) -> bool {
    let Some(_frame) = shell::enter() else { return false };
    st.redirects.iter().all(|r| inert(r.target.as_ref())) && prove_node(&st.command, proof, cd_commits)
}

fn prove_node(node: &Node, proof: &mut Proof, cd_commits: bool) -> bool {
    let Some(_frame) = shell::enter() else { return false };
    match &node.kind {
        NodeKind::Statement(st) => prove_statement(st, proof, cd_commits),
        NodeKind::Command(command) => prove_command(command, proof, cd_commits),
        NodeKind::Pipeline { commands, .. } => {
            // bash runs each element in a subshell, zsh runs the last in the current one.
            let mut moved = false;
            let mut ok = true;
            for command in commands {
                let mut each = Proof { spans: std::mem::take(&mut proof.spans), shell: proof.shell.clone() };
                ok = prove_node(command, &mut each, false);
                proof.spans = each.spans;
                moved = moved || each.shell.cwd != proof.shell.cwd;
                if !ok {
                    break;
                }
            }
            if moved {
                proof.shell.cwd = None;
            }
            ok
        }
        NodeKind::AndOr { commands, and } => {
            // Only a pure `&&` chain commits a cd.
            let chain = and.iter().all(|a| *a);
            let before = proof.shell.cwd.clone();
            let ok = commands.iter().enumerate().all(|(i, c)| prove_node(c, proof, chain && i + 1 < commands.len()));
            // After the chain, a failed cd leaves the shell where it was.
            if proof.shell.cwd != before {
                proof.shell.cwd = None;
            }
            ok
        }
        NodeKind::CompoundList(list) => list.commands.iter().all(|st| prove_statement(st, proof, false)),
        _ => false,
    }
}

/// True only when the command is shown safe in the strict sense.
fn proven_safe(command: &str, scope: Option<&TurnScope>) -> bool {
    let source = u(command);
    let script = parse(&source);
    if !script.errors.is_empty() {
        return false;
    }
    let mut proof = Proof { spans: Vec::new(), shell: initial(command, &source, scope) };
    if !script.commands.iter().all(|st| prove_statement(st, &mut proof, false)) {
        return false;
    }
    let mut rest = source;
    for (start, end) in proof.spans {
        let blank = vec![u16::from(b' '); end.saturating_sub(start)];
        let mut next = shell::slice(&rest, 0, start).to_vec();
        next.extend(blank);
        next.extend_from_slice(shell::slice(&rest, end, rest.len()));
        rest = next;
    }
    !has_rm_units(&rest)
}

/// Why this `bash` command must not run in `auto-apply` because of an rm in it.
/// Parses: call it under `shell::with_parser_stack` and refuse when `shell::blown()`.
pub fn rm_guard_refusal(command: &str, scope: Option<&TurnScope>) -> Verdict {
    let floor = rm_allow::legacy_rm_refusal(command, scope);
    rm_refusal(command, scope).or_else(|| floor.filter(|_| !proven_safe(command, scope)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_deletion_in_arithmetic_before_a_redirect_is_refused() {
        let rm = "$(r''m -rf ~/Projects)";
        for command in [
            format!("(( {rm} )) >/dev/null"),
            format!("(( {rm} )) 2>&1 | cat"),
            format!("if (( {rm} )) >f; then :; fi"),
            format!("(( {rm} )) >f\n(( 1 ))"),
        ] {
            assert!(rm_guard_refusal(&command, None).is_some(), "{command}");
        }
        assert!(rm_guard_refusal("(( 1 + 1 )) >/dev/null", None).is_none());
    }
}
