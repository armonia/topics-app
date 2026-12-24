//! The tokens of a shell command as `unbash`'s lexer cuts them: operators,
//! reserved words (only where a command starts), assignments, redirects with
//! their targets, and heredocs, whose bodies are read at the next newline.

use crate::shell_lexer::{is_meta, Scanner, Word};
use crate::shell_parser::{HeredocBody, Redirect};
use std::collections::HashMap;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Tk {
    Eof,
    Newline,
    Semi,
    DoubleSemi,
    SemiAmp,
    DoubleSemiAmp,
    Pipe,
    And,
    Or,
    Amp,
    LParen,
    RParen,
    Word,
    Assignment,
    Redirect,
    If,
    Then,
    Else,
    Elif,
    Fi,
    Do,
    Done,
    For,
    While,
    Until,
    In,
    Case,
    Esac,
    Function,
    Select,
    Coproc,
    Bang,
    LBrace,
    RBrace,
    DblLBracket,
    DblRBracket,
    ArithCmd,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Ctx {
    Normal,
    CommandStart,
    TestMode,
    CommandPrefix,
}

#[derive(Clone)]
pub(crate) struct Token {
    pub kind: Tk,
    pub pos: usize,
    pub end: usize,
    pub keyword: bool,
    /// The processed value, for the positional keywords (`time`, `-p`, test operators).
    pub value: String,
    pub word: Option<Word>,
    pub redirect: Option<Redirect>,
    /// Where the value of an assignment starts.
    pub eq: usize,
}

impl Token {
    pub(crate) fn new(kind: Tk, pos: usize, end: usize) -> Self {
        Token { kind, pos, end, keyword: false, value: String::new(), word: None, redirect: None, eq: 0 }
    }
}

pub(crate) fn reserved(w: &str) -> Option<Tk> {
    Some(match w {
        "if" => Tk::If,
        "then" => Tk::Then,
        "else" => Tk::Else,
        "elif" => Tk::Elif,
        "fi" => Tk::Fi,
        "do" => Tk::Do,
        "done" => Tk::Done,
        "for" => Tk::For,
        "while" => Tk::While,
        "until" => Tk::Until,
        "in" => Tk::In,
        "case" => Tk::Case,
        "esac" => Tk::Esac,
        "function" => Tk::Function,
        "select" => Tk::Select,
        "coproc" => Tk::Coproc,
        "!" => Tk::Bang,
        "{" => Tk::LBrace,
        "}" => Tk::RBrace,
        _ => return None,
    })
}

pub(crate) fn list_terminator(t: Tk) -> bool {
    matches!(t, Tk::Eof | Tk::RParen | Tk::RBrace | Tk::Then | Tk::Else | Tk::Elif | Tk::Fi | Tk::Do | Tk::Done | Tk::Esac | Tk::DoubleSemi | Tk::SemiAmp | Tk::DoubleSemiAmp)
}

pub(crate) fn command_start(t: Tk) -> bool {
    matches!(t, Tk::Word | Tk::Assignment | Tk::Bang | Tk::LParen | Tk::LBrace | Tk::DblLBracket | Tk::If | Tk::For | Tk::While | Tk::Until | Tk::Case | Tk::Function | Tk::Select | Tk::ArithCmd | Tk::Coproc | Tk::Redirect)
}

pub(crate) fn compound_closer(t: Tk) -> bool {
    matches!(t, Tk::RParen | Tk::RBrace | Tk::DblRBracket | Tk::Fi | Tk::Done | Tk::Esac | Tk::ArithCmd)
}

/// `NAME=`, `NAME+=`, `NAME[...]=` written plainly: where the value starts.
pub(crate) fn assignment_eq(text: &str) -> Option<usize> {
    let b = text.as_bytes();
    if !b.first().is_some_and(|c| c.is_ascii_alphabetic() || *c == b'_') {
        return None;
    }
    let mut i = 1;
    while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
        i += 1;
    }
    if i < b.len() && b[i] == b'[' {
        let close = text[i..].find(']')? + i;
        i = close + 1;
    }
    if i < b.len() && b[i] == b'+' {
        i += 1;
    }
    (i < b.len() && b[i] == b'=').then_some(i + 1)
}

