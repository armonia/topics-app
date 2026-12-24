//! The nodes of `unbash`, with its laziness: a word is re-read for its parts,
//! and a substitution for its script, only when somebody asks.

use std::cell::{Cell, OnceCell, RefCell};
use std::rc::Rc;

use super::{parser, U};

pub type Src = Rc<[u16]>;
pub type Parts = Option<Rc<Vec<Part>>>;

#[derive(Debug, Clone)]
pub enum Resolver {
    /// `computeWordParts`.
    Word,
    /// `computeEmbeddedWordParts`.
    Embedded,
    /// `heredocDelimiterParts`: a delimiter is quote-removed, never expanded.
    Heredoc(U),
}

#[derive(Debug, Clone)]
enum PartsState {
    Fixed(Parts),
    Lazy { src: Src, resolver: Resolver, depth: u32, cell: OnceCell<Parts> },
}

#[derive(Debug, Clone)]
pub struct Word {
    pub text: U,
    pub pos: usize,
    pub end: usize,
    parts: PartsState,
}

impl Word {
    pub fn fixed(text: U, pos: usize, end: usize, parts: Parts) -> Word {
        Word { text, pos, end, parts: PartsState::Fixed(parts) }
    }

    pub fn lazy(text: U, pos: usize, end: usize, src: Src, resolver: Resolver, depth: u32) -> Word {
        Word { text, pos, end, parts: PartsState::Lazy { src, resolver, depth, cell: OnceCell::new() } }
    }

    pub fn parts(&self) -> Option<&[Part]> {
        match &self.parts {
            PartsState::Fixed(p) => p.as_deref().map(Vec::as_slice),
            PartsState::Lazy { src, resolver, depth, cell } => cell
                .get_or_init(|| parser::resolve_parts(src, resolver, self.pos, self.end, *depth))
                .as_deref()
                .map(Vec::as_slice),
        }
    }

    pub fn value(&self) -> U {
        let Some(parts) = self.parts() else { return unescape_bare(&self.text) };
        let mut out = U::new();
        for p in parts {
            match p {
                Part::Literal { value, .. } | Part::SingleQuoted { value, .. } | Part::AnsiC { value, .. } => out.extend_from_slice(value),
                Part::DoubleQuoted { parts, .. } | Part::Locale { parts, .. } => {
                    for c in parts {
                        match c {
                            Part::Literal { value, .. } => out.extend_from_slice(value),
                            other => out.extend_from_slice(other.text()),
                        }
                    }
                }
                other => out.extend_from_slice(other.text()),
            }
        }
        out
    }
}

/// A backslash keeps the next unit, a backslash-newline disappears.
pub fn unescape_bare(text: &[u16]) -> U {
    let mut out = U::with_capacity(text.len());
    let mut i = 0;
    while let Some(&c) = text.get(i) {
        if c != 92 {
            out.push(c);
            i += 1;
            continue;
        }
        match text.get(i + 1) {
            None => out.push(92),
            Some(&10) => {}
            Some(&n) => out.push(n),
        }
        i += 2;
    }
    out
}

#[derive(Debug, Clone)]
pub enum Part {
    Literal { value: U, text: U },
    SingleQuoted { value: U, text: U },
    AnsiC { value: U, text: U },
    DoubleQuoted { text: U, parts: Vec<Part> },
    Locale { text: U, parts: Vec<Part> },
    Simple { text: U },
    Param(Box<Param>),
    Command(Box<Sub>),
    Arithmetic { text: U, expression: Option<Rc<Arith>> },
    Process(Box<Sub>),
    ExtGlob { text: U, operator: U, pattern: U, parts: Parts },
    Brace { text: U, parts: Parts },
}

