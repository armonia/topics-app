//! The proof half of the rm guard (`provenSafe` in `rm-guard.ts`): a command
//! the floor refuses passes only when it is shown safe in a strict sense, made
//! of plain commands from a closed list whose every rm targets what the turn owns.

use crate::guards::{Approved, Scope};
use crate::js_path::{basename, from_bash, realpath};
use crate::rm_floor::{plain_ssh, prove_ssh_rm, ssh_host_at};
use crate::rm_guard::{initial_state, literal_word, mentions_rm, parts_of, plain_parameter, word_values, St};
use crate::rm_targets::{glob_allowed, glob_target, target_allowed};
use crate::shell_lexer::{Part, Word};
use crate::shell_parser::{parse, Command, Node};

const NEUTRAL_COMMANDS: &[&str] = &["echo", "true", "mkdir", "ls", "touch"];
const GIT_RM_OPTIONS: &[&str] = &["--cached", "-r", "-q", "--quiet"];
const NPM_RM_OPTIONS: &[&str] = &["-g", "--global", "--save", "--no-save", "--save-dev", "-D"];

/// `inertParts`: literals, quotes, plain `$x`, plain braces.
fn inert_parts(parts: &[Part]) -> bool {
    parts.iter().all(|p| match p {
        Part::Literal { .. } | Part::Single { .. } | Part::AnsiC { .. } | Part::Simple { .. } => true,
        Part::Double { parts, .. } | Part::Brace { parts, .. } => inert_parts(parts),
        Part::Param(_) => plain_parameter(p).is_some(),
        _ => false,
    })
}

fn inert(w: &Word) -> bool {
    w.parts.as_ref().is_none_or(|p| inert_parts(p))
}

/// `plainParts`: no expansion at all.
fn plain_parts(parts: &[Part]) -> bool {
    parts.iter().all(|p| match p {
        Part::Single { .. } | Part::AnsiC { .. } => true,
        Part::Literal { text, .. } => !text.contains(['~', '*', '?', '[']),
        Part::Double { parts, .. } => parts.iter().all(|c| matches!(c, Part::Literal { .. })),
        _ => false,
    })
}

/// `plainWord`: the text of a word with no expansion in it.
pub fn plain_word(w: &Word, st: &St) -> Option<String> {
    if plain_parts(&parts_of(w)) {
        literal_word(w, st)
    } else {
        None
    }
}

fn is_system_bin(name: &str) -> bool {
    let rest = |p: &str| name.strip_prefix(p).is_some_and(|r| !r.is_empty() && !r.contains('/'));
    ["/bin/", "/sbin/", "/usr/bin/", "/usr/sbin/", "/usr/local/bin/", "/usr/local/sbin/", "/opt/homebrew/bin/"].iter().any(|p| rest(p))
}

fn prove_rm(args: &[Word], st: &St) -> bool {
    let mut over = false;
    let mut targets = 0;
    for w in args {
        let Some(values) = word_values(w, st, true) else {
            let glob = if over || !w.value.starts_with('-') { glob_target(w) } else { None };
            match glob {
                Some(g) if glob_allowed(&g, st.cwd.as_deref(), st.scope, &[]) => {
                    targets += 1;
                    continue;
                }
                _ => return false,
            }
        };
        if values.len() == 1 && !over && values[0] == "--" {
            over = true;
            continue;
        }
        if values.len() == 1 && !over && values[0].starts_with('-') {
            let v = &values[0];
            if !(v.len() > 1 && v[1..].chars().all(|c| "rRfvd".contains(c))) {
                return false;
            }
            continue;
        }
        if !over && values.iter().any(|v| v.starts_with('-')) {
            return false;
        }
        if !values.iter().all(|v| !v.is_empty() && target_allowed(v, st.cwd.as_deref(), st.scope, &[])) {
            return false;
        }
        targets += values.len();
    }
    targets > 0
}

fn prove_git_rm(values: &[String]) -> bool {
    let mut cached = false;
    let mut over = false;
    for v in values {
        if !over && v == "--" {
            over = true;
            continue;
        }
        if !over && v.starts_with('-') {
            if !GIT_RM_OPTIONS.contains(&v.as_str()) {
                return false;
            }
            cached |= v == "--cached";
        }
    }
    cached
}

fn npm_package(v: &str) -> bool {
    let name = |s: &str| {
        let b = s.as_bytes();
        b.first().is_some_and(|c| c.is_ascii_alphanumeric()) && b.iter().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-'))
    };
    match v.strip_prefix('@') {
        Some(scoped) => scoped.split_once('/').is_some_and(|(s, n)| name(s) && name(n)),
        None => name(v),
    }
}

fn proven_cd_target(args: &[Word], st: &St) -> Option<String> {
    if args.len() != 1 {
        return None;
    }
    let dir = plain_word(&args[0], st)?;
    if !dir.starts_with('/') || dir.split('/').any(|s| s == "..") {
        return None;
    }
    let real = realpath(&from_bash(&dir))?;
    std::path::Path::new(&real).is_dir().then_some(real)
}

