//! The grammar of a shell command as `unbash` builds it (`parser.js`): lists,
//! pipelines, `&&`/`||`, compound commands, redirects, heredocs. The tree keeps
//! only what the rm guard walks; a syntax error is a flag, as the guard refuses
//! whatever does not parse.

use crate::shell_lexer::{Part, Scanner, Word};
use crate::shell_tokens::{command_start, list_terminator, Ctx, Lexer, Tk, Token};
use std::collections::HashMap;

#[derive(Debug, Clone)]
pub struct Redirect {
    pub target: Option<Word>,
    /// A heredoc's body, else the processed target text.
    pub content: Option<String>,
    pub operator: &'static str,
    /// The number written before the operator, and whether a `{name}` was instead.
    pub fd: Option<u64>,
    pub named: bool,
    /// A heredoc whose delimiter has quotes: its body is plain text.
    pub quoted: bool,
    /// The expansions in the body of an unquoted heredoc, which bash runs.
    pub body: Vec<Part>,
    pub(crate) heredoc: Option<usize>,
}

impl Redirect {
    pub(crate) fn new(operator: &'static str) -> Self {
        Redirect { target: None, content: None, operator, fd: None, named: false, quoted: false, body: Vec::new(), heredoc: None }
    }
}

/// The body of a heredoc as written, and the expansions in it when its delimiter has no quotes.
pub(crate) type HeredocBody = (String, Vec<Part>);

#[derive(Debug, Clone)]
pub struct Command {
    pub pos: usize,
    pub end: usize,
    pub name: Option<Word>,
    /// The value of each assignment before the name; none for an array.
    pub prefix: Vec<Option<Word>>,
    pub suffix: Vec<Word>,
    pub redirects: Vec<Redirect>,
    /// The index of each `a[...]=` assignment before the name, which bash expands too.
    pub indexes: Vec<Word>,
    /// The elements of each `x=(...)` assignment before the name, expanded when it is assigned.
    pub arrays: Vec<Word>,
}

#[derive(Debug, Clone)]
pub enum Node {
    Statement { command: Box<Node>, redirects: Vec<Redirect> },
    Command(Command),
    Pipeline(Vec<Node>),
    AndOr { commands: Vec<Node>, and_only: bool },
    List(Vec<Node>),
    Subshell(Box<Node>),
    Brace(Box<Node>),
    If { clause: Box<Node>, then: Box<Node>, otherwise: Option<Box<Node>> },
    While { clause: Box<Node>, body: Box<Node> },
    For { wordlist: Vec<Word>, body: Box<Node> },
    Case { word: Word, patterns: Vec<Word>, items: Vec<Node> },
    /// A function or a coproc, with the redirects its body runs under.
    Body { body: Box<Node>, redirects: Vec<Redirect> },
    /// `[[ ... ]]` and `(( ... ))`: the words bash expands in them (the body of
    /// `(( ))` as one `$(( ))` word), the words of `[[ ]]` it evaluates as
    /// arithmetic (`-eq` and the like, `-v`), then their text.
    Opaque { pos: usize, end: usize, words: Vec<Word>, evaluated: Vec<Word> },
}

#[derive(Debug, Clone, Default)]
pub struct Script {
    pub commands: Vec<Node>,
    pub errors: bool,
}


pub(crate) struct Parser<'a> {
    pub lx: Lexer<'a>,
    pub errors: bool,
    pub pending_redirects: Vec<Redirect>,
    /// Compound commands open in this region (`syntaxDepth`).
    pub syntax: usize,
    /// The words of the `[[ ]]` being read.
    pub test_words: Vec<Word>,
    /// Its words bash evaluates as arithmetic.
    pub test_evaluated: Vec<Word>,
}

/// Parses `[start, end)` of `src`: positions in the tree index `src` itself.
pub fn parse_region(src: &str, start: usize, end: usize, depth: usize) -> Script {
    let mut sc = Scanner::new(src, start, end, depth);
    if start == 0 && src.starts_with("#!") {
        sc.pos = src.find('\n').map_or(end, |n| n + 1);
    }
    let lx = Lexer { sc, pending: Vec::new(), bodies: HashMap::new(), next_heredoc: 0, peeked: None, current: Tk::Eof };
    let mut p = Parser { lx, errors: false, pending_redirects: Vec::new(), syntax: 0, test_words: Vec::new(), test_evaluated: Vec::new() };
    let mut commands = p.list();
    let t = p.lx.peek(Ctx::CommandStart).kind;
    if t != Tk::Eof {
        p.errors = true;
    }
    let bodies = std::mem::take(&mut p.lx.bodies);
    for c in commands.iter_mut() {
        fill_heredocs(c, &bodies);
    }
    Script { commands, errors: p.errors || p.lx.sc.errors > 0 }
}