impl Part {
    pub fn text(&self) -> &[u16] {
        match self {
            Part::Literal { text, .. }
            | Part::SingleQuoted { text, .. }
            | Part::AnsiC { text, .. }
            | Part::DoubleQuoted { text, .. }
            | Part::Locale { text, .. }
            | Part::Simple { text }
            | Part::Arithmetic { text, .. }
            | Part::ExtGlob { text, .. }
            | Part::Brace { text, .. } => text,
            Part::Param(p) => &p.text,
            Part::Command(s) | Part::Process(s) => &s.text,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct Param {
    pub text: U,
    pub parameter: U,
    pub index: Option<U>,
    pub index_parts: Parts,
    pub indirect: bool,
    pub length: bool,
    pub operator: Option<U>,
    pub operand: Option<Word>,
    /// Offset and length.
    pub slice: Option<(Word, Option<Word>)>,
    /// Pattern and replacement.
    pub replace: Option<(Word, Word)>,
}

/// Where the script of a substitution is read from.
#[derive(Debug, Clone)]
pub enum Region {
    /// A window of the source, at this nesting depth.
    Window { src: Src, start: usize, end: usize, depth: u32 },
    /// Escaped backticks: the rebuilt string, with positions of its own.
    Decoded(U),
    /// Past the nesting budget.
    Unresolved,
}

/// `$(…)`, backticks, `${ …; }`, `<(…)`, `>(…)`.
#[derive(Debug, Clone)]
pub struct Sub {
    pub text: U,
    /// `<` or `>` of a process substitution, 0 otherwise.
    pub operator: u16,
    region: Region,
    script: OnceCell<Option<Rc<Script>>>,
}

impl Sub {
    pub fn new(text: U, operator: u16, region: Region) -> Sub {
        Sub { text, operator, region, script: OnceCell::new() }
    }

    pub fn script(&self) -> Option<&Script> {
        self.script.get_or_init(|| parser::resolve_script(&self.region).map(Rc::new)).as_deref()
    }
}

/// An arithmetic expression, in an arena: `1+1+…` is as deep as it is long.
#[derive(Debug, Clone)]
pub struct Arith {
    pub nodes: Vec<ArithNode>,
    pub root: usize,
}

#[derive(Debug, Clone)]
pub struct ArithNode {
    pub pos: usize,
    pub end: usize,
    pub kind: ArithKind,
}

#[derive(Debug, Clone)]
pub enum ArithKind {
    Binary { operator: &'static str, left: usize, right: usize },
    Unary { operator: &'static str, operand: usize, prefix: bool },
    Ternary { test: usize, consequent: usize, alternate: usize },
    Group { expression: usize },
    Word { value: U, parts: Parts },
    Command { sub: Box<Sub> },
}

/// `[[ … ]]`, in an arena for the same reason.
#[derive(Debug, Clone)]
pub struct Test {
    pub nodes: Vec<TestNode>,
    pub root: usize,
}

#[derive(Debug, Clone)]
pub struct TestNode {
    pub pos: usize,
    pub end: usize,
    pub kind: TestKind,
}

#[derive(Debug, Clone)]
pub enum TestKind {
    Unary { operator: U, operand: Word },
    Binary { operator: U, left: Word, right: Word },
    Logical { and: bool, left: usize, right: usize },
    Not { operand: usize },
    Group { expression: usize },
}

#[derive(Debug, Clone, Default)]
pub struct Assignment {
    pub pos: usize,
    pub end: usize,
    pub text: U,
    pub name: Option<U>,
    pub value: Option<Word>,
    pub append: bool,
    pub index: Option<U>,
    /// The index word, when it holds anything to expand.
    pub index_word: Option<Word>,
    pub array: Option<Vec<Word>>,
}

#[derive(Debug, Clone)]
pub struct Redirect {
    pub pos: usize,
    pub end: usize,
    pub operator: U,
    pub target: Option<Word>,
    pub has_descriptor: bool,
    pub variable_name: Option<U>,
    /// Shared with the lexer, which fills a heredoc body in later.
    pub content: Rc<RefCell<Option<U>>>,
    /// Where a consumed heredoc body lies in `src`; filled with `content`.
    pub body: Rc<Cell<Option<HeredocBody>>>,
    pub(crate) src: Src,
    pub(crate) depth: u32,
}

#[derive(Debug, Clone, Copy)]
pub struct HeredocBody {
    pub from: usize,
    pub to: usize,
    pub quoted: bool,
}

impl Redirect {
    /// `heredocQuoted`: the delimiter was quoted, the body is not expanded.
    pub fn heredoc_quoted(&self) -> bool {
        self.body.get().is_some_and(|b| b.quoted)
    }

    /// The expansions of an unquoted heredoc body (`body.parts` without the literals).
    pub fn body_expansions(&self) -> Vec<Part> {
        match self.body.get() {
            Some(b) if !b.quoted && b.to > b.from => parser::resolve_heredoc(&self.src, b.from, b.to, self.depth),
            _ => Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct Command {
    pub pos: usize,
    pub end: usize,
    pub name: Option<Word>,
    pub prefix: Vec<Assignment>,
    pub suffix: Vec<Word>,
    pub redirects: Vec<Redirect>,
}

#[derive(Debug, Clone)]
pub struct Statement {
    pub pos: usize,
    pub end: usize,
    pub command: Node,
    pub background: bool,
    pub redirects: Vec<Redirect>,
}

#[derive(Debug, Clone, Default)]
pub struct List {
    pub pos: usize,
    pub end: usize,
    pub commands: Vec<Statement>,
}

#[derive(Debug, Clone)]
pub struct Node {
    pub pos: usize,
    pub end: usize,
    pub kind: NodeKind,
}

#[derive(Debug, Clone)]
pub struct CaseItem {
    pub pos: usize,
    pub end: usize,
    pub pattern: Vec<Word>,
    pub body: List,
    pub terminator: Option<&'static str>,
}

/// `(( ; ; ))` header expression: its text and where it starts.
#[derive(Debug, Clone)]
pub struct LazyArith {
    body: U,
    offset: usize,
    src: Src,
    depth: u32,
    cell: OnceCell<Option<Rc<Arith>>>,
}

impl LazyArith {
    pub fn new(body: U, offset: usize, src: Src, depth: u32) -> LazyArith {
        LazyArith { body, offset, src, depth, cell: OnceCell::new() }
    }

    /// The source text of the expression.
    pub fn body(&self) -> &[u16] {
        &self.body
    }

    pub fn get(&self) -> Option<&Arith> {
        self.cell.get_or_init(|| parser::resolve_arithmetic(&self.body, self.offset, &self.src, self.depth).map(Rc::new)).as_deref()
    }
}

#[derive(Debug, Clone)]
pub enum NodeKind {
    Command(Box<Command>),
    Pipeline { commands: Vec<Node>, negated: bool, time: bool },
    /// `and[i]`: the operator after command `i` is `&&`.
    AndOr { commands: Vec<Node>, and: Vec<bool> },
    If { clause: Box<List>, then: Box<List>, other: Option<Box<Node>> },
    For { name: Box<Word>, wordlist: Vec<Word>, body: Box<List> },
    ArithmeticFor { initialize: Option<Box<LazyArith>>, test: Option<Box<LazyArith>>, update: Option<Box<LazyArith>>, body: Box<List> },
    Select { name: Box<Word>, wordlist: Vec<Word>, body: Box<List> },
    While { until: bool, clause: Box<List>, body: Box<List> },
    Function { name: Box<Word>, body: Box<Node>, redirects: Vec<Redirect> },
    Subshell { body: Box<List> },
    BraceGroup { body: Box<List> },
    CompoundList(Box<List>),
    Case { word: Box<Word>, items: Vec<CaseItem> },
    Coproc { name: Option<Box<Word>>, body: Box<Node>, redirects: Vec<Redirect> },
    TestCommand { expression: Box<Test> },
    ArithmeticCommand { expression: Box<LazyArith> },
    Statement(Box<Statement>),
}

#[derive(Debug, Clone)]
pub struct ParseError {
    pub message: String,
    pub pos: usize,
}

#[derive(Debug, Clone)]
pub struct Script {
    pub pos: usize,
    pub end: usize,
    /// The text `pos` and `end` index: the caller's, or a rebuilt one for escaped backticks.
    pub source: Src,
    pub commands: Vec<Statement>,
    pub errors: Vec<ParseError>,
}
