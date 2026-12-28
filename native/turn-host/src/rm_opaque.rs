//! The pieces of the rm guard that deal with words it cannot read
//! (`rm-guard-opaque.ts`): an opaque command word (`$X -rf /etc`), and code
//! handed over as a string that is not all literal.

use crate::js_path::{from_bash, relative, resolve, resolve_abs};
use crate::rm_guard::parts_of;
use crate::shell_lexer::{Part, Word};

pub const OPAQUE_VARIABLE: &str = "$__opaque__";

/// `opaqueParts`: text bash reads again as arithmetic or as a pattern (arithmetic,
/// indexes, slices, replacements). The code in it is judged; with rm in the word it is refused all the same.
pub fn opaque_parts(parts: &[Part]) -> bool {
    parts.iter().any(|p| match p {
        Part::Arith { .. } => true,
        Part::Param(x) => x.opaque || x.operand.as_ref().and_then(|o| o.parts.as_ref()).is_some_and(|o| opaque_parts(o)),
        Part::Double { parts, .. } | Part::Locale { parts, .. } | Part::Brace { parts, .. } | Part::ExtGlob { parts, .. } => opaque_parts(parts),
        _ => false,
    })
}

/// `hiddenCode`: a single-quoted `$(...)` or backtick where single quotes do not
/// quote (inside double quotes, arithmetic, an index, a slice or a replacement).
/// bash runs it; the parser reads it as text, so it cannot be judged.
pub fn hidden_code(parts: &[Part], quoted: bool) -> bool {
    parts.iter().any(|p| match p {
        Part::Single { text, .. } | Part::AnsiC { text, .. } => quoted && (text.contains("$(") || text.contains('`')),
        Part::Double { parts, .. } | Part::Locale { parts, .. } => hidden_code(parts, true),
        Part::Brace { parts, .. } | Part::ExtGlob { parts, .. } => hidden_code(parts, quoted),
        Part::Param(x) => {
            x.operand.as_ref().and_then(|o| o.parts.as_ref()).is_some_and(|o| hidden_code(o, quoted))
                || x.inner.iter().any(|w| literal_code(w) || w.parts.as_ref().is_some_and(|o| hidden_code(o, true)))
        }
        Part::Arith { parts, .. } => literal_code_in(parts) || hidden_code(parts, true),
        _ => false,
    })
}

/// `strandedSubstitution`: a `<(…)` or `>(…)` glued to a word, which the parser
/// keeps as text while bash runs it: the text from there on.
pub fn stranded_substitution(w: &Word) -> Option<&str> {
    if crate::rm_guard::array_assignment(&w.text) {
        return None;
    }
    let covered: String = w.parts.iter().flatten().map(Part::text).collect();
    let rest = w.text.strip_prefix(&covered)?;
    let bytes = rest.as_bytes();
    let at = (0..bytes.len()).find(|&i| matches!(bytes[i], b'<' | b'>') && bytes.get(i + 1) == Some(&b'(') && (i == 0 || bytes[i - 1] != b'\\'))?;
    rest.get(at..)
}

/// `CODE_TEXT`: text that is code once bash reads it again.
fn code_text(value: &str) -> bool {
    value.contains("$(") || value.contains("<(") || value.contains('`')
}

/// `literalCodeIn`: the literal text of these parts (quotes removed, expansions left out) holds code.
fn literal_code_in(parts: &[Part]) -> bool {
    parts.iter().any(|p| match p {
        Part::Literal { value, .. } | Part::Single { value, .. } | Part::AnsiC { value, .. } => code_text(value),
        Part::Double { parts, .. } | Part::Locale { parts, .. } => literal_code_in(parts),
        _ => false,
    })
}

/// `literalCode`: bash, reading this word's text again as an arithmetic index or an
/// array list, would find code in it. The guard does not evaluate it: it is refused.
pub fn literal_code(w: &Word) -> bool {
    literal_code_in(&parts_of(w))
}

/// Builtins that read their arguments again as names with an index, arithmetic or array lists.
const SECOND_READ_COMMANDS: &[&str] = &["let", "declare", "typeset", "local", "readonly", "unset", "read"];

/// `evaluatesArguments`: a command that reads text of its arguments again as code (`printf` only for `-v`).
pub fn evaluates_arguments(name: &str) -> bool {
    SECOND_READ_COMMANDS.contains(&name) || name == "printf"
}

/// `evaluatedArgumentCode`: any argument of `let`, `declare` and the like (an array
/// assignment written plainly is judged as one instead), the variable of `printf -v`.
pub fn evaluated_argument_code(name: &str, args: &[Word], assigns_array: impl Fn(&str) -> bool) -> bool {
    if SECOND_READ_COMMANDS.contains(&name) {
        return args.iter().any(|w| !assigns_array(&w.text) && (literal_code(w) || parts_of(w).iter().any(|p| matches!(p, Part::Process { .. }))));
    }
    name == "printf" && args.iter().enumerate().any(|(i, w)| (w.text == "-v" && args.get(i + 1).is_some_and(literal_code)) || (w.text.len() > 2 && w.text.starts_with("-v") && literal_code(w)))
}