pub fn parse(src: &str) -> Script {
    crate::shell_lexer::budgeted(src, || parse_region(src, 0, src.len(), 0))
}

pub(crate) fn fill_redirects(rs: &mut [Redirect], bodies: &HashMap<usize, HeredocBody>) {
    for r in rs {
        if let Some((text, expansions)) = r.heredoc.and_then(|id| bodies.get(&id)) {
            r.content = Some(text.clone());
            r.body = expansions.clone();
        }
    }
}

pub(crate) fn fill_heredocs(n: &mut Node, bodies: &HashMap<usize, HeredocBody>) {
    match n {
        Node::Statement { command, redirects } | Node::Body { body: command, redirects } => {
            fill_redirects(redirects, bodies);
            fill_heredocs(command, bodies);
        }
        Node::Command(c) => fill_redirects(&mut c.redirects, bodies),
        Node::Pipeline(v) | Node::List(v) | Node::AndOr { commands: v, .. } | Node::Case { items: v, .. } => v.iter_mut().for_each(|c| fill_heredocs(c, bodies)),
        Node::Subshell(b) | Node::Brace(b) | Node::For { body: b, .. } => fill_heredocs(b, bodies),
        Node::If { clause, then, otherwise } => {
            fill_heredocs(clause, bodies);
            fill_heredocs(then, bodies);
            if let Some(o) = otherwise {
                fill_heredocs(o, bodies);
            }
        }
        Node::While { clause, body } => {
            fill_heredocs(clause, bodies);
            fill_heredocs(body, bodies);
        }
        Node::Opaque { .. } => {}
    }
}

impl<'a> Parser<'a> {
    pub(crate) fn peek(&mut self, ctx: Ctx) -> Tk {
        self.lx.peek(ctx).kind
    }

    pub(crate) fn accept(&mut self, kind: Tk, ctx: Ctx) -> bool {
        if self.peek(ctx) == kind {
            self.lx.next(ctx);
            true
        } else {
            false
        }
    }

    pub(crate) fn expect(&mut self, kind: Tk, ctx: Ctx) -> Option<usize> {
        if self.peek(ctx) == kind {
            Some(self.lx.next(ctx).end)
        } else {
            self.errors = true;
            None
        }
    }

    pub(crate) fn skip_newlines(&mut self, ctx: Ctx) {
        while self.peek(ctx) == Tk::Newline {
            self.lx.next(ctx);
        }
    }

    pub(crate) fn skip_semi(&mut self) {
        self.accept(Tk::Semi, Ctx::Normal);
    }

    pub(crate) fn statement(&mut self, node: Node) -> Node {
        let redirects = std::mem::take(&mut self.pending_redirects);
        Node::Statement { command: Box::new(node), redirects }
    }

    pub(crate) fn list(&mut self) -> Vec<Node> {
        let mut out = Vec::new();
        self.skip_newlines(Ctx::CommandStart);
        let t = self.peek(Ctx::CommandStart);
        if list_terminator(t) || !command_start(t) {
            return out;
        }
        if let Some(n) = self.and_or() {
            out.push(self.statement(n));
        }
        loop {
            let t = self.lx.peek_follow().kind;
            if !matches!(t, Tk::Semi | Tk::Newline | Tk::Amp) {
                break;
            }
            self.lx.next(Ctx::Normal);
            self.skip_newlines(Ctx::CommandStart);
            let t = self.peek(Ctx::CommandStart);
            if list_terminator(t) || !command_start(t) {
                break;
            }
            if let Some(n) = self.and_or() {
                out.push(self.statement(n));
            }
        }
        out
    }

    pub(crate) fn and_or(&mut self) -> Option<Node> {
        let first = self.pipeline()?;
        let mut t = self.peek(Ctx::Normal);
        if t != Tk::And && t != Tk::Or {
            return Some(first);
        }
        let first = if self.pending_redirects.is_empty() { first } else { self.statement(first) };
        let mut commands = vec![first];
        let mut and_only = true;
        while t == Tk::And || t == Tk::Or {
            and_only &= t == Tk::And;
            self.lx.next(Ctx::Normal);
            self.skip_newlines(Ctx::CommandStart);
            match self.pipeline() {
                Some(n) => commands.push(n),
                None => {
                    self.errors = true;
                    break;
                }
            }
            t = self.peek(Ctx::Normal);
        }
        Some(Node::AndOr { commands, and_only })
    }

    pub(crate) fn wrap_compound(&mut self, n: Node) -> Node {
        if self.pending_redirects.is_empty() {
            n
        } else {
            self.statement(n)
        }
    }

