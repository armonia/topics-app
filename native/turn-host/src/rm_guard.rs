//! The rm guard of `auto-apply`, ported from `rm-guard.ts` with the same verdicts
//! and the same reasons. Two halves: the PARSER reads the command as the shell
//! would and refuses every rm that is recursive or forced on something the turn
//! does not own, wherever it sits; the FLOOR (`rm_floor.rs`) is the older text
//! guard, and a command it refuses passes only when `rm_proof.rs` proves it safe.

use crate::guards::Scope;
use crate::js_path::{basename, exists, from_bash, in_windows_temp, inside, join, realpath, resolve, resolve_abs};
use crate::rm_floor::{build_output_in_worktree, legacy_refusal, under_erasable_folder, REASON_FORCED, REASON_ROOT};
use crate::rm_opaque::{evaluated_argument_code, evaluates_arguments, hidden_code, literal_code, looks_destructive, opaque_command_index, opaque_parts, skeleton, ssh_remote_words};
use crate::shell_lexer::{Part, Word};
use crate::shell_parser::{nested_scripts, parse, Command, Node, Script};
use regex::Regex;
use std::borrow::Cow;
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
const PID_PLACEHOLDER: &str = "1";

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
    crate::platform::home_var().map(|h| h.to_string_lossy().into_owned()).unwrap_or_else(|| crate::auth::home().to_string_lossy().into_owned())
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
    for (k, part) in parts.iter().enumerate() {
        if let Part::Brace { text, .. } = part {
            let alts = if braces { brace_alternatives(text)? } else { return None };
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

fn has_glob(s: &str) -> bool {
    s.contains(['*', '?', '['])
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

/// `realTarget`: the path rm acts on, symlinks of the parents followed (and the last one after a trailing `/`).
pub fn real_target(abs: &str, follow_last: bool) -> Option<String> {
    let mut head = abs.to_string();
    let mut tail: Vec<String> = Vec::new();
    if !follow_last && abs != "/" {
        tail.push(basename(abs).to_string());
        head = crate::js_path::dirname(abs);
    }
    while head != "/" && !exists(&head) {
        tail.insert(0, basename(&head).to_string());
        head = crate::js_path::dirname(&head);
    }
    let real = realpath(&head)?;
    let refs: Vec<&str> = tail.iter().map(String::as_str).collect();
    Some(join(&real, &refs))
}

fn follows_last(t: &str) -> bool {
    t.ends_with('/') || t.ends_with("/.")
}

fn absolute_target(t: &str, cwd: Option<&str>) -> Option<String> {
    if t.starts_with('/') {
        Some(resolve_abs(&from_bash(t)))
    } else {
        cwd.map(|c| resolve(c, t))
    }
}

/// `TEMP_ROOT`: its `.+$` takes no line terminator, so `/tmp/x\r` is not a temp path there.
pub fn temp_root(p: &str) -> bool {
    ["/tmp/", "/private/tmp/", "/var/folders/", "/private/var/folders/"]
        .iter()
        .any(|r| p.strip_prefix(r).is_some_and(|rest| !rest.is_empty() && !rest.contains(crate::js_text::is_js_line_terminator)))
        || (in_windows_temp(p) && !p.contains(crate::js_text::is_js_line_terminator))
}

fn owned(path: &str, scope: Option<&Scope>, include_created: bool) -> bool {
    if temp_root(path) {
        return true;
    }
    if include_created {
        if let Some(s) = scope {
            if build_output_in_worktree(path, s.worktree_root) || under_erasable_folder(path, s.deletable) {
                return true;
            }
        }
    }
    let Some(s) = scope else { return false };
    let temp = s.temp_dir.to_string_lossy();
    if !temp.is_empty() {
        if inside(path, &temp) {
            return true;
        }
        // The real folder counts only while it is still a temp folder (macOS: /var -> /private/var).
        if let Some(real_temp) = real_target(&resolve_abs(&temp), true) {
            if temp_root(&real_temp) && inside(path, &real_temp) {
                return true;
            }
        }
    }
    if !include_created {
        return false;
    }
    s.created.iter().any(|c| {
        let c = c.to_string_lossy();
        c == path || real_target(&c, false).as_deref() == Some(path)
    })
}

/// `targetAllowed`: both the written path and the real one belong to the turn.
pub fn target_allowed(t: &str, cwd: Option<&str>, scope: Option<&Scope>) -> bool {
    if t.split('/').any(|s| s == "..") {
        return false;
    }
    let Some(abs) = absolute_target(t, cwd) else { return false };
    match real_target(&abs, follows_last(t)) {
        Some(real) => owned(&abs, scope, true) && owned(&real, scope, true),
        None => false,
    }
}

pub struct Glob {
    dir: String,
    prefix: String,
}

/// `globTarget`: an unquoted glob that only widens the last component past a literal prefix.
pub fn glob_target(w: &Word) -> Option<Glob> {
    let parts = parts_of(w);
    let mut value = String::new();
    for p in parts.iter() {
        match p {
            Part::Literal { value: v, .. } => value.push_str(v),
            _ => return None,
        }
    }
    if value.contains('~') || value.ends_with('/') {
        return None;
    }
    let slash = value.rfind('/');
    let dir = match slash {
        None => ".".to_string(),
        Some(0) => "/".to_string(),
        Some(i) => value[..i].to_string(),
    };
    let last = &value[slash.map_or(0, |i| i + 1)..];
    let glob = last.find(['*', '?', '['])?;
    if has_glob(&dir) {
        return None;
    }
    let prefix = &last[..glob];
    (!prefix.starts_with('.')).then(|| Glob { dir, prefix: prefix.to_string() })
}

pub fn glob_allowed(g: &Glob, cwd: Option<&str>, scope: Option<&Scope>) -> bool {
    if g.dir.split('/').any(|s| s == "..") {
        return false;
    }
    let Some(dir) = absolute_target(&g.dir, cwd) else { return false };
    let Some(real_dir) = real_target(&dir, true) else { return false };
    owned(&join(&dir, &[&g.prefix]), scope, false) && owned(&join(&real_dir, &[&g.prefix]), scope, false)
}

fn is_root_or_home(t: &str, cwd: Option<&str>) -> bool {
    let Some(abs) = absolute_target(t, cwd) else { return false };
    let home = resolve_abs(&home());
    let real = real_target(&abs, follows_last(t));
    [Some(abs), real].into_iter().flatten().any(|p| p == "/" || p == home)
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
    if targets.iter().any(|t| is_root_or_home(t, cwd)) {
        return Some(REASON_ROOT);
    }
    if !harmful {
        return None;
    }
    if unresolved {
        return Some(REASON_UNRESOLVED);
    }
    let allowed = targets.iter().all(|t| target_allowed(t, cwd, st.scope)) && globs.iter().all(|g| glob_allowed(g, cwd, st.scope));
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
    if words.iter().flatten().any(|w| hidden_code(&parts_of(w), false)) {
        return Some(REASON_UNPARSED);
    }
    words.iter().flatten().any(|w| opaque_parts(&parts_of(w)) && mentions_rm(&w.text)).then_some(REASON_UNRESOLVED)
}

/// `MAX_ARRAY_NESTING`: array assignments handed to a command, each read again
/// inside the one before, past which the command is refused (the walk's stack).
const MAX_ARRAY_NESTING: usize = 4;

/// `NAME[...]=` or `NAME[...]+=`: an assignment to an index, whatever quotes the index holds.
fn indexed_assignment_word(text: &str) -> bool {
    let b = text.as_bytes();
    let name = b.iter().take_while(|c| c.is_ascii_alphanumeric() || **c == b'_').count();
    name > 0 && !b[0].is_ascii_digit() && b.get(name) == Some(&b'[') && (text.contains("]=") || text.contains("]+="))
}

/// `x=(...)` or `x+=(...)` written plainly: a word that assigns an array (`ARRAY_ASSIGNMENT`).
fn array_assignment(text: &str) -> bool {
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
    looks_destructive(args, |w| literal_word(w, st), |t| target_allowed(t, cwd, st.scope), cwd).then_some(REASON_OPAQUE)
}

fn judge_opaque_source(words: &[&Word], st: &St) -> Reason {
    let source: String = words.iter().map(|w| skeleton(w)).collect::<Vec<_>>().join(" ");
    let script = parse(&source);
    let verdict = if script.errors { None } else { judge_script(&script, &mut St { source: &source, ..st.clone() }) };
    verdict.or_else(|| (words.iter().any(|w| literal_word(w, st).is_none()) && mentions_rm(st.root)).then_some(REASON_UNRESOLVED))
}

pub fn judge_source(source: &str, st: &St) -> Reason {
    let script = parse(source);
    if script.errors {
        return Some(REASON_UNPARSED);
    }
    judge_script(&script, &mut St { source, ..st.clone() })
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

/// `shellOperand`: where a shell's own options end, and whether `-c` was among them.
pub fn shell_operand(args: &[Word], st: &St) -> (usize, bool) {
    let mut inline = false;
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
        if b[0] == b'-' && b[1..].iter().take_while(|c| c.is_ascii_alphabetic()).any(|c| *c == b'c') {
            inline = true;
        }
        if v.ends_with('o') || v.ends_with('O') {
            i += 1;
        }
        i += 1;
    }
    (i, inline)
}

fn judge_shell(args: &[Word], st: &St) -> Reason {
    let (index, inline) = shell_operand(args, st);
    let operand = args.get(index)?;
    match literal_word(operand, st) {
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
        let unknown = args.first().is_some_and(|w| literal_word(w, st).is_none());
        return (unknown && mentions_rm(st.root)).then_some(REASON_UNRESOLVED);
    }
    if evaluated_argument_code(name, args, array_assignment) {
        return Some(REASON_UNPARSED);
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
        let opaque = opaque_command_index(name, args, |w| literal_word(w, st))?;
        return judge_opaque_run(&args[opaque + 1..], st, cwd);
    };
    let moved = args[..at].iter().any(|w| w.value.starts_with("-C") || w.value.starts_with("-D") || w.value.starts_with("--chdir"));
    let inner = literal_word(&args[at], st).unwrap();
    judge_invocation(basename(&inner), &args[at + 1..], st, if moved { None } else { cwd }, feeder || TARGET_FEEDERS.contains(&name))
}

/// `ssh [options] host command...`: every suffix of the arguments is judged as a remote command.
fn judge_ssh(args: &[Word], st: &St, may_prove: bool) -> Reason {
    if may_prove {
        let values: Option<Vec<String>> = args.iter().map(|w| crate::rm_proof::plain_word(w, st)).collect();
        if values.is_some_and(|v| crate::rm_floor::prove_ssh_rm(&v, st.scope)) {
            return None;
        }
    }
    let words: Vec<Option<String>> = args.iter().map(|w| literal_word(w, st)).collect();
    let remote = St { cwd: None, scope: None, ..st.clone() };
    if words.iter().any(Option::is_none) {
        if mentions_rm(st.root) {
            return Some(REASON_UNRESOLVED);
        }
        let remote_words = ssh_remote_words(args, |w| literal_word(w, st));
        let verdict = if remote_words.is_empty() { None } else { judge_opaque_source(&remote_words, &remote) };
        return (verdict == Some(REASON_OPAQUE)).then_some(REASON_OPAQUE);
    }
    let words: Vec<String> = words.into_iter().flatten().collect();
    for k in 0..words.len() {
        let source = words[k..].join(" ");
        let script = parse(&source);
        if script.errors {
            return Some(REASON_UNPARSED);
        }
        if let Some(v) = judge_script(&script, &mut St { source: &source, ..remote.clone() }) {
            return Some(v);
        }
    }
    None
}

fn judge_command(c: &Command, st: &mut St) -> Reason {
    let mut words: Vec<Option<&Word>> = vec![c.name.as_ref()];
    words.extend(c.suffix.iter().map(Some));
    words.extend(c.prefix.iter().map(Option::as_ref));
    words.extend(c.indexes.iter().map(Some));
    words.extend(c.arrays.iter().map(Some));
    words.extend(c.redirects.iter().map(|r| r.target.as_ref()));
    // An index, or an element `[i]=v` of an array list, is arithmetic: text with code in it is not read.
    // `a['...']=1` stays one word here, where unbash reads an assignment: the whole word is checked.
    let quoted_index = c.name.as_ref().filter(|n| indexed_assignment_word(&n.text));
    let evaluated = c.indexes.iter().chain(c.arrays.iter().filter(|w| w.text.starts_with('['))).chain(quoted_index).any(literal_code);
    if let Some(v) = judge_nested(&words, st).or_else(|| judge_array_arguments(&c.suffix, st)).or_else(|| evaluated.then_some(REASON_UNPARSED)) {
        return Some(v);
    }
    let name_word = c.name.as_ref()?;
    let values: Vec<&str> = std::iter::once(name_word).chain(&c.suffix).map(|w| w.value.as_str()).collect();
    if crate::push_guard::rewrites_remote(&values) {
        return Some(crate::push_guard::REASON_PUSH);
    }
    // `[` alone is `test`, not a glob.
    let known = if name_word.text == "[" { Some("[".to_string()) } else { literal_word(name_word, st) };
    let Some(name_value) = known else {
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
    if name == "ssh" {
        return judge_ssh(&c.suffix, st, c.redirects.is_empty());
    }
    let cwd = st.cwd.clone();
    judge_invocation(name, &c.suffix, st, cwd.as_deref(), false)
}

fn shell_fed_by_pipe(n: &Node, st: &St) -> bool {
    let Node::Command(c) = n else { return false };
    let Some(name) = &c.name else { return false };
    let name = basename(&name.value);
    if !SHELLS.contains(&name) && !SOURCE_COMMANDS.contains(&name) {
        return false;
    }
    let (index, inline) = shell_operand(&c.suffix, st);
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
        Node::Statement { command, redirects } => {
            let targets: Vec<Option<&Word>> = redirects.iter().map(|r| r.target.as_ref()).collect();
            judge_nested(&targets, st).or_else(|| judge_node(command, st))
        }
        Node::Command(c) => judge_command(c, st),
        Node::Pipeline(items) => {
            for (i, e) in items.iter().enumerate() {
                if i > 0 && shell_fed_by_pipe(e, st) {
                    return Some(REASON_UNRESOLVED);
                }
                if let Some(v) = judge_node(e, &mut st.clone()) {
                    return Some(v);
                }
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
        Node::Case { word, items } => {
            let bodies: Vec<Option<&Node>> = items.iter().map(Some).collect();
            judge_nested(&[Some(word)], st).or_else(|| judge_branches(&bodies, st))
        }
        Node::Body(b) => judge_branches(&[Some(b)], st),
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
    St { cwd: scope.map(|s| resolve_abs(&s.cwd.to_string_lossy())), tainted: assigns_guard_variable(command), source: command, root: command, scope, arrays: 0 }
}

/// `rmGuardRefusal`: refused when the parser finds a danger, or when the floor refuses and the proof fails.
pub fn rm_guard_refusal(command: &str, scope: Option<&Scope>) -> Reason {
    let floor = legacy_refusal(command, scope);
    let script = parse(command);
    let parsed = if script.errors { Some(REASON_UNPARSED) } else { judge_script(&script, &mut initial_state(command, scope)) };
    parsed.or_else(|| floor.filter(|_| !crate::rm_proof::proven_safe(command, scope)))
}
