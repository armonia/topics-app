//! `rm-guard-stdin.ts`: what the rm guard knows about text that travels on stdin,
//! the body of a heredoc, a here-string, and what a plain `echo`, `printf` or
//! `cat` writes to a pipe. It says which text a shell would read, `rm.rs` judges it.

use std::borrow::Cow;
use std::rc::Rc;

use super::js::{self, re};
use super::rm_opaque::{self as opaque, OPAQUE_VARIABLE};
use crate::shell::{self, s, u, Node, NodeKind, Part, Redirect, Statement, Word, U};

/// Text on stdin. `known` is false when a piece could not be read: it then stands
/// in `source` as an opaque variable. `too_long` text was dropped: no shell may read it.
#[derive(Debug, Clone, Default)]
pub struct Feed {
    pub source: U,
    pub known: bool,
    pub too_long: bool,
}

/// A pipe whose groups copy their input twice doubles the text at each step.
const MAX_FED_TEXT: usize = 128 * 1024;

type Literal<'a> = dyn Fn(&Word) -> Option<String> + 'a;

fn known(source: U) -> Feed {
    Feed { source, known: true, too_long: false }
}

/// One piece nobody read.
fn unknown() -> Feed {
    Feed { source: u(OPAQUE_VARIABLE), known: false, too_long: false }
}

/// The output of a command nobody read: lines of its own.
fn unknown_output() -> Feed {
    Feed { source: u(&format!("{OPAQUE_VARIABLE}\n")), known: false, too_long: false }
}

fn nothing() -> Feed {
    known(U::new())
}

/// Whether this operand names the stdin of the command itself.
pub fn names_stdin(operand: &str) -> bool {
    ["-", "/dev/stdin", "/dev/fd/0"].contains(&operand)
}

/// The words bash expands in the redirects of any node: each target, and each
/// expansion in the body of an unquoted heredoc. A body expands as inside double
/// quotes, and its plain text is data: only the expansions are handed over.
pub fn redirect_words(redirects: &[Redirect]) -> Vec<Cow<'_, Word>> {
    let mut out = Vec::new();
    for r in redirects {
        out.extend(r.target.as_ref().map(Cow::Borrowed));
        let heredoc = r.heredoc.borrow();
        let parts = heredoc.body.as_ref().and_then(Word::parts).unwrap_or(&[]);
        for part in parts.iter().filter(|p| !matches!(p, Part::Literal { .. })) {
            let text = part.text().to_vec();
            let quoted = Part::DoubleQuoted { text: text.clone(), parts: vec![part.clone()] };
            out.push(Cow::Owned(Word::fixed(text, r.pos, r.end, Some(Rc::new(vec![quoted])))));
        }
    }
    out
}

/// Words joined as `echo` joins them, the ones the guard cannot resolve kept as their skeleton.
fn words_feed(words: &[Word], literal: &Literal) -> Feed {
    let mut all = true;
    let pieces: Vec<U> = words
        .iter()
        .map(|w| match literal(w) {
            Some(value) => u(&value),
            None => {
                all = false;
                opaque::word_skeleton(w)
            }
        })
        .collect();
    Feed { source: pieces.join(&u16::from(b' ')), known: all, too_long: false }
}

fn join_feeds(feeds: &[Feed]) -> Feed {
    let all = feeds.iter().all(|f| f.known);
    let length = feeds.iter().map(|f| f.source.len()).sum::<usize>();
    if feeds.iter().any(|f| f.too_long) || length > MAX_FED_TEXT {
        return Feed { source: U::new(), known: all, too_long: true };
    }
    shell::charge(length);
    Feed { source: feeds.iter().flat_map(|f| f.source.iter().copied()).collect(), known: all, too_long: false }
}

/// Unquoted, the shell drops a backslash before `$`, a backtick, a backslash or a line end.
fn unescape_heredoc(body: &[u16]) -> U {
    let mut out = U::with_capacity(body.len());
    let mut i = 0;
    while let Some(&c) = body.get(i) {
        match (c, body.get(i + 1)) {
            (92, Some(10)) => i += 2,
            (92, Some(&next @ (36 | 96 | 92))) => {
                out.push(next);
                i += 2;
            }
            _ => {
                out.push(c);
                i += 1;
            }
        }
    }
    out
}

/// The text a heredoc or here-string hands over, or `None` for any other redirect.
fn redirect_feed(redirect: &Redirect, literal: &Literal) -> Option<Feed> {
    let operator = s(&redirect.operator);
    if operator == "<<<" {
        return Some(redirect.target.as_ref().map_or_else(unknown, |t| words_feed(std::slice::from_ref(t), literal)));
    }
    if !operator.starts_with("<<") {
        return None;
    }
    let content = redirect.content.borrow().clone()?;
    let quoted = redirect.heredoc.borrow().quoted;
    Some(known(if quoted { content } else { unescape_heredoc(&content) }))
}