    pub(crate) fn pipeline(&mut self) -> Option<Node> {
        let mut prefixed = false;
        let first = self.lx.peek(Ctx::CommandStart).clone();
        if first.kind == Tk::Word && first.keyword && first.value == "time" {
            prefixed = true;
            self.lx.next(Ctx::CommandStart);
            let flag = self.lx.peek(Ctx::CommandStart);
            if flag.kind == Tk::Word && flag.keyword && flag.value == "-p" {
                self.lx.next(Ctx::CommandStart);
            }
        }
        if self.peek(Ctx::CommandStart) == Tk::Bang {
            self.lx.next(Ctx::CommandStart);
            prefixed = true;
            if self.peek(Ctx::CommandStart) == Tk::Bang {
                self.errors = true;
                while self.peek(Ctx::CommandStart) == Tk::Bang {
                    self.lx.next(Ctx::CommandStart);
                }
            }
        }
        let Some(head) = self.command() else {
            return prefixed.then(|| Node::Pipeline(Vec::new()));
        };
        let mut commands = vec![head];
        let mut first_redirects = std::mem::take(&mut self.pending_redirects);
        while self.peek(Ctx::Normal) == Tk::Pipe {
            if commands.len() == 1 && !first_redirects.is_empty() {
                let head = commands.pop().unwrap();
                commands.push(Node::Statement { command: Box::new(head), redirects: std::mem::take(&mut first_redirects) });
            }
            self.lx.next(Ctx::Normal);
            self.skip_newlines(Ctx::CommandStart);
            match self.command() {
                Some(c) => {
                    let c = self.wrap_compound(c);
                    commands.push(c);
                }
                None => {
                    self.errors = true;
                    break;
                }
            }
        }
        if commands.len() == 1 && !prefixed {
            self.pending_redirects = first_redirects;
            return commands.pop();
        }
        if !first_redirects.is_empty() {
            let head = commands.remove(0);
            commands.insert(0, Node::Statement { command: Box::new(head), redirects: first_redirects });
        }
        Some(Node::Pipeline(commands))
    }

    /// Every recursion of the grammar passes here: past the levels the stack holds, the parse stops.
    pub(crate) fn command(&mut self) -> Option<Node> {
        let open = crate::shell_lexer::open_level();
        let node = if open { self.command_at() } else { None };
        crate::shell_lexer::close_level();
        node
    }

    fn command_at(&mut self) -> Option<Node> {
        match self.peek(Ctx::CommandStart) {
            Tk::LParen => {
                self.lx.next(Ctx::CommandStart);
                Some(self.subshell_body())
            }
            Tk::LBrace => Some(self.brace_group().0),
            Tk::If => Some(self.if_clause()),
            Tk::For | Tk::Select => Some(self.for_clause()),
            Tk::While | Tk::Until => Some(self.while_clause()),
            Tk::Case => Some(self.case_clause()),
            Tk::Function => Some(self.function_def()),
            Tk::DblLBracket => Some(self.test_command()),
            Tk::ArithCmd => {
                let t = self.lx.next(Ctx::CommandStart);
                let word = self.arith_word(t.pos + 2, crate::shell_word::arith_body_end(self.lx.sc.src, t.pos + 2, t.end));
                self.trailing_redirects();
                Some(Node::Opaque { pos: t.pos, end: t.end, words: vec![word], evaluated: Vec::new() })
            }
            Tk::Coproc => Some(self.coproc()),
            Tk::Word | Tk::Assignment | Tk::Redirect => Some(self.simple_or_function()),
            _ => None,
        }
    }

    /// An arithmetic body outside a word (`(( ))`, `for (( ))`) as the word `$(( ))` it reads like.
    pub(crate) fn arith_word(&mut self, start: usize, end: usize) -> Word {
        let end = end.max(start);
        let text = self.lx.sc.src[start..end].to_string();
        let parts = self.lx.sc.arith_parts(start, end);
        Word { value: text.clone(), parts: Some(vec![Part::Arith { text: text.clone(), parts }]), text }
    }

    pub(crate) fn trailing_redirects(&mut self) {
        let mut out = Vec::new();
        while self.lx.peek_follow().kind == Tk::Redirect {
            if let Some(r) = self.lx.next(Ctx::Normal).redirect {
                if r.target.is_none() {
                    self.errors = true;
                }
                out.push(r);
            }
        }
        self.pending_redirects = out;
    }