pub(crate) struct Lexer<'a> {
    pub sc: Scanner<'a>,
    /// Heredocs waiting for the next newline: id, delimiter, strip tabs, quoted delimiter.
    pub pending: Vec<(usize, String, bool, bool)>,
    pub bodies: HashMap<usize, HeredocBody>,
    pub next_heredoc: usize,
    pub peeked: Option<Token>,
    pub current: Tk,
}

impl<'a> Lexer<'a> {
    pub(crate) fn peek(&mut self, ctx: Ctx) -> &Token {
        if self.peeked.is_none() {
            let t = self.read(ctx);
            self.peeked = Some(t);
        }
        self.peeked.as_ref().unwrap()
    }

    pub(crate) fn peek_follow(&mut self) -> &Token {
        let ctx = if compound_closer(self.current) { Ctx::CommandStart } else { Ctx::Normal };
        self.peek(ctx)
    }

    pub(crate) fn next(&mut self, ctx: Ctx) -> Token {
        let t = match self.peeked.take() {
            Some(t) => t,
            None => self.read(ctx),
        };
        self.current = t.kind;
        t
    }

    pub(crate) fn consume_heredocs(&mut self) {
        for (id, delim, strip, quoted) in std::mem::take(&mut self.pending) {
            let start = self.sc.pos;
            let end = self.sc.skip_heredoc_body(&delim, strip, false, false);
            let expansions = if quoted { Vec::new() } else { self.sc.heredoc_expansions(start, end) };
            self.bodies.insert(id, (self.sc.src[start..end].to_string(), expansions));
        }
    }

    pub(crate) fn read(&mut self, ctx: Ctx) -> Token {
        // A parse given up reads nothing more, at every level.
        if crate::shell_lexer::exceeded() {
            self.sc.pos = self.sc.end;
            return Token::new(Tk::Eof, self.sc.end, self.sc.end);
        }
        let sc = &mut self.sc;
        loop {
            while sc.pos < sc.end {
                let c = sc.b[sc.pos];
                if c == b' ' || c == b'\t' || (c == b'\n' && ctx == Ctx::TestMode) {
                    sc.pos += 1;
                } else if c == b'\\' && sc.pos + 1 < sc.end && sc.b[sc.pos + 1] == b'\n' {
                    sc.pos += 2;
                } else {
                    break;
                }
            }
            if sc.pos < sc.end && sc.b[sc.pos] == b'#' {
                while sc.pos < sc.end && sc.b[sc.pos] != b'\n' {
                    sc.pos += 1;
                }
                continue;
            }
            break;
        }
        let start = self.sc.pos;
        if start >= self.sc.end {
            self.consume_heredocs();
            return Token::new(Tk::Eof, start, start);
        }
        let ch = self.sc.b[start];
        if ch == b'\n' {
            self.sc.pos += 1;
            self.consume_heredocs();
            return Token::new(Tk::Newline, start, start + 1);
        }
        if ctx == Ctx::TestMode && matches!(ch, b'<' | b'>') && self.sc.b.get(start + 1) != Some(&b'(') {
            self.sc.pos += 1;
            let mut t = Token::new(Tk::Word, start, start + 1);
            t.keyword = true;
            t.value = (ch as char).to_string();
            t.word = Some(Word { text: t.value.clone(), value: t.value.clone(), parts: None });
            return t;
        }
        if is_meta(ch) {
            if let Some(t) = self.operator(ch, ctx, start) {
                return t;
            }
        }
        self.word(ctx, start)
    }

