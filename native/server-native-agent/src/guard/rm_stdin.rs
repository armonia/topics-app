//! `rm-guard-stdin.ts`: text that travels on stdin — the body of a heredoc, a
//! here-string, and what a plain `echo`, `printf` or `cat` writes to a pipe.
//! It says which text a shell would read; `rm.rs` judges it.

use std::rc::Rc;

use super::js::{self, re};
use super::rm_opaque::{word_skeleton, OPAQUE_VARIABLE};
use crate::shell::{self, s, u, List, Node, NodeKind, Part, Redirect, Statement, Word, U};

/// A pipe whose groups copy their input twice doubles the text at each step:
/// past this length (in UTF-16 units) it is not kept.
const MAX_FED_TEXT: usize = 128 * 1024;

/// Text on stdin. `known` is false when a piece could not be read: it then stands
/// in `source` as an opaque variable. `too_long` text was dropped: no shell may read it.
#[derive(Debug, Clone)]
pub struct Feed {
    pub source: Rc<[u16]>,
    pub known: bool,
    pub too_long: bool,
}

/// How a word reads, or `None` when it depends on an expansion.
pub type Literal<'a> = dyn Fn(&Word) -> Option<String> + 'a;

fn feed(source: U, known: bool) -> Feed {
    Feed { source: source.into(), known, too_long: false }
}

/// One piece nobody read.
fn unknown() -> Feed {
    feed(u(OPAQUE_VARIABLE), false)
}

/// The output of a command nobody read: lines of its own.
fn unknown_output() -> Feed {
    feed(u(&format!("{OPAQUE_VARIABLE}\n")), false)
}

fn nothing() -> Feed {
    feed(U::new(), true)
}

/// Whether this operand names the stdin of the command itself.
pub fn names_stdin(operand: &str) -> bool {
    matches!(operand, "-" | "/dev/stdin" | "/dev/fd/0")
}

/// The words bash expands in the redirects of any node: each target, and each
/// expansion in the body of an unquoted heredoc. A body expands as inside double
/// quotes, and its plain text is data: only the expansions are handed over.
pub fn redirect_words(redirects: &[Redirect]) -> Vec<Word> {
    let mut words = Vec::new();
    for r in redirects {
        words.extend(r.target.clone());
        words.extend(r.body_expansions().into_iter().map(|part| {
            let text = part.text().to_vec();
            let quoted = Part::DoubleQuoted { text: text.clone(), parts: vec![part] };
            Word::fixed(text, r.pos, r.end, Some(Rc::new(vec![quoted])))
        }));
    }
    words
}

/// Words joined as `echo` joins them, the ones the guard cannot resolve kept as their skeleton.
fn words_feed(words: &[Word], literal: &Literal) -> Feed {
    let mut known = true;
    let mut source = U::new();
    for (i, word) in words.iter().enumerate() {
        if i > 0 {
            source.push(u16::from(b' '));
        }
        match literal(word) {
            Some(value) => source.extend(u(&value)),
            None => {
                known = false;
                source.extend(word_skeleton(word));
            }
        }
        // Past the limit the text is dropped anyway: no need to build it.
        if source.len() > MAX_FED_TEXT * 2 {
            return Feed { source: Rc::from([]), known: false, too_long: true };
        }
    }
    feed(source, known)
}

fn join_feeds<'f>(feeds: impl IntoIterator<Item = &'f Feed>) -> Feed {
    let mut source = U::new();
    let (mut known, mut too_long, mut length) = (true, false, 0usize);
    for one in feeds {
        length = length.saturating_add(one.source.len());
        known &= one.known;
        too_long |= one.too_long || length > MAX_FED_TEXT;
        if !too_long {
            source.extend_from_slice(&one.source);
        }
    }
    if too_long {
        source.clear();
    }
    Feed { source: source.into(), known, too_long }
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
    if redirect.heredoc_quoted() {
        return Some(feed(content, true));
    }
    // Unquoted, the shell drops a backslash before `$`, a backtick, a backslash or a line end.
    let mut source = U::with_capacity(content.len());
    let mut i = 0;
    while let Some(&c) = content.get(i) {
        match content.get(i + 1) {
            Some(&10) if c == 92 => i += 2,
            Some(&next) if c == 92 && matches!(next, 36 | 96 | 92) => {
                source.push(next);
                i += 2;
            }
            _ => {
                source.push(c);
                i += 1;
            }
        }
    }
    Some(feed(source, true))
}