/// What these redirects put on stdin, or `None` when none of them does it with text written in the command.
pub fn redirect_feeds(redirects: &[Redirect], literal: &Literal) -> Option<Vec<Feed>> {
    let feeds: Vec<Feed> = redirects.iter().filter_map(|r| redirect_feed(r, literal)).collect();
    (!feeds.is_empty()).then_some(feeds)
}

/// The backslash escapes `printf` and `echo -e` read.
fn decode_escapes(text: &[u16]) -> U {
    let digit = |at: usize, radix: u32| text.get(at).and_then(|&c| char::from_u32(u32::from(c))).and_then(|c| c.to_digit(radix));
    let mut out = U::with_capacity(text.len());
    let mut i = 0;
    while let Some(&c) = text.get(i) {
        let Some(&next) = text.get(i + 1).filter(|_| c == 92) else {
            out.push(c);
            i += 1;
            continue;
        };
        // `\xHH`, `\uHHHH`, `\NNN`: where the digits start, how many, in which base.
        let (from, most, radix) = match next {
            120 => (i + 2, 2, 16),
            117 => (i + 2, 4, 16),
            _ => (i + 1, 4, 8),
        };
        let mut value = 0u32;
        let mut read = 0;
        while read < most {
            let Some(d) = digit(from + read, radix) else { break };
            value = value * radix + d;
            read += 1;
        }
        if read > 0 {
            // `String.fromCharCode` keeps the low sixteen bits, octal the low eight.
            out.push(if radix == 8 { (value & 0xff) as u16 } else { value as u16 });
            i = from + read;
            continue;
        }
        match next {
            97 => out.push(7),
            98 => out.push(8),
            101 => out.push(27),
            102 => out.push(12),
            110 => out.push(10),
            114 => out.push(13),
            116 => out.push(9),
            118 => out.push(11),
            34 | 39 | 92 => out.push(next),
            _ => out.extend_from_slice(&[92, next]),
        }
        i += 2;
    }
    out
}

fn echo_feed(args: &[Word], literal: &Literal) -> Feed {
    let mut i = 0;
    let mut escapes = false;
    let mut line_end = true;
    while let Some(option) = args.get(i).map(|w| s(&w.value())).filter(|o| re!(r"^-[neE]+$").is_match(o)) {
        if option.contains('n') {
            line_end = false;
        }
        if option.contains(['e', 'E']) {
            escapes = option.rfind('e') > option.rfind('E');
        }
        i += 1;
    }
    let mut feed = words_feed(args.get(i..).unwrap_or(&[]), literal);
    if escapes {
        feed.source = decode_escapes(&feed.source);
    }
    if line_end {
        feed.source.push(10);
    }
    feed
}

/// `printf` with `%s`, `%b` and `%%`; any other directive is a piece nobody read.
fn format_feed(args: &[Word], literal: &Literal) -> Feed {
    let after = if args.first().is_some_and(|w| w.value() == u("--")) { args.get(1..).unwrap_or(&[]) } else { args };
    let format = after.first().and_then(literal).filter(|f| !f.starts_with('-'));
    let Some(format) = format else {
        let mut feed = words_feed(args, literal);
        feed.known = false;
        return feed;
    };
    let pieces: Vec<&str> = re!(r"(?s:%[-+ #0]*[0-9]*(?:\.[0-9]+)?.|[^%]+|%)").find_iter(&format).map(|m| m.as_str()).collect();
    let values: Vec<Feed> = after.iter().skip(1).map(|w| words_feed(std::slice::from_ref(w), literal)).collect();
    let mut out: Vec<Feed> = Vec::new();
    let mut length = 0;
    let mut used = 0;
    // The format is used again until the arguments are over.
    loop {
        let before = used;
        for piece in &pieces {
            let feed = if *piece == "%%" {
                known(u("%"))
            } else if !piece.starts_with('%') {
                known(decode_escapes(&u(piece)))
            } else {
                let value = values.get(used).cloned().unwrap_or_else(nothing);
                used += 1;
                match *piece {
                    "%s" => value,
                    "%b" => Feed { source: decode_escapes(&value.source), ..value },
                    _ => unknown(),
                }
            };
            length += feed.source.len();
            out.push(feed);
            // Past the limit the text is dropped anyway: a long format is not repeated for every argument.
            if length > MAX_FED_TEXT || out.len() > MAX_FED_TEXT {
                return Feed { source: U::new(), known: false, too_long: true };
            }
        }
        if !(used > before && used < values.len()) {
            break;
        }
    }
    join_feeds(&out)
}

