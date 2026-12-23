//! The words of a shell command as the `unbash` parser reads them (the npm
//! package `rm-guard.ts` parses with): quotes, expansions, nested command
//! substitutions, heredoc delimiters. Only what the rm guard reads is kept.
//!
//! Offsets are byte offsets into the source: every one of them sits next to an
//! ASCII metacharacter, so slicing at them is always on a char boundary.

use crate::shell_parser::{parse_region, Script};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

#[derive(Debug, Clone)]
pub struct Word {
    pub text: String,
    /// The word after quote removal, expansions kept as written (`WordImpl.value`).
    pub value: String,
    /// None for a plain literal: the rm guard then reads `value` and `text`.
    pub parts: Option<Vec<Part>>,
}

#[derive(Debug, Clone)]
pub struct Param {
    pub text: String,
    pub parameter: String,
    /// An operator, an index, `!`, `#`, a slice or a replacement: not a plain read.
    pub modified: bool,
    /// Index, slice or replacement: text bash reads again as arithmetic or as a pattern.
    pub opaque: bool,
    pub operand: Option<Word>,
    /// The index, slice or replacement as words, for the code in them.
    pub inner: Vec<Word>,
}

#[derive(Debug, Clone)]
pub enum Part {
    Literal { value: String, text: String },
    Single { value: String, text: String },
    AnsiC { value: String, text: String },
    Double { text: String, parts: Vec<Part> },
    Locale { text: String, parts: Vec<Part> },
    Simple { text: String },
    Param(Box<Param>),
    /// `$(...)`, `${ ...; }` or a backtick.
    Command { text: String, script: Option<Rc<Script>> },
    Process { text: String, script: Option<Rc<Script>> },
    /// `$((...))` or `$[...]`, with the parts of its body read as one word.
    Arith { text: String, parts: Vec<Part> },
    ExtGlob { text: String, parts: Vec<Part> },
    Brace { text: String, parts: Vec<Part> },
}

impl Part {
    pub fn text(&self) -> &str {
        match self {
            Part::Literal { text, .. } | Part::Single { text, .. } | Part::AnsiC { text, .. } => text,
            Part::Double { text, .. } | Part::Locale { text, .. } | Part::Simple { text } => text,
            Part::Command { text, .. } | Part::Process { text, .. } | Part::Arith { text, .. } => text,
            Part::ExtGlob { text, .. } | Part::Brace { text, .. } => text,
            Part::Param(p) => &p.text,
        }
    }
}

/// unbash's `MAX_SYNTAX_NESTING`: 256 levels of one kind are read, the 257th is a
/// syntax error, and a command that does not parse is refused.
pub(crate) const MAX_DEPTH: usize = 256;

/// Levels of every kind open at once (substitutions, compound commands), past
/// which the command is refused: the stack of the gate's thread holds this many.
const MAX_OPEN: usize = 1100;

/// One top-level parse: how much nested code it has read, and whether it gave up.
struct Budget {
    /// Bytes of nested regions parsed so far, against `limit`.
    work: usize,
    limit: usize,
    open: usize,
    exceeded: bool,
    /// A region of the top-level source is parsed once: the parser reads an
    /// assignment's value twice, and without this `x=$(x=$(...))` cost 2^depth.
    parsed: HashMap<(usize, usize), Rc<Script>>,
    top: (usize, usize),
}

thread_local! {
    static BUDGET: RefCell<Option<Budget>> = const { RefCell::new(None) };
}

fn with_budget<T>(f: impl FnOnce(&mut Budget) -> T) -> Option<T> {
    BUDGET.with(|b| b.borrow_mut().as_mut().map(f))
}

/// Parses `src` within a budget: past the depth, the open levels or the work
/// allowed (linear in the length), the script is flagged as not parsed.
pub(crate) fn budgeted(src: &str, parse: impl FnOnce() -> Script) -> Script {
    let budget = Budget { work: 0, limit: src.len().saturating_mul(2 * (MAX_DEPTH + 1)) + (1 << 20), open: 0, exceeded: false, parsed: HashMap::new(), top: (src.as_ptr() as usize, src.len()) };
    let outer = BUDGET.with(|b| b.replace(Some(budget)));
    let mut script = parse();
    let budget = BUDGET.with(|b| b.replace(outer));
    script.errors |= budget.is_some_and(|b| b.exceeded);
    script
}

