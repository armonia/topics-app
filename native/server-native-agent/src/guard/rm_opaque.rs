//! `rm-guard-opaque.ts`: words the guard cannot read.

use super::js::{self, re};
use crate::shell::{self, s, u, Arith, ArithKind, Part, Script, Sub, Test, TestKind, Word, U};

/// Stands for every expansion the guard cannot resolve when a word is rebuilt as shell code.
pub const OPAQUE_VARIABLE: &str = "$__opaque__";

/// What an arithmetic expression expands, in source order.
pub enum Expanded<'a> {
    Command(&'a Sub),
    Part(&'a Part),
}

/// Iterative: `1+1+…` builds a tree as deep as it is long.
pub fn arithmetic_parts(expression: Option<&Arith>) -> Vec<Expanded<'_>> {
    let mut out = Vec::new();
    let Some(tree) = expression else { return out };
    let mut stack = vec![tree.root];
    while let Some(id) = stack.pop() {
        let Some(node) = tree.nodes.get(id) else { continue };
        match &node.kind {
            ArithKind::Command { sub } => out.push(Expanded::Command(sub)),
            ArithKind::Word { parts, .. } => out.extend(parts.iter().flat_map(|p| p.iter()).map(Expanded::Part)),
            ArithKind::Binary { left, right, .. } => stack.extend([*right, *left]),
            ArithKind::Unary { operand, .. } => stack.push(*operand),
            ArithKind::Ternary { test, consequent, alternate } => stack.extend([*alternate, *consequent, *test]),
            ArithKind::Group { expression } => stack.push(*expression),
        }
    }
    out
}

/// The single comparisons of a `[[ … ]]` test, left to right.
fn test_leaves(test: &Test) -> Vec<&TestKind> {
    let mut out = Vec::new();
    let mut stack = vec![test.root];
    while let Some(id) = stack.pop() {
        let Some(node) = test.nodes.get(id) else { continue };
        match &node.kind {
            k @ (TestKind::Unary { .. } | TestKind::Binary { .. }) => out.push(k),
            TestKind::Logical { left, right, .. } => stack.extend([*right, *left]),
            TestKind::Not { operand } => stack.push(*operand),
            TestKind::Group { expression } => stack.push(*expression),
        }
    }
    out
}

pub fn test_words(test: &Test) -> Vec<&Word> {
    let mut out = Vec::new();
    for leaf in test_leaves(test) {
        match leaf {
            TestKind::Unary { operand, .. } => out.push(operand),
            TestKind::Binary { left, right, .. } => out.extend([left, right]),
            _ => {}
        }
    }
    out
}

/// The words bash evaluates as arithmetic: both sides of `-eq` and the like, the name of `-v`.
pub fn test_arithmetic_words(test: &Test) -> Vec<&Word> {
    let mut out = Vec::new();
    for leaf in test_leaves(test) {
        match leaf {
            TestKind::Unary { operator, operand } if *operator == u("-v") => out.push(operand),
            TestKind::Binary { operator, left, right } if ["-eq", "-ne", "-lt", "-le", "-gt", "-ge"].contains(&s(operator).as_str()) => {
                out.extend([left, right]);
            }
            _ => {}
        }
    }
    out
}

/// A `<(…)` the parser left as plain text at the end of a word, as code to read again.
pub fn stranded_substitution(word: &Word) -> Option<U> {
    if assigns_array(&word.text) {
        return None;
    }
    let covered: U = word.parts().unwrap_or(&[]).iter().flat_map(|p| p.text().iter().copied()).collect();
    let rest = word.text.strip_prefix(covered.as_slice())?;
    let at = rest.windows(2).enumerate().position(|(i, w)| {
        matches!(w, [a, b] if (*a == u16::from(b'<') || *a == u16::from(b'>')) && *b == u16::from(b'('))
            && (i == 0 || rest.get(i - 1) != Some(&u16::from(b'\\')))
    })?;
    let mut out = u(": ");
    out.extend_from_slice(shell::slice(rest, at, rest.len()));
    Some(out)
}

/// `x=(…)` or `x+=(…)` written plainly: a word that assigns an array.
pub fn assigns_array(text: &[u16]) -> bool {
    re!(r"^[A-Za-z_][A-Za-z0-9_]*\+?=\(").is_match(&s(text)) && text.last() == Some(&u16::from(b')'))
}