fn skeleton_of(parts: &[Part]) -> String {
    parts
        .iter()
        .map(|p| match p {
            Part::Literal { value, .. } | Part::Single { value, .. } | Part::AnsiC { value, .. } => value.clone(),
            Part::Double { parts, .. } => skeleton_of(parts),
            _ => OPAQUE_VARIABLE.to_string(),
        })
        .collect()
}

/// `wordSkeleton`: the word as shell code, every expansion replaced by one opaque variable.
pub fn skeleton(w: &Word) -> String {
    skeleton_of(&parts_of(w))
}

/// `sshRemoteWords`: what ssh hands the remote shell, past the host and the options on either side of it.
pub fn ssh_remote_words<'w>(args: &'w [Word], literal: impl Fn(&Word) -> Option<String>) -> Vec<&'w Word> {
    const VALUE_OPTIONS: &str = "BbcDEeFIiJLlmOoPpQRSWw";
    let mut host = false;
    let mut i = 0;
    while i < args.len() {
        let value = literal(&args[i]);
        if value.as_deref() == Some("--") {
            return args.iter().skip(if host { i + 1 } else { i + 2 }).collect();
        }
        let Some(v) = value.filter(|v| v.starts_with('-') && v != "-") else {
            if host {
                return args.iter().skip(i).collect();
            }
            host = true;
            i += 1;
            continue;
        };
        // A code point index against a UTF-16 length, as on the server.
        let cluster = &v[1..];
        if cluster.chars().position(|c| VALUE_OPTIONS.contains(c)).is_some_and(|at| at + 1 == crate::js_text::js_len(cluster)) {
            i += 1;
        }
        i += 1;
    }
    Vec::new()
}

/// `looksDestructive`: a recursive or forced option, or a literal target outside the working folder and not allowed.
pub fn looks_destructive(args: &[Word], literal: impl Fn(&Word) -> Option<String>, allowed: impl Fn(&str) -> bool, cwd: Option<&str>) -> bool {
    let mut over = false;
    for w in args {
        let Some(value) = literal(w).filter(|v| !v.is_empty()) else { continue };
        if !over && value == "--" {
            over = true;
            continue;
        }
        if !over && value.starts_with('-') {
            let b = value.as_bytes();
            let short = b[1..].iter().take_while(|c| c.is_ascii_alphabetic()).any(|c| matches!(c, b'r' | b'R' | b'f'));
            if short || value.starts_with("--rec") || value.starts_with("--for") {
                return true;
            }
            continue;
        }
        if allowed(&value) {
            continue;
        }
        let abs = if value.starts_with('/') { Some(resolve_abs(&from_bash(&value))) } else { cwd.map(|c| resolve(c, &value)) };
        let Some(abs) = abs else {
            if value.split('/').any(|s| s == "..") {
                return true;
            }
            continue;
        };
        match cwd {
            Some(c) if !relative(&resolve_abs(c), &abs).starts_with("..") => {}
            _ => return true,
        }
    }
    false
}

fn launcher_value_options(launcher: &str) -> &'static str {
    match launcher {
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

const LONG_VALUE_OPTIONS: &[&str] = &["--user", "--group", "--chdir", "--unset", "--adjustment", "--kill-after", "--signal", "--max-args", "--max-procs", "--interval"];
const LEADING_OPERAND: &[&str] = &["timeout", "gtimeout", "flock", "chrt"];

/// `opaqueCommandIndex`: the first opaque word where a launcher runs its command, or none.
pub fn opaque_command_index(launcher: &str, args: &[Word], literal: impl Fn(&Word) -> Option<String>) -> Option<usize> {
    if launcher == "find" {
        return (0..args.len().saturating_sub(1)).find(|&i| {
            matches!(literal(&args[i]).as_deref(), Some("-exec" | "-execdir" | "-ok" | "-okdir")) && literal(&args[i + 1]).is_none()
        }).map(|i| i + 1);
    }
    let value_options = launcher_value_options(launcher);
    let mut operand_seen = !LEADING_OPERAND.contains(&launcher);
    let mut i = 0;
    while i < args.len() {
        let value = literal(&args[i]);
        if value.as_deref() == Some("--") {
            return (i + 1 < args.len() && literal(&args[i + 1]).is_none()).then_some(i + 1);
        }
        if let Some(v) = value.as_deref().filter(|v| v.starts_with('-') && v.len() > 1) {
            let short = if v.starts_with("--") { None } else { Some(&v[1..]) };
            let takes = short.is_some_and(|s| s.chars().last().is_some_and(|c| value_options.contains(c)) && !s.ends_with(|c: char| c.is_ascii_digit()));
            if LONG_VALUE_OPTIONS.contains(&v) || takes {
                i += 1;
            }
            i += 1;
            continue;
        }
        if launcher == "env" && is_env_assignment(&args[i].text) {
            i += 1;
            continue;
        }
        if !operand_seen {
            operand_seen = true;
            i += 1;
            continue;
        }
        return value.is_none().then_some(i);
    }
    None
}

/// `/^[A-Za-z_]\w*=/`.
pub fn is_env_assignment(text: &str) -> bool {
    let b = text.as_bytes();
    if !b.first().is_some_and(|c| c.is_ascii_alphabetic() || *c == b'_') {
        return false;
    }
    let n = b.iter().take_while(|c| c.is_ascii_alphanumeric() || **c == b'_').count();
    b.get(n) == Some(&b'=')
}
