//! `server/lib/shell-line.ts`: a shell line as the reviewer reads it, the simple
//! commands of a plain chain with every word literal. Whatever does not fit is
//! `None`, and the caller treats it as «not known».

use regex::Regex;

use crate::shell::{self, parse, s, u, Command, Node, NodeKind, Part, Redirect, Word};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LineCommand {
    pub words: Vec<String>,
    /// Part of a pipe: it runs in a shell of its own.
    pub piped: bool,
    /// Its input is the command before it in the pipe.
    pub fed: bool,
}

/// A word with nothing to expand in it, or `None`. A leading `~/` stays as written.
fn literal_value(word: &Word) -> Option<String> {
    static EXPANDS: std::sync::LazyLock<Option<Regex>> = std::sync::LazyLock::new(|| Regex::new(r"[*?\[]|(^|[^A-Za-z0-9_^])~").ok());
    // A `~` after a letter or a digit is git's (`HEAD~1`): the shell expands it only at the start of a word.
    let bare = |text: &[u16]| {
        let text = s(text);
        let text = text.strip_prefix('~').filter(|rest| rest.starts_with('/')).unwrap_or(&text);
        EXPANDS.as_ref().is_some_and(|re| !re.is_match(text))
    };
    let plain = |part: &Part| match part {
        Part::SingleQuoted { .. } | Part::AnsiC { .. } => true,
        Part::Literal { text, .. } => bare(text),
        Part::DoubleQuoted { parts, .. } => parts.iter().all(|c| matches!(c, Part::Literal { .. })),
        _ => false,
    };
    let literal = match word.parts() {
        Some(parts) => parts.iter().all(plain),
        None => bare(&word.text),
    };
    literal.then(|| s(&word.value()))
}

/// `2>&1` and `2>/dev/null` write no file; every other redirection does, or feeds one in.
fn harmless_redirect(redirect: &Redirect) -> bool {
    let target = redirect.target.as_ref().and_then(literal_value);
    match s(&redirect.operator).as_str() {
        ">&" => matches!(target.as_deref(), Some("1" | "2")),
        ">" => target.as_deref() == Some("/dev/null"),
        _ => false,
    }
}

/// The literal words of a simple command, or `None` when it has a prefix, a
/// redirection to a file or an expansion.
fn literal_words(command: &Command) -> Option<Vec<String>> {
    let name = command.name.as_ref()?;
    if !command.prefix.is_empty() || !command.redirects.iter().all(harmless_redirect) {
        return None;
    }
    std::iter::once(name).chain(&command.suffix).map(literal_value).collect()
}

struct Walk<'a> {
    source: &'a [u16],
    found: Vec<LineCommand>,
}

impl Walk<'_> {
    fn node(&mut self, node: &Node, piped: bool, fed: bool) -> bool {
        let Some(_frame) = shell::enter() else { return false };
        match &node.kind {
            NodeKind::Command(command) => match literal_words(command) {
                Some(words) => {
                    self.found.push(LineCommand { words, piped, fed });
                    true
                }
                None => false,
            },
            NodeKind::Statement(statement) => {
                !statement.background && statement.redirects.iter().all(harmless_redirect) && self.node(&statement.command, piped, fed)
            }
            NodeKind::AndOr { commands, .. } => commands.iter().all(|child| self.node(child, false, false)),
            NodeKind::Pipeline { commands, time, .. } => {
                // The tree keeps no operator: `|&` is read from the text between two commands.
                let only_pipes = commands.windows(2).all(|pair| {
                    let between = shell::slice(self.source, pair[0].end, pair[1].pos);
                    s(between).trim() == "|"
                });
                !time && only_pipes && commands.iter().enumerate().all(|(i, child)| self.node(child, commands.len() > 1, i > 0))
            }
            _ => false,
        }
    }
}

/// The commands of a line made only of `&&`, `||`, `;`, newlines and `|`. `None`
/// for anything else: loops, subshells, functions, background jobs, errors, and
/// any word that is not literal.
pub fn line_commands(line: &str) -> Option<Vec<LineCommand>> {
    shell::with_parser_stack(|| {
        let source = u(line);
        let script = parse(&source);
        if !script.errors.is_empty() || script.commands.is_empty() {
            return None;
        }
        let mut walk = Walk { source: &source, found: Vec::new() };
        let all = script.commands.iter().all(|statement| {
            !statement.background && statement.redirects.iter().all(harmless_redirect) && walk.node(&statement.command, false, false)
        });
        (all && !shell::blown()).then_some(walk.found)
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