/// Index, slice and replacement: expanded as arithmetic or as a pattern.
fn parameter_inner_parts(part: &shell::Param) -> Vec<&Part> {
    let mut out: Vec<&Part> = part.index_parts.iter().flat_map(|p| p.iter()).collect();
    let words = [
        part.slice.as_ref().map(|s| &s.0),
        part.slice.as_ref().and_then(|s| s.1.as_ref()),
        part.replace.as_ref().map(|r| &r.0),
        part.replace.as_ref().map(|r| &r.1),
    ];
    for word in words.into_iter().flatten() {
        out.extend(word.parts().unwrap_or(&[]));
    }
    out
}

fn operand_parts(part: &shell::Param) -> &[Part] {
    part.operand.as_ref().and_then(Word::parts).unwrap_or(&[])
}

/// The scripts of `$(…)`, backticks and `<(…)` inside these parts, arithmetic included.
/// A slice or replacement holding code goes to `reread`: read again as one word.
pub fn nested_scripts<'a>(parts: impl IntoIterator<Item = &'a Part>, found: &mut Vec<&'a Script>, reread: &mut Vec<U>) {
    for part in parts {
        scripts_in(part, found, reread);
    }
}

fn scripts_in<'a>(part: &'a Part, found: &mut Vec<&'a Script>, reread: &mut Vec<U>) {
    let Some(_frame) = shell::enter() else { return };
    let each = |parts: &mut dyn Iterator<Item = &'a Part>, found: &mut Vec<&'a Script>, reread: &mut Vec<U>| parts.for_each(|p| scripts_in(p, found, reread));
    match part {
            Part::Command(sub) | Part::Process(sub) => found.extend(sub.script()),
            Part::DoubleQuoted { parts, .. } | Part::Locale { parts, .. } => each(&mut parts.iter(), found, reread),
            Part::Brace { parts, .. } | Part::ExtGlob { parts, .. } => each(&mut parts.iter().flat_map(|p| p.iter()), found, reread),
            Part::Param(p) => {
                if (p.slice.is_some() || p.replace.is_some()) && re!(r"\$\(|<\(|`").is_match(&s(&p.text)) {
                    let mut source = u(": ${_:-");
                    source.extend_from_slice(shell::slice(&p.text, 2, p.text.len().saturating_sub(1)));
                    source.push(u16::from(b'}'));
                    reread.push(source);
                    return;
                }
                each(&mut operand_parts(p).iter(), found, reread);
                each(&mut parameter_inner_parts(p).into_iter(), found, reread);
            }
            Part::Arithmetic { expression, .. } => {
                for item in arithmetic_parts(expression.as_deref()) {
                    match item {
                        Expanded::Command(sub) => found.extend(sub.script()),
                        Expanded::Part(p) => scripts_in(p, found, reread),
                    }
                }
            }
        _ => {}
    }
}

/// Whether these parts hide code in quotes that do not quote there: the parser
/// reads it as text, so it cannot be judged.
pub fn hidden_code<'a>(parts: impl IntoIterator<Item = &'a Part>, quoted: bool) -> bool {
    parts.into_iter().any(|part| hides(part, quoted))
}

fn hides(part: &Part, quoted: bool) -> bool {
    let Some(_frame) = shell::enter() else { return true };
    let any = |parts: &mut dyn Iterator<Item = &Part>, quoted: bool| {
        for p in parts {
            if hides(p, quoted) {
                return true;
            }
        }
        false
    };
        match part {
            Part::SingleQuoted { text, .. } | Part::AnsiC { text, .. } => quoted && re!(r"\$\(|`").is_match(&s(text)),
            Part::DoubleQuoted { parts, .. } | Part::Locale { parts, .. } => any(&mut parts.iter(), true),
            Part::Brace { parts, .. } | Part::ExtGlob { parts, .. } => any(&mut parts.iter().flat_map(|p| p.iter()), quoted),
            Part::Param(p) => {
                let inner = parameter_inner_parts(p);
                any(&mut operand_parts(p).iter(), quoted) || literal_code_in(inner.iter().copied()) || any(&mut inner.into_iter(), true)
            }
            Part::Arithmetic { expression, .. } => {
                // Command expansions say nothing here: their code is judged as a script.
                let inner: Vec<&Part> = arithmetic_parts(expression.as_deref())
                    .into_iter()
                    .filter_map(|e| match e {
                        Expanded::Part(p) => Some(p),
                        Expanded::Command(_) => None,
                    })
                    .collect();
                literal_code_in(inner.iter().copied()) || any(&mut inner.into_iter(), true)
            }
            _ => false,
        }
}