/// The parse gave up: every scanner stops reading, and the command is refused.
pub(crate) fn exceeded() -> bool {
    with_budget(|b| b.exceeded).unwrap_or(false)
}

pub(crate) fn exceed() {
    with_budget(|b| b.exceeded = true);
}

/// Opens one level of nesting; false (and the parse given up) past `MAX_OPEN`.
pub(crate) fn open_level() -> bool {
    with_budget(|b| {
        b.open += 1;
        if b.open > MAX_OPEN {
            b.exceeded = true;
        }
        !b.exceeded
    })
    .unwrap_or(true)
}

pub(crate) fn close_level() {
    with_budget(|b| b.open = b.open.saturating_sub(1));
}

/// The script of a substitution at `depth`, parsed once per region of the top-level source.
pub(crate) fn nested_script(src: &str, start: usize, end: usize, depth: usize) -> Option<Rc<Script>> {
    if depth > MAX_DEPTH {
        exceed();
    }
    if exceeded() {
        return None;
    }
    let top = with_budget(|b| b.top == (src.as_ptr() as usize, src.len())).unwrap_or(false);
    if top {
        if let Some(Some(hit)) = with_budget(|b| b.parsed.get(&(start, end)).cloned()) {
            return Some(hit);
        }
    }
    let over = with_budget(|b| {
        b.work = b.work.saturating_add(end.saturating_sub(start));
        if b.work > b.limit {
            b.exceeded = true;
        }
        b.exceeded
    });
    if over == Some(true) {
        return None;
    }
    if !open_level() {
        close_level();
        return None;
    }
    let script = Rc::new(parse_region(src, start, end, depth));
    close_level();
    if top {
        with_budget(|b| b.parsed.insert((start, end), script.clone()));
    }
    Some(script)
}

pub fn is_meta(c: u8) -> bool {
    matches!(c, b'|' | b'&' | b';' | b'(' | b')' | b'<' | b'>' | b' ' | b'\t' | b'\n')
}

pub(crate) fn is_special(c: u8) -> bool {
    is_meta(c) || matches!(c, b'\\' | b'\'' | b'"' | b'$' | b'`' | b'{')
}

pub(crate) fn is_id_start(c: u8) -> bool {
    c.is_ascii_alphabetic() || c == b'_'
}

pub(crate) fn is_id(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_'
}

pub(crate) fn is_extglob_prefix(c: u8) -> bool {
    matches!(c, b'?' | b'@' | b'*' | b'+' | b'!' | b'=')
}

/// `unescapeBareValue`: a backslash keeps the next char, a backslash-newline disappears.
pub fn unescape_bare(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match chars.next() {
            None => out.push('\\'),
            Some('\n') => {}
            Some(n) => out.push(n),
        }
    }
    out
}

pub(crate) fn dequote(parts: &[Part]) -> String {
    parts.iter().map(|p| if let Part::Literal { value, .. } = p { value.as_str() } else { p.text() }).collect()
}

/// `WordImpl.value`.
pub fn word_value(text: &str, parts: &Option<Vec<Part>>) -> String {
    let Some(parts) = parts else { return unescape_bare(text) };
    parts
        .iter()
        .map(|p| match p {
            Part::Literal { value, .. } | Part::Single { value, .. } | Part::AnsiC { value, .. } => value.clone(),
            Part::Double { parts, .. } | Part::Locale { parts, .. } => dequote(parts),
            other => other.text().to_string(),
        })
        .collect()
}

/// Parts that add structure beyond one literal, as unbash stores them.
pub(crate) fn structured(parts: Vec<Part>) -> Option<Vec<Part>> {
    let plain = parts.is_empty() || (parts.len() == 1 && matches!(parts[0], Part::Literal { .. }));
    (!plain).then_some(parts)
}