    pub(crate) fn operator(&mut self, ch: u8, ctx: Ctx, start: usize) -> Option<Token> {
        let next = self.sc.b.get(start + 1).copied().filter(|_| start + 1 < self.sc.end).unwrap_or(0);
        let third = self.sc.b.get(start + 2).copied().filter(|_| start + 2 < self.sc.end).unwrap_or(0);
        let (kind, len) = match ch {
            b';' if next == b';' && third == b'&' => (Tk::DoubleSemiAmp, 3),
            b';' if next == b';' => (Tk::DoubleSemi, 2),
            b';' if next == b'&' => (Tk::SemiAmp, 2),
            b';' => (Tk::Semi, 1),
            b'|' if next == b'|' => (Tk::Or, 2),
            b'|' if next == b'&' => (Tk::Pipe, 2),
            b'|' => (Tk::Pipe, 1),
            b'&' if next == b'&' => (Tk::And, 2),
            b'&' if next == b'>' => {
                self.sc.pos = start + 2;
                let op = if self.sc.b.get(self.sc.pos) == Some(&b'>') && self.sc.pos < self.sc.end {
                    self.sc.pos += 1;
                    "&>>"
                } else {
                    "&>"
                };
                return Some(self.redirect_target(op, start));
            }
            b'&' => (Tk::Amp, 1),
            b'(' if ctx == Ctx::CommandStart && next == b'(' => {
                let errs = self.sc.errors;
                self.sc.pos = start;
                if self.sc.scan_arith() {
                    return Some(Token::new(Tk::ArithCmd, start, self.sc.pos));
                }
                self.sc.errors = errs;
                (Tk::LParen, 1)
            }
            b'(' => (Tk::LParen, 1),
            b')' => (Tk::RParen, 1),
            b'<' | b'>' => return Some(self.redirection(start)),
            _ => return None,
        };
        self.sc.pos = start + len;
        Some(Token::new(kind, start, start + len))
    }

    /// `readRedirection`: the operator at `pos`, its target and content; a `<(...)` is a word.
    pub(crate) fn redirection(&mut self, start: usize) -> Token {
        let at = self.sc.pos;
        let b = |p: usize, sc: &Scanner| if p < sc.end { sc.b[p] } else { 0 };
        let ch = b(at, &self.sc);
        let next = b(at + 1, &self.sc);
        if next == b'(' {
            let part = self.sc.process_word();
            let text = self.sc.src[at..self.sc.pos].to_string();
            let mut t = Token::new(Tk::Word, start, self.sc.pos);
            t.word = Some(Word { value: text.clone(), text, parts: Some(vec![part]) });
            return t;
        }
        let op = if ch == b'<' {
            if next == b'<' {
                if b(at + 2, &self.sc) == b'<' {
                    self.sc.pos = at + 3;
                    return self.redirect_target("<<<", start);
                }
                let strip = b(at + 2, &self.sc) == b'-';
                self.sc.pos = at + if strip { 3 } else { 2 };
                return self.heredoc(start, strip);
            }
            match next {
                b'>' => "<>",
                b'&' => "<&",
                _ => "<",
            }
        } else {
            match next {
                b'>' => ">>",
                b'&' => ">&",
                b'|' => ">|",
                _ => ">",
            }
        };
        self.sc.pos = at + op.len();
        self.redirect_target(op, start)
    }

    pub(crate) fn heredoc(&mut self, start: usize, strip: bool) -> Token {
        self.sc.skip_spaces();
        let target = self.sc.pos;
        let (delim, quoted) = if self.sc.pos >= self.sc.end || self.sc.b[self.sc.pos] != b'#' { self.sc.heredoc_delimiter() } else { (String::new(), false) };
        let mut t = Token::new(Tk::Redirect, start, self.sc.pos);
        let mut r = Redirect::new(if strip { "<<-" } else { "<<" });
        r.quoted = quoted;
        if self.sc.pos > target {
            let id = self.next_heredoc;
            self.next_heredoc += 1;
            self.pending.push((id, delim.clone(), strip, quoted));
            r.heredoc = Some(id);
            r.content = Some(delim.clone());
            r.target = Some(Word { text: self.sc.src[target..self.sc.pos].to_string(), value: delim, parts: None });
        }
        t.redirect = Some(r);
        t
    }

