//! `shell-line.ts`: a shell line as the reviewer reads it, the simple commands
//! of a plain chain with every word literal. Whatever does not fit is `None`,
//! and the caller treats `None` as «not known».

use crate::guard::js::re;
use crate::shell::{self, parse, s, u, Command, Node, NodeKind, Part, Redirect, Word};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LineCommand {
    pub words: Vec<String>,
    /// Part of a pipe: it runs in a shell of its own.
    pub piped: bool,
    /// Its input is the command before it in the pipe.
    pub fed: bool,
}

/// The text of a word with nothing to expand in it. A leading `~/` stays as written.
fn literal_value(word: &Word) -> Option<String> {
    let plain = |part: &Part| match part {
        Part::SingleQuoted { .. } | Part::AnsiC { .. } => true,
        // A `~` after a letter or a digit is git's (`HEAD~1`): the shell expands it only at the start of a word.
        Part::Literal { text, .. } => {
            let text = s(text);
            let text = re!(r"^~/").replace(&text, "/");
            !re!(r"[*?\[]|(^|[^A-Za-z0-9_^])~").is_match(&text)
        }
        Part::DoubleQuoted { parts, .. } => parts.iter().all(|c| matches!(c, Part::Literal { .. })),
        _ => false,
    };
    let fallback;
    let parts: &[Part] = match word.parts() {
        Some(parts) => parts,
        None => {
            fallback = [Part::Literal { value: word.value(), text: word.text.clone() }];
            &fallback
        }
    };
    parts.iter().all(plain).then(|| s(&word.value()))
}

/// `2>&1` and `2>/dev/null` write no file; every other redirection does, or feeds one in.
fn harmless_redirect(redirect: &Redirect) -> bool {
    let target = redirect.target.as_ref().and_then(literal_value);
    if redirect.operator == u(">&") {
        return target.is_some_and(|t| t == "1" || t == "2");
    }
    redirect.operator == u(">") && target.as_deref() == Some("/dev/null")
}

fn literal_words(command: &Command) -> Option<Vec<String>> {
    let name = command.name.as_ref()?;
    if !command.prefix.is_empty() || !command.redirects.iter().all(harmless_redirect) {
        return None;
    }
    std::iter::once(name).chain(command.suffix.iter()).map(literal_value).collect()
}

fn walk(node: &Node, piped: bool, fed: bool, source: &[u16], found: &mut Vec<LineCommand>) -> bool {
    let Some(_frame) = shell::enter() else { return false };
    match &node.kind {
        NodeKind::Command(command) => literal_words(command).map(|words| found.push(LineCommand { words, piped, fed })).is_some(),
        NodeKind::Statement(st) => !st.background && st.redirects.iter().all(harmless_redirect) && walk(&st.command, piped, fed, source, found),
        NodeKind::AndOr { commands, .. } => commands.iter().all(|c| walk(c, false, false, source, found)),
        NodeKind::Pipeline { commands, time, .. } => {
            // Only `|`: the parser keeps no operator, `|&` is read off the text between two commands.
            let merged = commands.windows(2).any(|w| matches!(w, [a, b] if shell::slice(source, a.end, b.pos).windows(2).any(|p| p == [124, 38])));
            !time && !merged && commands.iter().enumerate().all(|(i, c)| walk(c, commands.len() > 1, i > 0, source, found))
        }
        _ => false,
    }
}

/// The commands of a line made only of `&&`, `||`, `;`, newlines and `|`.
pub fn line_commands(line: &str) -> Option<Vec<LineCommand>> {
    shell::with_parser_stack(|| {
        let source = u(line);
        let script = parse(&source);
        if !script.errors.is_empty() || script.commands.is_empty() {
            return None;
        }
        let mut found = Vec::new();
        let all = script.commands.iter().all(|st| {
            !st.background && st.redirects.iter().all(harmless_redirect) && walk(&st.command, false, false, &source, &mut found)
        });
        (all && !shell::blown()).then_some(found)
    })
    .flatten()
}

/// git accepts a long option in any unambiguous abbreviation: `--exe` is `--exec`.
pub fn uses_long_option(args: &[String], names: &[&str]) -> bool {
    args.iter().any(|a| {
        let name = a.split('=').next().unwrap_or("");
        name.starts_with("--") && name.len() > 2 && names.iter().any(|n| n.starts_with(name))
    })
}