/// What `cat` and `tee` write: their input, and for `cat` the files it names, which nobody read.
fn copy_feed(name: &str, args: &[Word], input: &[Feed], literal: &Literal) -> Feed {
    let operands: Vec<Option<String>> = if name == "cat" {
        args.iter().map(literal).filter(|v| v.as_deref().is_none_or(|v| v == "-" || !v.starts_with('-'))).collect()
    } else {
        Vec::new()
    };
    if operands.is_empty() {
        return if input.is_empty() { unknown_output() } else { join_feeds(input) };
    }
    let mut out = Vec::new();
    for operand in operands {
        if operand.as_deref().is_some_and(names_stdin) && !input.is_empty() {
            out.extend_from_slice(input);
        } else {
            out.push(unknown_output());
        }
        if out.len() > MAX_FED_TEXT {
            return Feed { source: U::new(), known: false, too_long: true };
        }
    }
    join_feeds(&out)
}

/// Whether stdout goes to a plain file instead of the pipe.
fn leaves_pipe(redirects: &[Redirect], literal: &Literal) -> bool {
    redirects.iter().any(|r| {
        let writes = re!(r"^&?>[>|]?$").is_match(&s(&r.operator)) && r.descriptor.unwrap_or(1) == 1 && r.variable_name.is_none();
        let file = r.target.as_ref().filter(|_| writes).and_then(literal);
        file.is_some_and(|f| !f.starts_with("/dev/"))
    })
}

fn statement_feed(statement: &Statement, input: &[Feed], literal: &Literal) -> Feed {
    if leaves_pipe(&statement.redirects, literal) {
        return nothing();
    }
    let own = redirect_feeds(&statement.redirects, literal);
    output_feed(&statement.command, own.as_deref().unwrap_or(input), literal)
}

/// What `node` writes on its stdout, `input` being what it reads: `echo`, `printf`,
/// `cat` and `tee`, alone or inside groups, lists, pipes, branches and loops.
/// Whatever else runs there is a piece nobody read.
pub fn output_feed(node: &Node, input: &[Feed], literal: &Literal) -> Feed {
    let Some(_frame) = shell::enter() else { return Feed { source: U::new(), known: false, too_long: true } };
    let list = |statements: &[Statement]| join_feeds(&statements.iter().map(|st| statement_feed(st, input, literal)).collect::<Vec<_>>());
    let all = |nodes: &[&Node]| join_feeds(&nodes.iter().map(|n| output_feed(n, input, literal)).collect::<Vec<_>>());
    match &node.kind {
        NodeKind::Command(command) => {
            let Some(name_word) = command.name.as_ref().filter(|_| !leaves_pipe(&command.redirects, literal)) else { return nothing() };
            let full = literal(name_word).unwrap_or_default();
            match js::basename(&full) {
                "echo" => echo_feed(&command.suffix, literal),
                "printf" => format_feed(&command.suffix, literal),
                name @ ("cat" | "tee") => {
                    let own = redirect_feeds(&command.redirects, literal);
                    copy_feed(name, &command.suffix, own.as_deref().unwrap_or(input), literal)
                }
                _ => unknown_output(),
            }
        }
        NodeKind::Statement(statement) => statement_feed(statement, input, literal),
        NodeKind::Pipeline { commands, .. } => {
            let mut from = input.to_vec();
            let mut last = None;
            for command in commands {
                let feed = output_feed(command, &from, literal);
                from = vec![feed.clone()];
                last = Some(feed);
            }
            last.or_else(|| input.first().cloned()).unwrap_or_else(unknown_output)
        }
        NodeKind::AndOr { commands, .. } => all(&commands.iter().collect::<Vec<_>>()),
        NodeKind::CompoundList(body) => list(&body.commands),
        NodeKind::Subshell { body } | NodeKind::BraceGroup { body } => list(&body.commands),
        NodeKind::For { body, .. } | NodeKind::Select { body, .. } | NodeKind::ArithmeticFor { body, .. } => list(&body.commands),
        NodeKind::While { clause, body, .. } => join_feeds(&[list(&clause.commands), list(&body.commands)]),
        NodeKind::If { clause, then, other } => {
            let mut feeds = vec![list(&clause.commands), list(&then.commands)];
            feeds.extend(other.as_deref().map(|n| output_feed(n, input, literal)));
            join_feeds(&feeds)
        }
        NodeKind::Case { items, .. } => join_feeds(&items.iter().map(|i| list(&i.body.commands)).collect::<Vec<_>>()),
        _ => unknown_output(),
    }
}