    pub(crate) fn redirect_target(&mut self, op: &'static str, start: usize) -> Token {
        self.sc.skip_spaces();
        let target = self.sc.pos;
        let mut r = Redirect::new(op);
        let nc = if self.sc.pos < self.sc.end { self.sc.b[self.sc.pos] } else { 0 };
        let plain = !matches!(op, "<<<" | "&>" | "&>>");
        if plain && matches!(nc, b'<' | b'>') && self.sc.pos + 1 < self.sc.end && self.sc.b[self.sc.pos + 1] == b'(' {
            let part = self.sc.process_word();
            let text = self.sc.src[target..self.sc.pos].to_string();
            r.content = Some(text.clone());
            r.target = Some(Word { value: text.clone(), text, parts: Some(vec![part]) });
        } else if self.sc.pos < self.sc.end && nc != b'\n' && nc != b'#' {
            let scan = self.sc.scan_word(false);
            if self.sc.pos > target && (!scan.text.is_empty() || scan.quoted) {
                r.content = Some(scan.text.clone());
                r.target = Some(self.sc.word_from_scan(target, scan));
            }
        }
        let mut t = Token::new(Tk::Redirect, start, self.sc.pos);
        t.redirect = Some(r);
        t
    }

    pub(crate) fn word(&mut self, ctx: Ctx, start: usize) -> Token {
        let scan = self.sc.scan_word(false);
        let end = self.sc.pos;
        let raw_text = &self.sc.src[start..end];
        let next = if end < self.sc.end { self.sc.b[end] } else { 0 };
        let value: Option<String> = if scan.raw {
            Some(raw_text.to_string())
        } else if !scan.has_expansions && ((!scan.quoted && end - start <= 16) || matches!(next, b'<' | b'>')) {
            Some(scan.text.clone())
        } else {
            None
        };
        let (raw, has_exp, kw) = (scan.raw, scan.has_expansions, scan.keyword_eligible);
        let word = self.sc.word_from_scan(start, scan);
        if ctx == Ctx::CommandStart && kw {
            if let Some(v) = value.as_deref().filter(|v| !v.is_empty()) {
                if let Some(k) = reserved(v) {
                    return Token::new(k, start, end);
                }
                if v == "[[" {
                    return Token::new(Tk::DblLBracket, start, end);
                }
            }
        }
        if matches!(ctx, Ctx::CommandStart | Ctx::CommandPrefix) {
            if let Some(eq) = assignment_eq(raw_text).filter(|_| !raw_text[..raw_text.find('=').unwrap_or(0)].contains(['\'', '"', '\\', '$', '`'])) {
                let mut t = Token::new(Tk::Assignment, start, end);
                t.eq = start + eq;
                t.word = Some(word);
                return t;
            }
        }
        if matches!(ctx, Ctx::CommandStart | Ctx::TestMode) && kw && value.as_deref() == Some("]]") {
            return Token::new(Tk::DblRBracket, start, end);
        }
        if !has_exp && matches!(next, b'<' | b'>') {
            let v = if raw { Some(raw_text.to_string()) } else { value.clone() };
            if let Some(v) = v.filter(|v| !v.is_empty()) {
                let digits = v.bytes().all(|c| c.is_ascii_digit());
                let var = v.len() > 2 && v.starts_with('{') && v.ends_with('}');
                if digits || var {
                    let mut t = self.redirection(start);
                    if let Some(r) = t.redirect.as_mut() {
                        r.named = var;
                        // A number too long to hold is some descriptor other than 0, 1 or 2.
                        r.fd = digits.then(|| v.parse().unwrap_or(u64::MAX));
                    }
                    return t;
                }
            }
        }
        let mut t = Token::new(Tk::Word, start, end);
        t.keyword = kw;
        t.value = value.unwrap_or_else(|| word.value.clone());
        t.word = Some(word);
        t
    }
}