/// Text that is code once bash reads it again.
fn code_text(v: &[u16]) -> bool {
    re!(r"\$\(|<\(|`").is_match(&s(v))
}

fn literal_code_in<'a>(parts: impl IntoIterator<Item = &'a Part>) -> bool {
    parts.into_iter().any(|part| match part {
        Part::Literal { value, .. } | Part::SingleQuoted { value, .. } | Part::AnsiC { value, .. } => code_text(value),
        Part::DoubleQuoted { parts, .. } | Part::Locale { parts, .. } => literal_code_in(parts),
        _ => false,
    })
}

/// Whether bash, reading this word again as an index or an array list, would find code in it.
pub fn literal_code(word: Option<&Word>) -> bool {
    word.is_some_and(|word| match word.parts() {
        Some(parts) => literal_code_in(parts),
        None => code_text(&word.value()),
    })
}

fn second_read(name: &str) -> bool {
    ["let", "declare", "typeset", "local", "readonly", "unset", "read"].contains(&name)
}

/// Whether `name` reads text of its arguments again as code (`printf` only for `-v`).
pub fn evaluates_arguments(name: &str) -> bool {
    second_read(name) || name == "printf"
}

pub fn evaluated_argument_code(name: &str, args: &[Word]) -> bool {
    if second_read(name) {
        // A `<(…)` there is unreadable too: the parser keeps `1<(…)` as plain text.
        return args.iter().any(|w| {
            !assigns_array(&w.text) && (literal_code(Some(w)) || w.parts().is_some_and(|p| p.iter().any(|p| matches!(p, Part::Process(_)))))
        });
    }
    if name != "printf" {
        return false;
    }
    args.iter()
        .enumerate()
        .any(|(i, w)| (w.text == u("-v") && literal_code(args.get(i + 1))) || (re!(r"^-v%.").is_match(&s(&w.text)) && literal_code(Some(w))))
}

/// Parts bash reads again as arithmetic or as a pattern.
pub fn opaque_parts<'a>(parts: impl IntoIterator<Item = &'a Part>) -> bool {
    parts.into_iter().any(is_opaque)
}

fn is_opaque(part: &Part) -> bool {
    let Some(_frame) = shell::enter() else { return true };
    match part {
        Part::Arithmetic { .. } => true,
        Part::Param(p) => p.index.is_some() || p.slice.is_some() || p.replace.is_some() || operand_parts(p).iter().any(is_opaque),
        Part::DoubleQuoted { parts, .. } | Part::Locale { parts, .. } => parts.iter().any(is_opaque),
        Part::Brace { parts, .. } | Part::ExtGlob { parts, .. } => parts.iter().flat_map(|p| p.iter()).any(is_opaque),
        _ => false,
    }
}

fn skeleton(parts: &[Part], out: &mut U) {
    for part in parts {
        match part {
            Part::Literal { value, .. } | Part::SingleQuoted { value, .. } | Part::AnsiC { value, .. } => out.extend_from_slice(value),
            Part::DoubleQuoted { parts, .. } => skeleton(parts, out),
            _ => out.extend(u(OPAQUE_VARIABLE)),
        }
    }
}

/// The word as the code it would hand over, every expansion one opaque variable.
pub fn word_skeleton(word: &Word) -> U {
    match word.parts() {
        Some(parts) => {
            let mut out = U::new();
            skeleton(parts, &mut out);
            out
        }
        None => word.value(),
    }
}

/// How a word reads, or `None` when it depends on an expansion.
pub type Literal<'a> = dyn Fn(&Word) -> Option<String> + 'a;

/// The words ssh hands to the remote shell: what follows the host, once its options are skipped.
pub fn ssh_remote_words<'a>(args: &'a [Word], literal: &Literal) -> &'a [Word] {
    let tail = |from: usize| args.get(from..).unwrap_or(&[]);
    let mut i = 0;
    while let Some(word) = args.get(i) {
        match literal(word) {
            Some(v) if v == "--" => return tail(i + 2),
            Some(v) if v.starts_with('-') && v != "-" => {
                let cluster = v.get(1..).unwrap_or("");
                let at = cluster.chars().position(|c| "BbcDEeFIiJLlmOopQRSWw".contains(c));
                if at.map_or(-1, |a| a as i64) >= 0 && at.map_or(-1, |a| a as i64) == cluster.encode_utf16().count() as i64 - 1 {
                    i += 1; // `-i key`: the value is the next word.
                }
            }
            _ => return tail(i + 1),
        }
        i += 1;
    }
    &[]
}