    pub(crate) fn simple_or_function(&mut self) -> Node {
        let mut prefix = Vec::new();
        let mut indexes = Vec::new();
        let mut arrays = Vec::new();
        let mut redirects = Vec::new();
        let pos = self.lx.peek(Ctx::CommandStart).pos;
        let mut last = pos;
        let mut ctx = Ctx::CommandStart;
        loop {
            match self.peek(ctx) {
                Tk::Assignment => {
                    let t = self.lx.next(ctx);
                    last = t.end;
                    let src = self.lx.sc.src;
                    if let Some(w) = self.assignment_index(t.pos, t.eq) {
                        indexes.push(w);
                    }
                    // `parseAssignment`: a value from `(` to a closing `)` is an array.
                    if src.as_bytes().get(t.eq) == Some(&b'(') && t.end > t.eq + 1 && src.as_bytes()[t.end - 1] == b')' {
                        arrays.extend(self.array_elements(t.eq + 1, t.end - 1));
                    }
                    prefix.push(if src.as_bytes().get(t.eq) == Some(&b'(') && t.eq < t.end {
                        None
                    } else {
                        let mut sc = Scanner::new(src, t.eq, t.end, self.lx.sc.depth);
                        let scan = sc.scan_word(false);
                        Some(sc.word_from_scan(t.eq, scan))
                    });
                }
                Tk::Redirect => {
                    let t = self.lx.next(ctx);
                    last = t.end;
                    self.push_redirect(&mut redirects, t);
                }
                _ => break,
            }
            ctx = Ctx::CommandPrefix;
        }
        if self.peek(Ctx::Normal) != Tk::Word {
            return Node::Command(Command { pos, end: last, name: None, prefix, suffix: Vec::new(), redirects, indexes, arrays });
        }
        let name_tok = self.lx.next(Ctx::Normal);
        last = name_tok.end;
        let name = name_tok.word;
        if self.peek(Ctx::Normal) == Tk::LParen {
            self.lx.next(Ctx::Normal);
            if self.peek(Ctx::Normal) == Tk::RParen {
                self.lx.next(Ctx::Normal);
                self.skip_newlines(Ctx::CommandStart);
                let body = self.command_as_body();
                return self.function(body);
            }
        }
        let mut suffix = Vec::new();
        loop {
            match self.peek(Ctx::Normal) {
                Tk::Word | Tk::Assignment => {
                    let t = self.lx.next(Ctx::Normal);
                    last = t.end;
                    if let Some(w) = t.word {
                        suffix.push(w);
                    }
                }
                Tk::Redirect => {
                    let t = self.lx.next(Ctx::Normal);
                    last = t.end;
                    self.push_redirect(&mut redirects, t);
                }
                _ => break,
            }
        }
        Node::Command(Command { pos, end: last, name, prefix, suffix, redirects, indexes, arrays })
    }

    /// `parseArrayElements`: the words of an array's body, newlines and comments skipped.
    fn array_elements(&mut self, start: usize, end: usize) -> Vec<Word> {
        let sc = Scanner::new(self.lx.sc.src, start, end, self.lx.sc.depth);
        let mut lx = Lexer { sc, pending: Vec::new(), bodies: HashMap::new(), next_heredoc: 0, peeked: None, current: Tk::Eof };
        let mut out = Vec::new();
        loop {
            match lx.peek(Ctx::Normal).kind {
                Tk::Eof => break,
                Tk::Newline => {
                    lx.next(Ctx::Normal);
                }
                _ => {
                    let t = lx.next(Ctx::Normal);
                    if matches!(t.kind, Tk::Word | Tk::Assignment) {
                        out.extend(t.word);
                    }
                }
            }
        }
        out
    }

    /// The index of `a[...]=` or `a[...]+=` from the assignment at `pos` whose value starts at `eq`.
    fn assignment_index(&mut self, pos: usize, eq: usize) -> Option<Word> {
        let b = self.lx.sc.b;
        let mut close = eq.checked_sub(2)?;
        if b.get(close) == Some(&b'+') {
            close = close.checked_sub(1)?;
        }
        if b.get(close) != Some(&b']') {
            return None;
        }
        let open = pos + b[pos..close].iter().position(|&c| c == b'[')?;
        Some(self.lx.sc.sub_field_word(open + 1, close))
    }

    pub(crate) fn push_redirect(&mut self, out: &mut Vec<Redirect>, t: Token) {
        if let Some(r) = t.redirect {
            if r.target.is_none() {
                self.errors = true;
            }
            out.push(r);
        }
    }
}


/// Every script nested in these parts: `$(...)`, backticks, `<(...)` (`nestedScripts`).
pub fn nested_scripts<'s>(parts: &'s [Part], found: &mut Vec<&'s Script>) {
    for part in parts {
        match part {
            Part::Command { script, .. } | Part::Process { script, .. } => {
                if let Some(s) = script {
                    found.push(s);
                }
            }
            Part::Double { parts, .. } | Part::Locale { parts, .. } | Part::Brace { parts, .. } | Part::ExtGlob { parts, .. } => nested_scripts(parts, found),
            Part::Param(p) => {
                for w in p.operand.iter().chain(&p.inner) {
                    if let Some(o) = &w.parts {
                        nested_scripts(o, found);
                    }
                }
            }
            Part::Arith { parts, .. } => nested_scripts(parts, found),
            _ => {}
        }
    }
}