/// The words that tell `ssh` where to go, its host last, when the whole command is
/// that one `ssh`. Only then a person can read before the click where it lands.
pub fn ssh_alone(command: &str) -> Option<Vec<String>> {
    let script = parse(command);
    let [only] = script.commands.as_slice() else { return None };
    let mut node = only;
    while let Node::Statement { command, redirects } = node {
        if !redirects.is_empty() {
            return None;
        }
        node = command;
    }
    let Node::Command(c) = node else { return None };
    if script.errors || !(c.prefix.is_empty() && c.redirects.is_empty() && c.indexes.is_empty() && c.arrays.is_empty()) {
        return None;
    }
    let st = initial_state(command, None);
    let mut words = c.name.iter().chain(&c.suffix).map(|w| plain_word(w, &st)).collect::<Option<Vec<String>>>()?;
    if words.is_empty() || words.remove(0) != "ssh" {
        return None;
    }
    plain_ssh(&words)?;
    words.truncate(ssh_host_at(&words)? + 1);
    Some(words)
}

/// What a person approved on another machine, proven as it would be here.
fn prove_approved_ssh(values: &[String], scope: Option<&Scope>) -> bool {
    let Some(here) = scope.filter(|s| !matches!(s.approved, Approved::No | Approved::Remote)) else { return false };
    plain_ssh(values).is_some_and(|source| proven_safe(&source, Some(&Scope { approved: Approved::Remote, cwd: None, ..*here })))
}

struct Proof<'a> {
    st: St<'a>,
    spans: Vec<(usize, usize)>,
}

fn prove_command(c: &Command, proof: &mut Proof, cd_commits: bool) -> bool {
    let Some(name_word) = c.name.as_ref().filter(|_| c.prefix.is_empty()) else { return false };
    if !std::iter::once(name_word).chain(c.suffix.iter()).all(inert) || !c.redirects.iter().all(|r| r.target.as_ref().is_none_or(inert)) {
        return false;
    }
    let Some(name_value) = plain_word(name_word, &proof.st) else { return false };
    if name_value.contains('/') && !is_system_bin(&name_value) {
        return false;
    }
    let name = basename(&name_value);
    let args = &c.suffix;
    if name == "cd" {
        let Some(landing) = proven_cd_target(args, &proof.st) else { return false };
        proof.st.cwd = cd_commits.then_some(landing);
        return true;
    }
    if name == "rm" {
        if !prove_rm(args, &proof.st) {
            return false;
        }
        proof.spans.push((c.pos, c.end));
        return true;
    }
    let Some(values) = args.iter().map(|w| plain_word(w, &proof.st)).collect::<Option<Vec<String>>>() else { return false };
    if NEUTRAL_COMMANDS.contains(&name) {
        return true;
    }
    let first = values.first().map(String::as_str);
    let cleared = (name == "ssh" && c.redirects.is_empty() && (prove_ssh_rm(&values, proof.st.scope) || prove_approved_ssh(&values, proof.st.scope)))
        || (name == "git" && first == Some("rm") && prove_git_rm(&values[1..]))
        || (name == "npm" && matches!(first, Some("rm" | "uninstall")) && values[1..].iter().all(|v| if v.starts_with('-') { NPM_RM_OPTIONS.contains(&v.as_str()) } else { npm_package(v) }));
    if cleared {
        proof.spans.push((c.pos, c.end));
    }
    cleared
}

fn prove_node(n: &Node, proof: &mut Proof, cd_commits: bool) -> bool {
    match n {
        Node::Statement { command, redirects } => redirects.iter().all(|r| r.target.as_ref().is_none_or(inert)) && prove_node(command, proof, cd_commits),
        Node::Command(c) => prove_command(c, proof, cd_commits),
        Node::Pipeline(items) => {
            let before = proof.st.cwd.clone();
            let mut moved = false;
            let mut ok = true;
            for item in items {
                let mut sub = Proof { st: proof.st.clone(), spans: Vec::new() };
                sub.st.cwd = before.clone();
                ok = ok && prove_node(item, &mut sub, false);
                moved |= sub.st.cwd != before;
                proof.spans.extend(sub.spans);
                if !ok {
                    break;
                }
            }
            if moved {
                proof.st.cwd = None;
            }
            ok
        }
        Node::AndOr { commands, and_only } => {
            let before = proof.st.cwd.clone();
            let last = commands.len().saturating_sub(1);
            let ok = commands.iter().enumerate().all(|(i, c)| prove_node(c, proof, *and_only && i < last));
            if proof.st.cwd != before {
                proof.st.cwd = None;
            }
            ok
        }
        Node::List(commands) => commands.iter().all(|c| prove_node(c, proof, false)),
        _ => false,
    }
}

/// `provenSafe`: true only when every mention of rm is an rm, `git rm` or `npm rm` the proof cleared.
pub fn proven_safe(command: &str, scope: Option<&Scope>) -> bool {
    let script = parse(command);
    if script.errors {
        return false;
    }
    let mut proof = Proof { st: initial_state(command, scope), spans: Vec::new() };
    if !script.commands.iter().all(|s| prove_node(s, &mut proof, false)) {
        return false;
    }
    let mut rest = command.as_bytes().to_vec();
    for (start, end) in proof.spans {
        for b in rest.iter_mut().take(end.min(command.len())).skip(start) {
            *b = b' ';
        }
    }
    !mentions_rm(&String::from_utf8_lossy(&rest))
}