/// Whether the arguments of a command nobody can name look destructive.
pub fn looks_destructive(args: &[Word], literal: &Literal, allowed: &dyn Fn(&str) -> bool, cwd: Option<&str>) -> bool {
    let mut options_over = false;
    for word in args {
        let Some(value) = literal(word).filter(|v| !v.is_empty()) else { continue };
        if !options_over && value == "--" {
            options_over = true;
            continue;
        }
        if !options_over && value.starts_with('-') {
            if re!(r"^-[a-zA-Z]*[rRf]").is_match(&value) || re!(r"^--(rec|for)").is_match(&value) {
                return true;
            }
            continue;
        }
        if allowed(&value) {
            continue;
        }
        let abs = if js::is_absolute(&value) { Some(js::resolve(&[&value])) } else { cwd.map(|c| js::resolve(&[c, &value])) };
        let Some(abs) = abs else {
            if value.split('/').any(|p| p == "..") {
                return true;
            }
            continue;
        };
        match cwd.map(|c| js::relative(&js::resolve(&[c]), &abs)) {
            Some(rel) if !rel.starts_with("..") && !js::is_absolute(&rel) => {}
            _ => return true,
        }
    }
    false
}

/// Launcher options that take a value as the next word (`sudo -u USER`).
fn launcher_value_options(name: &str) -> &'static str {
    match name {
        "sudo" => "ugCDhpRrtTU",
        "doas" => "uC",
        "env" => "uCS",
        "nice" => "n",
        "ionice" => "cnpPt",
        "timeout" => "ks",
        "xargs" => "nLlIsPdEa",
        "watch" => "nw",
        "stdbuf" => "ioe",
        "parallel" => "jnNSaLlI",
        "caffeinate" => "tw",
        "taskpolicy" => "cdgl",
        "flock" => "wE",
        "exec" => "a",
        _ => "",
    }
}

const LONG_VALUE_OPTIONS: [&str; 10] = ["--user", "--group", "--chdir", "--unset", "--adjustment", "--kill-after", "--signal", "--max-args", "--max-procs", "--interval"];
/// Launchers whose first operand is not the command (`timeout 5 cmd`).
const LEADING_OPERAND: [&str; 4] = ["timeout", "gtimeout", "flock", "chrt"];

/// The index of the first opaque word where a launcher runs its command.
pub fn opaque_command_index(launcher: &str, args: &[Word], literal: &Literal) -> Option<usize> {
    let lit = |i: usize| args.get(i).and_then(literal);
    if launcher == "find" {
        return (0..args.len().saturating_sub(1))
            .find(|&i| re!(r"^-(exec|execdir|ok|okdir)$").is_match(&lit(i).unwrap_or_default()) && lit(i + 1).is_none())
            .map(|i| i + 1);
    }
    let value_options = launcher_value_options(launcher);
    let mut operand_seen = !LEADING_OPERAND.contains(&launcher);
    let mut i = 0;
    while let Some(word) = args.get(i) {
        let value = literal(word);
        if value.as_deref() == Some("--") {
            return (i + 1 < args.len() && lit(i + 1).is_none()).then_some(i + 1);
        }
        match &value {
            Some(v) if v.starts_with('-') && v.len() > 1 => {
                let short = (!v.starts_with("--")).then(|| v.get(1..).unwrap_or(""));
                let takes_next = short.is_some_and(|short| {
                    short.chars().last().is_some_and(|c| value_options.contains(c)) && !re!(r"[0-9]$").is_match(short)
                });
                if LONG_VALUE_OPTIONS.contains(&v.as_str()) || takes_next {
                    i += 1;
                }
            }
            _ if launcher == "env" && re!(r"^[A-Za-z_][A-Za-z0-9_]*=").is_match(&s(&word.text)) => {}
            _ if !operand_seen => operand_seen = true,
            _ => return value.is_none().then_some(i),
        }
        i += 1;
    }
    None
}