/// What these redirects put on stdin, or `None` when none of them does it with
/// text written in the command.
pub fn redirect_feeds(redirects: &[Redirect], literal: &Literal) -> Option<Vec<Feed>> {
    let feeds: Vec<Feed> = redirects.iter().filter_map(|r| redirect_feed(r, literal)).collect();
    (!feeds.is_empty()).then_some(feeds)
}

/// The backslash escapes `printf` and `echo -e` read.
fn decode_escapes(text: &[u16]) -> U {
    let hex_run = |from: usize, max: usize, radix: u32| -> (u32, usize) {
        let mut value = 0;
        let mut n = 0;
        while n < max {
            let Some(d) = text.get(from + n).and_then(|&c| char::from_u32(u32::from(c))).and_then(|c| c.to_digit(radix)) else { break };
            value = value * radix + d;
            n += 1;
        }
        (value, n)
    };
    let mut out = U::with_capacity(text.len());
    let mut i = 0;
    while let Some(&c) = text.get(i) {
        let Some(&next) = text.get(i + 1).filter(|_| c == 92) else {
            out.push(c);
            i += 1;
            continue;
        };
        let (value, taken) = match next {
            0x78 => hex_run(i + 2, 2, 16),
            0x75 => hex_run(i + 2, 4, 16),
            _ => (0, 0),
        };
        if taken > 0 {
            out.push(value as u16);
            i += 2 + taken;
            continue;
        }
        let (octal, digits) = hex_run(i + 1, 4, 8);
        if digits > 0 {
            out.push((octal & 0xff) as u16);
            i += 1 + digits;
            continue;
        }
        match next {
            0x61 => out.push(7),
            0x62 => out.push(8),
            0x65 => out.push(27),
            0x66 => out.push(12),
            0x6e => out.push(10),
            0x72 => out.push(13),
            0x74 => out.push(9),
            0x76 => out.push(11),
            34 | 39 | 92 => out.push(next),
            _ => out.extend([92, next]),
        }
        i += 2;
    }
    out
}

fn echo_feed(args: &[Word], literal: &Literal) -> Feed {
    let mut i = 0;
    let mut escapes = false;
    let mut line_end = true;
    while let Some(word) = args.get(i) {
        let option = s(&word.value());
        if !re!(r"^-[neE]+$").is_match(&option) {
            break;
        }
        if option.contains('n') {
            line_end = false;
        }
        if option.contains(['e', 'E']) {
            escapes = option.rfind('e') > option.rfind('E');
        }
        i += 1;
    }
    let words = words_feed(args.get(i..).unwrap_or(&[]), literal);
    let mut source = if escapes { decode_escapes(&words.source) } else { words.source.to_vec() };
    if line_end {
        source.push(10);
    }
    Feed { source: source.into(), known: words.known, too_long: words.too_long }
}

/// `printf` with `%s`, `%b` and `%%`; any other directive is a piece nobody read.
fn format_feed(args: &[Word], literal: &Literal) -> Feed {
    let after = if args.first().is_some_and(|w| s(&w.value()) == "--") { args.get(1..).unwrap_or(&[]) } else { args };
    let format = after.first().and_then(literal);
    let Some(format) = format.filter(|f| !f.starts_with('-')) else {
        let mut all = words_feed(args, literal);
        all.known = false;
        return all;
    };
    let pieces: Vec<&str> = re!(r"%[-+ #0]*[0-9]*(?:\.[0-9]+)?(?s:.)|[^%]+|%").find_iter(&format).map(|m| m.as_str()).collect();
    let values: Vec<Feed> = after.iter().skip(1).map(|w| words_feed(std::slice::from_ref(w), literal)).collect();
    let mut out: Vec<Feed> = Vec::new();
    let (mut used, mut length) = (0usize, 0usize);
    // The format is used again until the arguments are over.
    loop {
        let before = used;
        for piece in &pieces {
            let one = if *piece == "%%" {
                feed(u("%"), true)
            } else if !piece.starts_with('%') {
                feed(decode_escapes(&u(piece)), true)
            } else {
                let value = values.get(used).cloned().unwrap_or_else(nothing);
                used += 1;
                match *piece {
                    "%s" => value,
                    "%b" => Feed { source: decode_escapes(&value.source).into(), ..value },
                    _ => unknown(),
                }
            };
            length = length.saturating_add(one.source.len()).saturating_add(1);
            out.push(one);
            // A long format over many arguments is a product: what is past the limit is not built.
            if length > MAX_FED_TEXT * 4 {
                shell::charge(length);
                return Feed { source: Rc::from([]), known: false, too_long: true };
            }
        }
        if used <= before || used >= values.len() {
            break;
        }
    }
    shell::charge(length);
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
    let other = [unknown_output()];
    join_feeds(operands.iter().flat_map(|v| {
        if v.as_deref().is_some_and(names_stdin) && !input.is_empty() {
            input.iter()
        } else {
            other.iter()
        }
    }))
}