/// `decodeAnsiCQuoted`: the value of `$'...'` from `start` (past the quote), its end, and whether it closed.
pub(crate) fn decode_ansi_c(src: &str, start: usize, limit: usize) -> (String, usize, bool) {
    let b = src.as_bytes();
    let mut pos = start;
    let mut value = String::new();
    while pos < limit && b[pos] != b'\'' {
        if b[pos] != b'\\' || pos + 1 >= limit {
            let run = pos;
            while pos < limit && b[pos] != b'\'' && !(b[pos] == b'\\' && pos + 1 < limit) {
                pos += 1;
            }
            value.push_str(&src[run..pos]);
            continue;
        }
        let esc_start = pos;
        pos += 1;
        let c = src[pos..].chars().next().unwrap_or('\\');
        pos += c.len_utf8();
        match c {
            'a' => value.push('\x07'),
            'b' => value.push('\x08'),
            'e' | 'E' => value.push('\x1b'),
            'f' => value.push('\x0c'),
            'n' => value.push('\n'),
            'r' => value.push('\r'),
            't' => value.push('\t'),
            'v' => value.push('\x0b'),
            '\\' | '\'' | '"' | '?' => value.push(c),
            '\n' => {}
            'c' => {
                let code = if pos < limit { b[pos] } else { b'\'' };
                if code == b'\'' {
                    value.push_str(&src[esc_start..pos]);
                } else {
                    pos += 1;
                    value.push(char::from(if code == b'?' { 127 } else { code & 31 }));
                }
            }
            'x' | 'u' | 'U' => {
                let max = if c == 'x' { 2 } else if c == 'u' { 4 } else { 8 };
                let digits = pos;
                while pos < limit && pos - digits < max && b[pos].is_ascii_hexdigit() {
                    pos += 1;
                }
                if pos == digits {
                    value.push('\\');
                    value.push(c);
                } else {
                    let n = u32::from_str_radix(&src[digits..pos], 16).unwrap_or(0);
                    match char::from_u32(n) {
                        Some(ch) => value.push(ch),
                        None => value.push_str(&src[esc_start..pos]),
                    }
                }
            }
            '0'..='7' => {
                while pos < limit && pos - esc_start - 1 < 3 && (b'0'..=b'7').contains(&b[pos]) {
                    pos += 1;
                }
                let n = u32::from_str_radix(&src[esc_start + 1..pos], 8).unwrap_or(0) & 0xff;
                value.push(char::from_u32(n).unwrap_or('?'));
            }
            other => {
                value.push('\\');
                value.push(other);
            }
        }
    }
    let closed = pos < limit;
    (value, if closed { pos + 1 } else { pos }, closed)
}

/// One scanned word: its parts and the flags the tokenizer classifies it by.
pub struct Scan {
    pub parts: Vec<Part>,
    /// The processed text unbash keeps for a redirect target (`_wordText`).
    pub text: String,
    pub raw: bool,
    pub quoted: bool,
    pub has_expansions: bool,
    pub keyword_eligible: bool,
}

pub(crate) struct Dollar {
    pub text: String,
    pub raw: bool,
    pub has_expansion: bool,
    pub part: Option<Part>,
}

pub struct Scanner<'a> {
    pub src: &'a str,
    pub b: &'a [u8],
    pub end: usize,
    pub pos: usize,
    pub errors: usize,
    pub depth: usize,
    pub unbalanced: bool,
}

impl<'a> Scanner<'a> {
    pub fn new(src: &'a str, start: usize, end: usize, depth: usize) -> Self {
        Scanner { src, b: src.as_bytes(), end, pos: start, errors: 0, depth, unbalanced: false }
    }

    pub(crate) fn at(&self, p: usize) -> u8 {
        if p < self.end {
            self.b[p]
        } else {
            0
        }
    }

    pub(crate) fn char_len(&self, p: usize) -> usize {
        self.src[p..].chars().next().map_or(1, char::len_utf8)
    }

    pub(crate) fn nested(&self, start: usize, end: usize) -> Option<Rc<Script>> {
        nested_script(self.src, start, end, self.depth + 1)
    }

}

pub(crate) struct Dq {
    pub text: String,
    pub parts: Option<Vec<Part>>,
    pub has_expansions: bool,
    pub end: usize,
}