/// Whether stdout goes to a plain file instead of the pipe.
fn leaves_pipe(redirects: &[Redirect], literal: &Literal) -> bool {
    redirects.iter().any(|r| {
        let Some(target) = &r.target else { return false };
        if !re!(r"^&?>[>|]?$").is_match(&s(&r.operator)) || r.variable_name.is_some() {
            return false;
        }
        let descriptor = if r.has_descriptor {
            let digits: String = shell::s(shell::slice(&r.src, r.pos, r.end)).chars().take_while(char::is_ascii_digit).collect();
            digits.parse::<u64>().unwrap_or(1)
        } else {
            1
        };
        descriptor == 1 && literal(target).is_some_and(|file| !file.starts_with("/dev/"))
    })
}

fn list_feed(statements: &[Statement], input: &[Feed], literal: &Literal) -> Vec<Feed> {
    statements.iter().map(|st| statement_feed(st, input, literal)).collect()
}

fn body_feed(body: &List, input: &[Feed], literal: &Literal) -> Feed {
    join_feeds(&list_feed(&body.commands, input, literal))
}

fn statement_feed(st: &Statement, input: &[Feed], literal: &Literal) -> Feed {
    let Some(_frame) = shell::enter() else { return unknown_output() };
    if leaves_pipe(&st.redirects, literal) {
        return nothing();
    }
    match redirect_feeds(&st.redirects, literal) {
        Some(own) => output_feed(&st.command, &own, literal),
        None => output_feed(&st.command, input, literal),
    }
}

/// What `node` writes on its stdout, `input` being what it reads: `echo`,
/// `printf`, `cat` and `tee`, alone or inside groups, lists, pipes, branches and
/// loops. Whatever else runs there is a piece nobody read.
pub fn output_feed(node: &Node, input: &[Feed], literal: &Literal) -> Feed {
    let Some(_frame) = shell::enter() else { return unknown_output() };
    let lists = |bodies: &[&List]| {
        let parts: Vec<Feed> = bodies.iter().map(|b| body_feed(b, input, literal)).collect();
        join_feeds(&parts)
    };
    match &node.kind {
        NodeKind::Command(command) => {
            let Some(name_word) = command.name.as_ref().filter(|_| !leaves_pipe(&command.redirects, literal)) else { return nothing() };
            let name = literal(name_word).unwrap_or_default();
            match js::basename(&name) {
                "echo" => echo_feed(&command.suffix, literal),
                "printf" => format_feed(&command.suffix, literal),
                name @ ("cat" | "tee") => {
                    let own = redirect_feeds(&command.redirects, literal);
                    copy_feed(name, &command.suffix, own.as_deref().unwrap_or(input), literal)
                }
                _ => unknown_output(),
            }
        }
        NodeKind::Statement(st) => statement_feed(st, input, literal),
        NodeKind::Pipeline { commands, .. } => {
            let mut from = input.to_vec();
            for n in commands {
                from = vec![output_feed(n, &from, literal)];
            }
            from.into_iter().next().unwrap_or_else(unknown_output)
        }
        NodeKind::AndOr { commands, .. } => {
            let parts: Vec<Feed> = commands.iter().map(|n| output_feed(n, input, literal)).collect();
            join_feeds(&parts)
        }
        NodeKind::CompoundList(list) => lists(&[list]),
        NodeKind::Subshell { body } | NodeKind::BraceGroup { body } => lists(&[body]),
        NodeKind::For { body, .. } | NodeKind::Select { body, .. } | NodeKind::ArithmeticFor { body, .. } => lists(&[body]),
        NodeKind::While { clause, body, .. } => lists(&[clause, body]),
        NodeKind::If { clause, then, other } => {
            let mut parts = vec![body_feed(clause, input, literal), body_feed(then, input, literal)];
            parts.extend(other.as_deref().map(|n| output_feed(n, input, literal)));
            join_feeds(&parts)
        }
        NodeKind::Case { items, .. } => {
            let bodies: Vec<&List> = items.iter().map(|i| &i.body).collect();
            lists(&bodies)
        }
        _ => unknown_output(),
    }
}
