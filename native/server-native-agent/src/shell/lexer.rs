//! Port of `unbash/dist/lexer.js`, function by function.

use std::cell::RefCell;
use std::rc::Rc;

use super::{ansi_c, arith, blown, enter, slice, trim, u, Arith, Heredoc, Param, ParseError, Part, Region, Resolver, Src, Sub, Word, U};

pub const MAX_SYNTAX_NESTING: u32 = 256;

const TAB: u32 = 9;
const NL: u32 = 10;
const SPACE: u32 = 32;
const BANG: u32 = 33;
const DQUOTE: u32 = 34;
const HASH: u32 = 35;
const DOLLAR: u32 = 36;
const PERCENT: u32 = 37;
const AMP: u32 = 38;
const SQUOTE: u32 = 39;
const LPAREN: u32 = 40;
const RPAREN: u32 = 41;
const STAR: u32 = 42;
const PLUS: u32 = 43;
const COMMA: u32 = 44;
const DASH: u32 = 45;
const DOT: u32 = 46;
const SLASH: u32 = 47;
const ZERO: u32 = 48;
const NINE: u32 = 57;
const COLON: u32 = 58;
const SEMI: u32 = 59;
const LT: u32 = 60;
const EQ: u32 = 61;
const GT: u32 = 62;
const QUESTION: u32 = 63;
const AT: u32 = 64;
const LBRACKET: u32 = 91;
const BACKSLASH: u32 = 92;
const RBRACKET: u32 = 93;
const CARET: u32 = 94;
const UNDERSCORE: u32 = 95;
const BACKTICK: u32 = 96;
const LBRACE: u32 = 123;
const PIPE: u32 = 124;
const RBRACE: u32 = 125;
/// `charCodeAt` past the end (`NaN`): equal to nothing, not below 128.
const NONE: u32 = u32::MAX;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Token {
    Word,
    Assignment,
    Semi,
    Newline,
    Pipe,
    And,
    Or,
    Amp,
    LParen,
    RParen,
    LBrace,
    RBrace,
    Bang,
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
    DoubleSemi,
    SemiAmp,
    DoubleSemiAmp,
    Select,
    DblLBracket,
    DblRBracket,
    Eof,
    ArithCmd,
    Coproc,
    Redirect,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ctx {
    Normal,
    CommandStart,
    TestMode,
    CommandPrefix,
}

#[derive(Debug, Clone)]
pub struct Tok {
    pub token: Token,
    /// `None` until asked for: re-read from the span.
    value: Option<U>,
    pub pos: usize,
    pub end: usize,
    pub has_descriptor: bool,
    pub variable_name: Option<U>,
    pub content: Option<U>,
    pub target_pos: usize,
    pub target_end: usize,
    pub assignment_operator_pos: Option<usize>,
    pub raw: bool,
    pub keyword_eligible: bool,
}

impl Tok {
    fn new() -> Tok {
        Tok {
            token: Token::Eof,
            value: Some(U::new()),
            pos: 0,
            end: 0,
            has_descriptor: false,
            variable_name: None,
            content: None,
            target_pos: 0,
            target_end: 0,
            assignment_operator_pos: None,
            raw: false,
            keyword_eligible: false,
        }
    }

    fn set(&mut self, token: Token, value: Option<U>, pos: usize, end: usize, raw: bool) {
        self.token = token;
        self.value = value;
        self.pos = pos;
        self.end = end;
        self.has_descriptor = false;
        self.variable_name = None;
        self.content = None;
        self.assignment_operator_pos = None;
        self.raw = raw;
        self.keyword_eligible = false;
    }
}

struct HereDoc {
    delimiter: U,
    strip: bool,
    quoted: bool,
    target: Option<HeredocTarget>,
}

/// Where a heredoc body goes once it is read.
type HeredocTarget = (Rc<RefCell<Option<U>>>, Rc<RefCell<Heredoc>>);

/// What `readDollar` and `readBacktickExpansion` leave behind.
struct Expansion {
    text: U,
    is_raw: bool,
    has_expansion: bool,
    part: Option<Part>,
}

struct Quoted {
    text: U,
    has_expansions: bool,
    parts: Option<Vec<Part>>,
    /// Content end: before the closing quote, or end of input.
    end: usize,
}

struct WordScan {
    text: U,
    raw: bool,
    quoted: bool,
    has_expansions: bool,
    keyword_eligible: bool,
    is_assignment: Option<bool>,
    assignment_pos: Option<usize>,
    parts: Option<Vec<Part>>,
}

fn metachar(c: u32) -> bool {
    matches!(c, PIPE | AMP | SEMI | LPAREN | RPAREN | LT | GT | SPACE | TAB | NL)
}

fn word_special(c: u32) -> bool {
    matches!(c, BACKSLASH | SQUOTE | DQUOTE | DOLLAR | BACKTICK | LBRACE)
}

/// `charType[c] != 0` for an ASCII unit.
fn special(c: u32) -> bool {
    metachar(c) || word_special(c)
}

fn id_start(c: u32) -> bool {
    matches!(c, 65..=90 | 97..=122 | UNDERSCORE)
}

fn id_char(c: u32) -> bool {
    id_start(c) || digit(c)
}

fn digit(c: u32) -> bool {
    matches!(c, ZERO..=NINE)
}

fn extglob_prefix(c: u32) -> bool {
    matches!(c, QUESTION | AT | STAR | PLUS | BANG | EQ)
}

fn arithmetic_delimiter(c: u32) -> bool {
    matches!(c, TAB | NL | SPACE | BANG | PERCENT | AMP | LPAREN | RPAREN | STAR | PLUS | COMMA | DASH | SLASH | COLON | LT | EQ | GT | QUESTION | CARET | PIPE)
}

fn unit(src: &[u16], i: usize) -> u32 {
    src.get(i).map_or(NONE, |&c| c as u32)
}

fn index_of(src: &[u16], c: u32, from: usize) -> Option<usize> {
    src.iter().enumerate().skip(from).find(|(_, &x)| x as u32 == c).map(|(i, _)| i)
}

fn opens_comment(src: &[u16], pos: usize, start: usize) -> bool {
    pos == start || metachar(unit(src, pos.wrapping_sub(1)))
}

pub fn has_embedded_word_structure(src: &[u16], start: usize, end: usize) -> bool {
    (start..end.min(src.len())).any(|pos| {
        let c = unit(src, pos);
        matches!(c, BACKSLASH | SQUOTE | DQUOTE | DOLLAR | BACKTICK) || ((c == LT || c == GT) && pos + 1 < end && unit(src, pos + 1) == LPAREN)
    })
}

fn find_unnested(s: &[u16], target: u32) -> Option<usize> {
    let mut depth = 0u32;
    let mut i = 0;
    while i < s.len() {
        let c = unit(s, i);
        match c {
            BACKSLASH => i += 1,
            LBRACE => depth += 1,
            RBRACE => depth = depth.saturating_sub(1),
            SQUOTE => {
                i += 1;
                while i < s.len() && unit(s, i) != SQUOTE {
                    i += 1;
                }
            }
            DQUOTE => {
                i += 1;
                while i < s.len() && unit(s, i) != DQUOTE {
                    if unit(s, i) == BACKSLASH {
                        i += 1;
                    }
                    i += 1;
                }
            }
            _ if c == target && depth == 0 => return Some(i),
            _ => {}
        }
        i += 1;
    }
    None
}

const INVALID: i64 = -1;
const NAME_START: i64 = 0;
const NAME: i64 = 1;
const AFTER_INDEX: i64 = 2;
const AFTER_PLUS: i64 = 3;
const INDEX_BASE: i64 = 4;

fn scan_assignment_prefix(src: &[u16], start: usize, end: usize, initial: i64) -> i64 {
    let mut state = initial;
    let mut i = start;
    while i < end && state >= 0 {
        let c = unit(src, i);
        if state >= INDEX_BASE {
            if c == LBRACKET {
                state += 1;
            } else if c == RBRACKET {
                state -= 1;
                if state == INDEX_BASE {
                    state = AFTER_INDEX;
                }
            }
        } else if state == NAME_START {
            state = if id_start(c) { NAME } else { INVALID };
        } else if state == NAME {
            if id_char(c) {
            } else if c == LBRACKET {
                state = INDEX_BASE + 1;
            } else if c == PLUS {
                state = AFTER_PLUS;
            } else {
                state = if c == EQ { -(i as i64) - 2 } else { INVALID };
            }
        } else if state == AFTER_INDEX {
            if c == PLUS {
                state = AFTER_PLUS;
            } else {
                state = if c == EQ { -(i as i64) - 2 } else { INVALID };
            }
        } else {
            state = if c == EQ { -(i as i64) - 2 } else { INVALID };
        }
        i += 1;
    }
    state
}

fn matched_assignment(state: i64) -> Option<usize> {
    (state < INVALID).then(|| (-state - 2) as usize)
}

fn reserved_word(s: &[u16]) -> Option<Token> {
    if s.len() > 8 {
        return None;
    }
    Some(match String::from_utf16(s).ok()?.as_str() {
        "if" => Token::If,
        "then" => Token::Then,
        "else" => Token::Else,
        "elif" => Token::Elif,
        "fi" => Token::Fi,
        "do" => Token::Do,
        "done" => Token::Done,
        "for" => Token::For,
        "while" => Token::While,
        "until" => Token::Until,
        "in" => Token::In,
        "case" => Token::Case,
        "esac" => Token::Esac,
        "function" => Token::Function,
        "select" => Token::Select,
        "coproc" => Token::Coproc,
        "!" => Token::Bang,
        "{" => Token::LBrace,
        "}" => Token::RBrace,
        _ => return None,
    })
}

fn scan_brace_expansion(src: &[u16], pos: usize, len: usize) -> Option<usize> {
    let next = if pos + 1 < len { unit(src, pos + 1) } else { 0 };
    if next <= SPACE || next == RBRACE {
        return None;
    }
    let mut depth = 1;
    let mut has_sep = false;
    let mut at = pos + 1;
    while at < len && depth > 0 {
        let c = unit(src, at);
        if c == LBRACE {
            depth += 1;
        } else if c == RBRACE {
            depth -= 1;
            if depth == 0 {
                break;
            }
        } else if c <= SPACE || c == SEMI || c == PIPE || c == AMP {
            return None;
        } else if depth == 1 && (c == COMMA || (c == DOT && at + 1 < len && unit(src, at + 1) == DOT)) {
            has_sep = true;
        }
        if c == BACKSLASH {
            at += 1;
        }
        at += 1;
    }
    (depth == 0 && has_sep).then_some(at + 1)
}

/// `parseHereDocBody`'s first look: whether anything in the body expands.
fn has_heredoc_expansion(body: &[u16]) -> bool {
    let mut i = 0;
    while let Some(&c) = body.get(i) {
        match c {
            96 => return true,
            36 => {
                // A `$` at the end, or before a blank, is plain text.
                let next = body.get(i + 1).map_or(0, |&n| u32::from(n));
                if char::from_u32(next).is_some_and(|n| n.is_ascii_alphanumeric() || "{($_!#@*?-".contains(n)) {
                    return true;
                }
            }
            92 => i += 1,
            _ => {}
        }
        i += 1;
    }
    false
}

fn literal(value: U, text: &[u16]) -> Part {
    Part::Literal { value, text: text.to_vec() }
}

fn flush(parts: &mut Vec<Part>, lit: &mut U, src: &[u16], from: usize, to: usize) {
    if !lit.is_empty() {
        parts.push(literal(std::mem::take(lit), slice(src, from, to)));
    }
}

/// Parts are kept only when they add structure beyond a single literal.
fn structured(parts: Vec<Part>) -> Option<Vec<Part>> {
    (parts.len() > 1 || matches!(parts.first(), Some(p) if !matches!(p, Part::Literal { .. }))).then_some(parts)
}

pub struct Lexer {
    pub src: Src,
    pub src_end: usize,
    pub pos: usize,
    /// The two token objects of the original: it keeps a reference across later
    /// reads in three places, so which object is which has to be kept too.
    slots: [Tok; 2],
    current: usize,
    has_peek: bool,
    /// Text and `hasExpansion` of the last `$`-construct or backtick read.
    result: (U, bool, bool),
    pending: Vec<HereDoc>,
    pub errors: Vec<ParseError>,
    build_parts: bool,
    build_value: bool,
    pub nesting: u32,
    unbalanced: bool,
    not_arithmetic: bool,
    here_delimiter: U,
    here_quoted: bool,
}

impl Lexer {
    pub fn new(src: Src, start: usize, end: usize) -> Lexer {
        let mut pos = start;
        if start == 0 && unit(&src, 0) == HASH && unit(&src, 1) == BANG {
            pos = index_of(&src, NL, 0).map_or(end, |nl| nl + 1);
        }
        Lexer {
            src,
            src_end: end,
            pos,
            slots: [Tok::new(), Tok::new()],
            current: 0,
            has_peek: false,
            result: (U::new(), true, false),
            pending: Vec::new(),
            errors: Vec::new(),
            build_parts: false,
            build_value: false,
            nesting: 0,
            unbalanced: false,
            not_arithmetic: false,
            here_delimiter: U::new(),
            here_quoted: false,
        }
    }

    /// `src.charCodeAt(i)`: the whole source, not only the window.
    fn at(&self, i: usize) -> u32 {
        unit(&self.src, i)
    }

    fn slice(&self, a: usize, b: usize) -> U {
        slice(&self.src, a, b).to_vec()
    }

    fn push_unit(&self, out: &mut U, i: usize) {
        if let Some(&c) = self.src.get(i) {
            out.push(c);
        }
    }

    fn error(&mut self, message: &str, pos: usize) {
        self.errors.push(ParseError { message: message.to_string(), pos });
    }

    fn building(&self) -> bool {
        self.build_parts || self.build_value
    }

    /// The processed value of a token.
    pub fn value_of(&mut self, tok: &Tok) -> U {
        match &tok.value {
            Some(v) => v.clone(),
            None if tok.raw => self.slice(tok.pos, tok.end),
            None => self.word_value_of(tok.pos, tok.end),
        }
    }

    fn word_value_of(&mut self, start: usize, end: usize) -> U {
        let saved = (self.pos, self.src_end, self.build_value, self.unbalanced, self.errors.len());
        self.pos = start;
        self.src_end = end;
        self.build_value = true;
        let value = self.read_word_text(false).text;
        self.pos = saved.0;
        self.src_end = saved.1;
        self.build_value = saved.2;
        self.unbalanced = saved.3;
        self.errors.truncate(saved.4);
        value
    }

    pub fn find_closing_bracket(&mut self, start: usize, end: usize) -> Option<usize> {
        self.find_closing_delimiter(start, end, RBRACKET, false, true)
    }

    pub fn find_closing_brace(&mut self, start: usize, end: usize) -> Option<usize> {
        self.find_closing_delimiter(start, end, RBRACE, false, true)
    }

    pub fn find_closing_parenthesis(&mut self, start: usize, end: usize) -> Option<usize> {
        let saved = (self.pos, self.src_end, self.unbalanced);
        self.pos = start;
        self.src_end = end.min(self.src_end);
        self.extract_balanced();
        let close = (!self.unbalanced).then(|| self.pos.saturating_sub(1));
        self.pos = saved.0;
        self.src_end = saved.1;
        self.unbalanced = saved.2;
        close
    }

    pub fn find_arithmetic_expansion_end(&self, start: usize, end: usize) -> usize {
        let mut scanner = Lexer::new(self.src.clone(), start, end);
        scanner.pos = start + 1;
        scanner.scan_arithmetic_body();
        scanner.pos
    }

    pub fn find_arithmetic_word_end(&self, start: usize, end: usize) -> usize {
        let mut scanner = Lexer::new(self.src.clone(), start, end);
        scanner.pos = start;
        scanner.scan_arithmetic_word_end()
    }

    fn scan_arithmetic_word_end(&mut self) -> usize {
        while self.pos < self.src_end && !blown() {
            let ch = self.at(self.pos);
            match ch {
                DOLLAR => {
                    self.read_dollar();
                    continue;
                }
                BACKTICK => {
                    self.read_backtick();
                    continue;
                }
                SQUOTE => {
                    self.pos += 1;
                    self.skip_sq();
                    continue;
                }
                DQUOTE => {
                    self.pos += 1;
                    self.skip_dq();
                    continue;
                }
                BACKSLASH => {
                    self.pos += 2;
                    continue;
                }
                LBRACKET => {
                    if let Some(close) = self.find_closing_bracket(self.pos + 1, self.src_end) {
                        self.pos = close + 1;
                        continue;
                    }
                }
                _ => {}
            }
            if (ch == LT || ch == GT) && self.at(self.pos + 1) == LPAREN {
                self.pos += 2;
                self.extract_balanced();
                continue;
            }
            if arithmetic_delimiter(ch) {
                break;
            }
            self.pos += 1;
        }
        self.pos
    }

    fn find_closing_delimiter(&mut self, start: usize, end: usize, closing: u32, comments: bool, braces: bool) -> Option<usize> {
        let _frame = enter()?;
        let saved = (self.pos, self.src_end, self.unbalanced);
        self.src_end = end.min(self.src_end);
        let mut delimiters = vec![closing];
        let mut pos = start;
        let mut found = None;
        while pos < self.src_end {
            let ch = self.at(pos);
            if ch == BACKSLASH {
                pos += 2;
                continue;
            }
            if ch == HASH && comments && opens_comment(&self.src, pos, start) {
                while pos < self.src_end && self.at(pos) != NL {
                    pos += 1;
                }
                continue;
            }
            if ch == SQUOTE {
                self.pos = pos + 1;
                self.skip_sq();
                pos = self.pos;
                continue;
            }
            if ch == DQUOTE {
                self.pos = pos + 1;
                self.skip_dq();
                pos = self.pos;
                continue;
            }
            if ch == BACKTICK {
                pos += 1;
                while pos < self.src_end && self.at(pos) != BACKTICK {
                    if self.at(pos) == BACKSLASH {
                        pos += 1;
                    }
                    pos += 1;
                }
                if pos < self.src_end {
                    pos += 1;
                }
                continue;
            }
            if matches!(ch, DOLLAR | LT | GT) && pos + 1 < self.src_end && self.at(pos + 1) == LPAREN {
                self.pos = pos + 2;
                self.extract_balanced();
                pos = self.pos;
                continue;
            }
            let expected = delimiters.last().copied().unwrap_or(closing);
            if ch == DOLLAR && pos + 1 < self.src_end {
                let after = self.at(pos + 1);
                if after == DOLLAR {
                    pos += 2;
                    continue;
                }
                if after == LBRACE && braces {
                    delimiters.push(RBRACE);
                    pos += 2;
                    continue;
                }
            }
            if expected == RBRACKET && ch == LBRACKET {
                delimiters.push(RBRACKET);
            } else if expected == RPAREN && ch == LPAREN {
                delimiters.push(RPAREN);
            } else if ch == expected {
                delimiters.pop();
                if delimiters.is_empty() {
                    found = Some(pos);
                    break;
                }
            }
            pos += 1;
        }
        self.pos = saved.0;
        self.src_end = saved.1;
        self.unbalanced = saved.2;
        found
    }

    pub fn skip_subshell_body(&mut self) -> Option<usize> {
        self.extract_balanced();
        (!self.unbalanced).then_some(self.pos)
    }

    pub fn skip_compound_body(&mut self, close: Token) -> Option<usize> {
        #[derive(Clone, Copy, PartialEq)]
        enum Phase {
            Commands,
            FunctionName,
            FunctionBody,
            CoprocCommand,
            CoprocBody,
            TimeCommand,
            TimeCommandAfterP,
            ForHeader,
            CaseWord,
            CaseIn,
            CasePattern,
        }
        let first = if close == Token::Esac { Phase::CasePattern } else { Phase::Commands };
        let mut frames: Vec<(Token, Phase)> = vec![(close, first)];
        let mut command_start = true;
        loop {
            let value = self.next(if command_start { Ctx::CommandStart } else { Ctx::Normal });
            let token = value.token;
            if token == Token::Eof {
                return None;
            }
            let last = frames.len().checked_sub(1)?;
            let (frame_close, phase) = *frames.get(last)?;
            let set = |frames: &mut Vec<(Token, Phase)>, p: Phase| {
                if let Some(f) = frames.get_mut(last) {
                    f.1 = p;
                }
            };
            macro_rules! word_is {
                ($text:expr) => {
                    token == Token::Word && value.keyword_eligible && self.value_of(&value) == u($text)
                };
            }
            match phase {
                Phase::FunctionName => {
                    if token != Token::Newline {
                        set(&mut frames, Phase::FunctionBody);
                        command_start = true;
                    }
                    continue;
                }
                Phase::FunctionBody => {
                    if token == Token::Newline {
                        continue;
                    }
                    set(&mut frames, Phase::Commands);
                    command_start = true;
                    if token == Token::LParen && self.peek(Ctx::Normal).token == Token::RParen {
                        self.next(Ctx::Normal);
                        set(&mut frames, Phase::FunctionBody);
                        continue;
                    }
                }
                Phase::CoprocCommand => {
                    if token == Token::Newline {
                        continue;
                    }
                    if token == Token::Word {
                        set(&mut frames, Phase::CoprocBody);
                        command_start = true;
                        continue;
                    }
                    set(&mut frames, Phase::Commands);
                    command_start = true;
                }
                Phase::CoprocBody => {
                    if token == Token::Newline {
                        continue;
                    }
                    let timed = word_is!("time");
                    set(&mut frames, if timed { Phase::TimeCommand } else { Phase::Commands });
                    command_start = true;
                    if timed {
                        continue;
                    }
                }
                Phase::TimeCommand => {
                    if word_is!("-p") {
                        set(&mut frames, Phase::TimeCommandAfterP);
                        continue;
                    }
                    if word_is!("--") {
                        set(&mut frames, Phase::Commands);
                        continue;
                    }
                    set(&mut frames, Phase::Commands);
                    command_start = true;
                }
                Phase::TimeCommandAfterP => {
                    if word_is!("--") {
                        set(&mut frames, Phase::Commands);
                        continue;
                    }
                    set(&mut frames, Phase::Commands);
                    command_start = true;
                }
                Phase::ForHeader => {
                    if matches!(token, Token::ArithCmd | Token::Semi | Token::Newline) {
                        command_start = true;
                        continue;
                    }
                    if matches!(token, Token::Do | Token::LBrace) {
                        if let Some(f) = frames.get_mut(last) {
                            *f = (if token == Token::Do { Token::Done } else { Token::RBrace }, Phase::Commands);
                        }
                        command_start = true;
                        continue;
                    }
                }
                Phase::CaseWord => {
                    if token != Token::Newline {
                        set(&mut frames, Phase::CaseIn);
                        command_start = false;
                    }
                    continue;
                }
                Phase::CaseIn => {
                    if token != Token::Newline {
                        set(&mut frames, Phase::CasePattern);
                    }
                    command_start = true;
                    continue;
                }
                Phase::CasePattern => {
                    if token == Token::Esac && command_start {
                        frames.pop();
                        if frames.is_empty() {
                            return Some(value.end);
                        }
                        command_start = false;
                        continue;
                    }
                    if token == Token::RParen {
                        set(&mut frames, Phase::Commands);
                        command_start = true;
                    } else {
                        command_start = token == Token::Newline;
                    }
                    continue;
                }
                Phase::Commands => {}
            }
            if token == frame_close {
                frames.pop();
                if frames.is_empty() {
                    return Some(value.end);
                }
                command_start = false;
                continue;
            }
            if command_start {
                match token {
                    Token::LParen => frames.push((Token::RParen, Phase::Commands)),
                    Token::LBrace => frames.push((Token::RBrace, Phase::Commands)),
                    Token::If => frames.push((Token::Fi, Phase::Commands)),
                    Token::For => frames.push((Token::Done, Phase::ForHeader)),
                    Token::While | Token::Until | Token::Select => frames.push((Token::Done, Phase::Commands)),
                    Token::Case => frames.push((Token::Esac, Phase::CaseWord)),
                    Token::DblLBracket => {
                        if !self.skip_test_command_body() {
                            return None;
                        }
                        command_start = false;
                        continue;
                    }
                    Token::Assignment
                    | Token::Redirect
                    | Token::Bang
                    | Token::Then
                    | Token::Else
                    | Token::Elif
                    | Token::Do
                    | Token::In
                    | Token::Semi
                    | Token::Newline
                    | Token::Pipe
                    | Token::And
                    | Token::Or
                    | Token::Amp
                    | Token::DoubleSemi
                    | Token::SemiAmp
                    | Token::DoubleSemiAmp => {}
                    Token::Function => set(&mut frames, Phase::FunctionName),
                    Token::Coproc => set(&mut frames, Phase::CoprocCommand),
                    _ => {
                        if word_is!("time") {
                            set(&mut frames, Phase::TimeCommand);
                            command_start = true;
                        } else {
                            command_start = false;
                        }
                        continue;
                    }
                }
            }
            match token {
                Token::Semi | Token::Newline | Token::Pipe | Token::And | Token::Or | Token::Amp | Token::RParen => command_start = true,
                Token::DoubleSemi | Token::SemiAmp | Token::DoubleSemiAmp => {
                    // `frame` is the one that was on top when the token was read.
                    if frame_close == Token::Esac {
                        set(&mut frames, Phase::CasePattern);
                    }
                    command_start = true;
                }
                _ => {}
            }
        }
    }

    pub fn skip_test_group(&mut self) -> Option<usize> {
        let mut depth = 1;
        loop {
            let value = self.next(Ctx::TestMode);
            if value.token == Token::Eof {
                return None;
            }
            if value.token == Token::DblRBracket {
                self.unshift(value);
                return None;
            }
            if value.token == Token::LParen {
                depth += 1;
            } else if value.token == Token::RParen {
                depth -= 1;
                if depth == 0 {
                    return Some(value.end);
                }
            }
        }
    }

    fn skip_test_command_body(&mut self) -> bool {
        loop {
            match self.next(Ctx::TestMode).token {
                Token::DblRBracket => return true,
                Token::Eof => return false,
                _ => {}
            }
        }
    }

    pub fn build_word_parts(&mut self, start: usize) -> Option<Vec<Part>> {
        self.build_parts = true;
        self.pos = start;
        let ch = self.at(start);
        if (ch == LT || ch == GT) && start + 1 < self.src_end && self.at(start + 1) == LPAREN {
            self.pos = start + 2;
            let inner = self.extract_balanced();
            if self.unbalanced {
                self.error("unterminated process substitution", start);
            }
            let text = self.slice(start, self.pos);
            let part = Part::Process(Box::new(self.substitution(text, ch as u16, inner, Some(start + 2))));
            let mut parts = None;
            if self.pos < self.src_end {
                parts = self.read_word_text(false).parts;
            }
            let mut all = vec![part];
            all.extend(parts.unwrap_or_default());
            Some(all)
        } else {
            self.read_word_text(false).parts
        }
    }

    /// `buildHereDocParts`: in a heredoc body blanks, newlines and quotes are plain text.
    pub fn build_heredoc_parts(&mut self, start: usize, end: usize) -> Option<Vec<Part>> {
        self.build_parts = true;
        let mut parts = Vec::new();
        let mut lit = U::new();
        let mut lit_start = start;
        let mut i = start;
        while i < end && !blown() {
            let ch = self.at(i);
            if ch == BACKSLASH {
                let next = if i + 1 < end { self.at(i + 1) } else { 0 };
                if matches!(next, DOLLAR | BACKTICK | BACKSLASH) {
                    self.push_unit(&mut lit, i + 1);
                    i += 2;
                } else {
                    lit.push(92);
                    i += 1;
                }
                continue;
            }
            if ch == DOLLAR || ch == BACKTICK {
                flush(&mut parts, &mut lit, &self.src, lit_start, i);
                lit_start = i;
                self.pos = i;
                let r = if ch == DOLLAR { self.read_dollar() } else { self.read_backtick() };
                match r.part {
                    Some(part) => {
                        parts.push(part);
                        lit_start = self.pos;
                    }
                    None => lit.extend_from_slice(slice(&self.src, i, self.pos)),
                }
                i = self.pos;
                continue;
            }
            self.push_unit(&mut lit, i);
            i += 1;
        }
        flush(&mut parts, &mut lit, &self.src, lit_start, i);
        structured(parts)
    }

    pub fn build_embedded_word_parts(&mut self, start: usize) -> Option<Vec<Part>> {
        self.build_parts = true;
        self.pos = start;
        self.read_inner_word_text().1
    }

    /// A substitution whose script is read when asked for. `inner` is its text,
    /// `inner_start` its place in the source when it is a verbatim window.
    fn substitution(&self, text: U, operator: u16, inner: U, inner_start: Option<usize>) -> Sub {
        let depth = self.nesting + 1;
        let region = if depth > MAX_SYNTAX_NESTING + 1 {
            Region::Unresolved
        } else {
            match inner_start {
                Some(start) => Region::Window { src: self.src.clone(), start, end: start + inner.len(), depth },
                None => Region::Decoded(inner),
            }
        };
        Sub::new(text, operator, region)
    }

    pub fn register_heredoc_target(&mut self, content: Rc<RefCell<Option<U>>>, heredoc: Rc<RefCell<Heredoc>>) {
        if let Some(hd) = self.pending.iter_mut().find(|h| h.target.is_none()) {
            hd.target = Some((content, heredoc));
        }
    }

    pub fn read_test_regex_word(&mut self) -> (usize, usize) {
        self.has_peek = false;
        self.skip_spaces_and_tabs();
        let len = self.src_end;
        let start = self.pos;
        let mut depth = 0u32;
        while self.pos < len && !blown() {
            let ch = self.at(self.pos);
            if ch == LPAREN {
                depth += 1;
                self.pos += 1;
                continue;
            }
            if ch == BACKSLASH {
                self.pos += if self.pos + 1 < len { 2 } else { 1 };
                continue;
            }
            if ch == SQUOTE {
                let quote = self.pos;
                self.pos += 1;
                let ansi = quote > start && self.at(quote - 1) == DOLLAR;
                while self.pos < len && self.at(self.pos) != SQUOTE {
                    if ansi && self.at(self.pos) == BACKSLASH && self.pos + 1 < len {
                        self.pos += 1;
                    }
                    self.pos += 1;
                }
                if self.pos < len {
                    self.pos += 1;
                } else {
                    self.error(if ansi { "unterminated ANSI-C quote" } else { "unterminated single quote" }, quote);
                }
                continue;
            }
            if ch == DQUOTE {
                self.pos += 1;
                self.read_double_quoted();
                continue;
            }
            if ch == BACKTICK {
                self.read_backtick();
                continue;
            }
            if depth > 0 {
                if ch == RPAREN {
                    depth -= 1;
                }
                self.pos += 1;
                continue;
            }
            if ch == DOLLAR {
                self.read_dollar();
                continue;
            }
            if (ch == LT || ch == GT) && self.pos + 1 < len && self.at(self.pos + 1) == LPAREN {
                let sub = self.pos;
                self.pos += 2;
                self.extract_balanced();
                if self.unbalanced {
                    self.error("unterminated process substitution", sub);
                }
                continue;
            }
            if metachar(ch) && ch != PIPE {
                break;
            }
            self.pos += 1;
        }
        let end = self.pos;
        let value = self.slice(start, end);
        self.slots[self.current].set(Token::Word, Some(value), start, end, false);
        (start, end)
    }

    /// Init, test and update text, with where each starts.
    pub fn read_cstyle_for_exprs(&mut self) -> [(U, usize); 3] {
        self.has_peek = false;
        let len = self.src_end;
        while self.pos < len && matches!(self.at(self.pos), SPACE | TAB) {
            self.pos += 1;
        }
        if self.pos < len && self.at(self.pos) == LPAREN {
            self.pos += 1;
        }
        let mut starts = [self.pos, 0, 0];
        let mut out: [(U, usize); 3] = Default::default();
        let mut index = 0;
        let mut depth = 1;
        let mut part_start = self.pos;
        let take = |src: &[u16], from: usize, to: usize, base: usize| {
            let raw = slice(src, from, to);
            let lead = raw.iter().position(|&c| !super::js_space(c)).unwrap_or(raw.len());
            (trim(raw).to_vec(), base + lead)
        };
        while self.pos < len && depth > 0 {
            let c = self.at(self.pos);
            if c == LPAREN {
                depth += 1;
                self.pos += 1;
            } else if c == RPAREN {
                depth -= 1;
                if depth == 0 {
                    if let (Some(slot), Some(&base)) = (out.get_mut(index), starts.get(index)) {
                        *slot = take(&self.src, part_start, self.pos, base);
                    }
                    self.pos += 1;
                    while self.pos < len && matches!(self.at(self.pos), SPACE | TAB) {
                        self.pos += 1;
                    }
                    if self.pos < len && self.at(self.pos) == RPAREN {
                        self.pos += 1;
                    }
                    break;
                }
                self.pos += 1;
            } else if c == SEMI && depth == 1 {
                if let (Some(slot), Some(&base)) = (out.get_mut(index), starts.get(index)) {
                    *slot = take(&self.src, part_start, self.pos, base);
                }
                if index < 2 {
                    index += 1;
                }
                self.pos += 1;
                part_start = self.pos;
                if let Some(s) = starts.get_mut(index) {
                    *s = part_start;
                }
            } else if c == SQUOTE {
                self.pos += 1;
                self.skip_sq();
            } else if c == DQUOTE {
                self.pos += 1;
                self.skip_dq();
            } else {
                self.pos += 1;
            }
        }
        out
    }

    /// The object `next` last returned.
    pub fn current_slot(&self) -> usize {
        self.current
    }

    /// What that object holds now.
    pub fn slot(&self, i: usize) -> Tok {
        self.slots[i & 1].clone()
    }

    fn read_into(&mut self, i: usize, ctx: Ctx) {
        let mut tok = std::mem::replace(&mut self.slots[i], Tok::new());
        self.read_next(&mut tok, ctx);
        self.slots[i] = tok;
    }

    pub fn peek(&mut self, ctx: Ctx) -> Tok {
        let i = 1 - self.current;
        if !self.has_peek {
            self.read_into(i, ctx);
            self.has_peek = true;
        }
        self.slots[i].clone()
    }

    pub fn peek_follow(&mut self) -> Tok {
        let ctx = if matches!(
            self.slots[self.current].token,
            Token::RParen | Token::RBrace | Token::DblRBracket | Token::Fi | Token::Done | Token::Esac | Token::ArithCmd
        ) {
            Ctx::CommandStart
        } else {
            Ctx::Normal
        };
        self.peek(ctx)
    }

    pub fn next(&mut self, ctx: Ctx) -> Tok {
        if self.has_peek {
            self.has_peek = false;
            self.current = 1 - self.current;
        } else {
            self.read_into(self.current, ctx);
        }
        self.slots[self.current].clone()
    }

    fn unshift(&mut self, tok: Tok) {
        self.slots[1 - self.current] = tok;
        self.has_peek = true;
    }

    fn read_next(&mut self, out: &mut Tok, ctx: Ctx) {
        let len = self.src_end;
        loop {
            let mut pos = self.pos;
            while pos < len {
                let ch = self.at(pos);
                if ch == SPACE || ch == TAB {
                    pos += 1;
                    continue;
                }
                if ch == BACKSLASH && pos + 1 < len && self.at(pos + 1) == NL {
                    pos += 2;
                    continue;
                }
                if ch == NL && ctx == Ctx::TestMode {
                    pos += 1;
                    continue;
                }
                break;
            }
            self.pos = pos;
            if pos >= len || blown() {
                self.consume_pending_heredocs();
                out.set(Token::Eof, Some(U::new()), pos, pos, false);
                return;
            }
            let start = pos;
            let ch = self.at(pos);
            if ch == HASH {
                while self.pos < len && self.at(self.pos) != NL {
                    self.pos += 1;
                }
                continue;
            }
            if ch == NL {
                self.pos += 1;
                self.consume_pending_heredocs();
                out.set(Token::Newline, Some(u("\n")), start, self.pos, false);
                return;
            }
            if ctx == Ctx::TestMode && (ch == LT || ch == GT) && !(self.pos + 1 < self.src_end && self.at(self.pos + 1) == LPAREN) {
                self.pos += 1;
                out.set(Token::Word, Some(u(if ch == LT { "<" } else { ">" })), start, self.pos, false);
                out.keyword_eligible = true;
                return;
            }
            if metachar(ch) && self.try_read_operator(out, ch, ctx, start) {
                return;
            }
            self.read_word(out, ctx, start);
            return;
        }
    }

    fn operator(&mut self, out: &mut Tok, token: Token, text: &str, start: usize, take: usize) -> bool {
        self.pos += take;
        out.set(token, Some(u(text)), start, self.pos, false);
        true
    }

    fn try_read_operator(&mut self, out: &mut Tok, ch: u32, ctx: Ctx, start: usize) -> bool {
        let pos = self.pos;
        let next = if pos + 1 < self.src_end { self.at(pos + 1) } else { 0 };
        match ch {
            SEMI => {
                if next == SEMI {
                    if pos + 2 < self.src_end && self.at(pos + 2) == AMP {
                        return self.operator(out, Token::DoubleSemiAmp, ";;&", start, 3);
                    }
                    return self.operator(out, Token::DoubleSemi, ";;", start, 2);
                }
                if next == AMP {
                    return self.operator(out, Token::SemiAmp, ";&", start, 2);
                }
                self.operator(out, Token::Semi, ";", start, 1)
            }
            PIPE => {
                if next == PIPE {
                    return self.operator(out, Token::Or, "||", start, 2);
                }
                if next == AMP {
                    return self.operator(out, Token::Pipe, "|&", start, 2);
                }
                self.operator(out, Token::Pipe, "|", start, 1)
            }
            AMP => {
                if next == AMP {
                    return self.operator(out, Token::And, "&&", start, 2);
                }
                if next == GT {
                    self.pos += 2;
                    let append = self.pos < self.src_end && self.at(self.pos) == GT;
                    if append {
                        self.pos += 1;
                    }
                    self.skip_spaces_and_tabs();
                    let target = self.pos;
                    let mut scan = None;
                    if self.pos < self.src_end && self.at(self.pos) != NL && self.at(self.pos) != HASH {
                        scan = Some(self.read_redirect_target());
                    }
                    self.redirect_token(out, if append { "&>>" } else { "&>" }, start, target, scan);
                    return true;
                }
                self.operator(out, Token::Amp, "&", start, 1)
            }
            LPAREN => {
                if ctx == Ctx::CommandStart && next == LPAREN {
                    let errors = self.errors.len();
                    self.read_arithmetic_command(out, start);
                    if !self.not_arithmetic {
                        return true;
                    }
                    self.errors.truncate(errors);
                    self.pos = start;
                }
                self.operator(out, Token::LParen, "(", start, 1)
            }
            RPAREN => self.operator(out, Token::RParen, ")", start, 1),
            LT | GT => {
                self.read_redirection(out, start);
                true
            }
            _ => false,
        }
    }

    fn read_redirection(&mut self, out: &mut Tok, start: usize) {
        let ch = self.at(self.pos);
        self.pos += 1;
        let next = if self.pos < self.src_end { self.at(self.pos) } else { 0 };
        let op;
        if ch == LT {
            if next == LT {
                self.pos += 1;
                let third = if self.pos < self.src_end { self.at(self.pos) } else { 0 };
                if third == LT {
                    self.pos += 1;
                    self.skip_spaces_and_tabs();
                    let target = self.pos;
                    let mut scan = None;
                    if self.pos < self.src_end && self.at(self.pos) != NL && self.at(self.pos) != HASH {
                        scan = Some(self.read_redirect_target());
                    }
                    self.redirect_token(out, "<<<", start, target, scan);
                    return;
                }
                let dash = third == DASH;
                if dash {
                    self.pos += 1;
                }
                self.skip_spaces_and_tabs();
                let target = self.pos;
                if self.pos >= self.src_end || self.at(self.pos) != HASH {
                    self.read_heredoc_delimiter();
                }
                let has_target = self.pos > target;
                if has_target {
                    self.pending.push(HereDoc { delimiter: self.here_delimiter.clone(), strip: dash, quoted: self.here_quoted, target: None });
                }
                out.set(Token::Redirect, Some(u(if dash { "<<-" } else { "<<" })), start, self.pos, false);
                out.content = has_target.then(|| self.here_delimiter.clone());
                out.target_pos = target;
                out.target_end = if has_target { self.pos } else { target };
                return;
            }
            if next == LPAREN {
                self.read_process_substitution(out, start);
                return;
            }
            if next == GT {
                op = "<>";
                self.pos += 1;
            } else if next == AMP {
                op = "<&";
                self.pos += 1;
            } else {
                op = "<";
            }
        } else {
            if next == LPAREN {
                self.read_process_substitution(out, start);
                return;
            }
            if next == GT {
                op = ">>";
                self.pos += 1;
            } else if next == AMP {
                op = ">&";
                self.pos += 1;
            } else if next == PIPE {
                op = ">|";
                self.pos += 1;
            } else {
                op = ">";
            }
        }
        self.skip_spaces_and_tabs();
        if self.pos < self.src_end {
            let c = self.at(self.pos);
            if (c == LT || c == GT) && self.pos + 1 < self.src_end && self.at(self.pos + 1) == LPAREN {
                let from = self.pos;
                self.pos += 2;
                self.extract_balanced();
                if self.unbalanced {
                    self.error("unterminated process substitution", from);
                }
                let text = self.slice(from, self.pos);
                out.set(Token::Redirect, Some(u(op)), start, self.pos, false);
                out.content = Some(text);
                out.target_pos = from;
                out.target_end = self.pos;
                return;
            }
            let target = self.pos;
            let mut scan = None;
            if c != NL && c != HASH {
                scan = Some(self.read_redirect_target());
            }
            self.redirect_token(out, op, start, target, scan);
            return;
        }
        self.redirect_token(out, op, start, self.pos, None);
    }

    /// The processed text of a redirect target and whether it was quoted.
    fn read_redirect_target(&mut self) -> (U, bool) {
        let saved = self.build_value;
        self.build_value = true;
        let scan = self.read_word_text(false);
        self.build_value = saved;
        (scan.text, scan.quoted)
    }

    fn redirect_token(&mut self, out: &mut Tok, operator: &str, start: usize, target: usize, scan: Option<(U, bool)>) {
        let has_target = self.pos > target && scan.as_ref().is_some_and(|(text, quoted)| !text.is_empty() || *quoted);
        out.set(Token::Redirect, Some(u(operator)), start, self.pos, false);
        out.content = if has_target { scan.map(|s| s.0) } else { None };
        out.target_pos = target;
        out.target_end = if has_target { self.pos } else { target };
    }

    fn read_process_substitution(&mut self, out: &mut Tok, start: usize) {
        self.pos += 1;
        self.extract_balanced();
        if self.unbalanced {
            self.error("unterminated process substitution", start);
        }
        let text = self.slice(start, self.pos);
        out.set(Token::Word, Some(text), start, self.pos, false);
    }

    fn read_heredoc_delimiter(&mut self) {
        let len = self.src_end;
        let saved = self.build_value;
        self.build_value = true;
        let mut delimiter = U::new();
        let mut quoted = false;
        while self.pos < len && !blown() {
            let c = self.at(self.pos);
            if c == SQUOTE {
                quoted = true;
                self.pos += 1;
                while self.pos < len && self.at(self.pos) != SQUOTE {
                    self.push_unit(&mut delimiter, self.pos);
                    self.pos += 1;
                }
                if self.pos < len {
                    self.pos += 1;
                }
            } else if c == DQUOTE {
                quoted = true;
                self.pos += 1;
                while self.pos < len && self.at(self.pos) != DQUOTE {
                    if self.at(self.pos) == BACKSLASH && self.pos + 1 < len {
                        let next = self.at(self.pos + 1);
                        if next == NL {
                            self.pos += 2;
                            continue;
                        }
                        if matches!(next, DOLLAR | BACKTICK | DQUOTE | BACKSLASH) {
                            self.pos += 1;
                        }
                    }
                    self.push_unit(&mut delimiter, self.pos);
                    self.pos += 1;
                }
                if self.pos < len {
                    self.pos += 1;
                }
            } else if c == BACKSLASH {
                if self.pos + 1 < len && self.at(self.pos + 1) == NL {
                    self.pos += 2;
                    continue;
                }
                quoted = true;
                self.pos += 1;
                if self.pos < len {
                    self.push_unit(&mut delimiter, self.pos);
                    self.pos += 1;
                } else {
                    delimiter.push(92);
                }
            } else if c == BACKTICK {
                let from = self.pos;
                self.pos += 1;
                while self.pos < len && self.at(self.pos) != BACKTICK {
                    if self.at(self.pos) == BACKSLASH {
                        self.pos += 1;
                    }
                    self.pos += 1;
                }
                if self.pos < len {
                    self.pos += 1;
                }
                delimiter.extend_from_slice(slice(&self.src, from, self.pos));
            } else if c == DOLLAR {
                let next = if self.pos + 1 < len { self.at(self.pos + 1) } else { 0 };
                if next == SQUOTE || next == DQUOTE {
                    quoted = true;
                }
                let r = self.read_dollar();
                delimiter.extend(r.text);
            } else if metachar(c) {
                break;
            } else {
                self.push_unit(&mut delimiter, self.pos);
                self.pos += 1;
            }
        }
        self.build_value = saved;
        self.here_delimiter = delimiter;
        self.here_quoted = quoted;
    }

    fn consume_pending_heredocs(&mut self) {
        if self.pending.is_empty() {
            return;
        }
        for hd in std::mem::take(&mut self.pending) {
            let from = self.pos;
            let to = self.skip_heredoc_body(&hd.delimiter, hd.strip, false, false);
            let Some((content, heredoc)) = hd.target else { continue };
            let body = self.slice(from, to);
            let mut fill = heredoc.borrow_mut();
            fill.quoted = hd.quoted;
            if !hd.quoted && has_heredoc_expansion(&body) {
                fill.body = Some(Word::lazy(body.clone(), from, from + body.len(), self.src.clone(), Resolver::HeredocBody, self.nesting));
            }
            drop(fill);
            *content.borrow_mut() = Some(body);
        }
    }

    fn match_heredoc_delimiter(&self, delimiter: &[u16], line_start: usize, end: usize, join: bool) -> Option<usize> {
        let mut pos = line_start;
        let mut i = 0;
        while i < delimiter.len() {
            if join && self.at(pos) == BACKSLASH && pos + 1 < end && self.at(pos + 1) == NL {
                pos += 2;
                continue;
            }
            if pos >= end || self.at(pos) != unit(delimiter, i) {
                return None;
            }
            pos += 1;
            i += 1;
        }
        Some(pos)
    }

    fn logical_line_end(&self, from: usize, end: usize, join: bool) -> usize {
        let mut pos = from;
        while pos < end {
            let c = self.at(pos);
            if c == NL {
                return pos;
            }
            pos += if join && c == BACKSLASH { 2 } else { 1 };
        }
        end
    }

    fn skip_heredoc_body(&mut self, delimiter: &[u16], strip: bool, paren_ends: bool, quoted: bool) -> usize {
        let len = self.src_end;
        while self.pos < len {
            let mut line_start = self.pos;
            let line_end = index_of(&self.src, NL, self.pos).filter(|&e| e <= len).unwrap_or(len);
            if strip {
                while line_start < line_end && self.at(line_start) == TAB {
                    line_start += 1;
                }
            }
            if line_end - line_start == delimiter.len() && self.src.get(line_start..).is_some_and(|s| s.starts_with(delimiter)) {
                let body_end = self.pos;
                self.pos = if line_end < len { line_end + 1 } else { line_end };
                return body_end;
            }
            if paren_ends {
                if let Some(after) = self.match_heredoc_delimiter(delimiter, line_start, len, !quoted) {
                    if index_of(&self.src, RPAREN, after).is_some_and(|paren| paren < self.logical_line_end(line_start, len, !quoted)) {
                        let body_end = self.pos;
                        self.pos = after;
                        return body_end;
                    }
                }
            }
            self.pos = if line_end < len { line_end + 1 } else { line_end };
        }
        self.pos
    }

    fn read_word(&mut self, out: &mut Tok, ctx: Ctx, start: usize) {
        let scan = self.read_word_text(false);
        self.classify_word(out, ctx, start, scan);
    }

    fn classify_word(&mut self, out: &mut Tok, ctx: Ctx, start: usize, scan: WordScan) {
        let raw = scan.raw;
        let has_expansions = scan.has_expansions;
        let keyword_eligible = scan.keyword_eligible;
        let mut assignment = scan.assignment_pos;
        let end = self.pos;
        let len = end - start.min(end);
        let mut value: Option<U> = None;
        if !raw && !has_expansions {
            let next = if end < self.src_end { self.at(end) } else { 0 };
            if (!scan.quoted && len <= 16) || next == LT || next == GT {
                value = Some(self.word_value_of(start, end));
            }
        }
        if ctx == Ctx::CommandStart && keyword_eligible {
            if raw {
                if len <= 8 {
                    if let Some(token) = reserved_word(slice(&self.src, start, end)) {
                        out.set(token, None, start, end, true);
                        return;
                    }
                }
                if len == 2 && self.at(start) == LBRACKET && self.at(start + 1) == LBRACKET {
                    out.set(Token::DblLBracket, None, start, end, true);
                    return;
                }
            } else if let Some(v) = value.as_ref().filter(|v| !v.is_empty()) {
                let first = unit(v, 0);
                if (matches!(first, 97..=122) && v.len() <= 8) || first == BANG || first == LBRACE || first == RBRACE {
                    if let Some(token) = reserved_word(v) {
                        out.set(token, Some(v.clone()), start, end, false);
                        return;
                    }
                }
                if *v == u("[[") {
                    out.set(Token::DblLBracket, Some(v.clone()), start, end, false);
                    return;
                }
            }
        }
        if ctx == Ctx::CommandStart || ctx == Ctx::CommandPrefix {
            if scan.is_assignment.is_none() {
                let mut eq = false;
                let mut bracket = false;
                for i in start + 1..end {
                    let c = self.at(i);
                    if c == EQ {
                        eq = true;
                        break;
                    }
                    if c == LBRACKET {
                        bracket = true;
                    }
                }
                if eq {
                    if let Some(p) = matched_assignment(scan_assignment_prefix(&self.src, start, end, NAME_START)) {
                        assignment = Some(p);
                    }
                } else if bracket && end < self.src_end && scan_assignment_prefix(&self.src, start, end, NAME_START) >= INDEX_BASE {
                    self.pos = start;
                    let again = self.read_word_text(true);
                    self.classify_word(out, ctx, start, again);
                    return;
                }
            }
            if let Some(p) = assignment {
                out.set(Token::Assignment, value, start, end, raw);
                out.assignment_operator_pos = Some(p);
                return;
            }
        }
        if (ctx == Ctx::CommandStart || ctx == Ctx::TestMode) && keyword_eligible {
            if raw {
                if len == 2 && self.at(start) == RBRACKET && self.at(start + 1) == RBRACKET {
                    out.set(Token::DblRBracket, None, start, end, true);
                    return;
                }
            } else if value.as_ref().is_some_and(|v| *v == u("]]")) {
                out.set(Token::DblRBracket, value, start, end, false);
                return;
            }
        }
        if !has_expansions && self.pos < self.src_end && matches!(self.at(self.pos), LT | GT) {
            let span: Option<U> = if raw { Some(self.slice(start, end)) } else { value.clone() };
            if let Some(v) = span.filter(|v| !v.is_empty()) {
                let first = unit(&v, 0);
                if digit(first) && v.iter().all(|&c| digit(c as u32)) {
                    self.read_redirection(out, start);
                    out.has_descriptor = true;
                    return;
                }
                if first == LBRACE && v.len() > 2 && unit(&v, v.len() - 1) == RBRACE {
                    let name = slice(&v, 1, v.len() - 1).to_vec();
                    self.read_redirection(out, start);
                    out.variable_name = Some(name);
                    return;
                }
            }
        }
        out.set(Token::Word, value, start, end, raw);
        out.keyword_eligible = keyword_eligible;
    }

    fn read_word_text(&mut self, subscripts: bool) -> WordScan {
        let len = self.src_end;
        let mut pos = self.pos;
        let fast_start = pos;
        let mut exit = 0;
        while pos < len {
            let c = self.at(pos);
            if special(c) {
                exit = c;
                break;
            }
            pos += 1;
        }
        let stops = metachar(exit)
            && !(exit == LPAREN && pos > fast_start && extglob_prefix(self.at(pos - 1)))
            && !subscripts;
        if pos >= len || stops {
            self.pos = pos;
            let text = if self.building() && pos > fast_start { self.slice(fast_start, pos) } else { U::new() };
            return WordScan {
                text,
                raw: true,
                quoted: false,
                has_expansions: false,
                keyword_eligible: true,
                is_assignment: None,
                assignment_pos: None,
                parts: None,
            };
        }
        let bp = self.build_parts;
        let bt = self.building();
        let mut text = if bt && pos > fast_start { self.slice(fast_start, pos) } else { U::new() };
        let mut quoted = false;
        let mut has_expansions = false;
        let mut keyword_eligible = true;
        let mut value_is_raw = true;
        let mut last = if pos > fast_start { self.at(pos - 1) } else { 0 };
        let mut state = scan_assignment_prefix(&self.src, fast_start, pos, NAME_START);
        let mut parts: Vec<Part> = Vec::new();
        let mut lit = U::new();
        let mut lit_start = 0;
        if bp {
            lit = text.clone();
            lit_start = fast_start;
        }
        macro_rules! invalidate {
            () => {
                if (0..INDEX_BASE).contains(&state) {
                    state = INVALID;
                }
            };
        }
        while pos < len && !blown() {
            let ch = self.at(pos);
            if !special(ch) {
                let run = pos;
                pos += 1;
                while pos < len && !special(self.at(pos)) {
                    pos += 1;
                }
                last = self.at(pos - 1);
                state = scan_assignment_prefix(&self.src, run, pos, state);
                if bt {
                    text.extend_from_slice(slice(&self.src, run, pos));
                    if bp {
                        lit.extend_from_slice(slice(&self.src, run, pos));
                    }
                }
                continue;
            }
            if metachar(ch) {
                if ch == LPAREN && extglob_prefix(last) {
                    keyword_eligible = false;
                    let prefix = last;
                    pos += 1;
                    let inner = pos;
                    let close = self.find_closing_delimiter(inner, len, RPAREN, prefix == EQ, true);
                    let pattern_end = close.unwrap_or(len);
                    pos = close.map_or(len, |c| c + 1);
                    if close.is_none() {
                        self.error("unterminated extended glob", inner.saturating_sub(2));
                    }
                    last = self.at(pos.saturating_sub(1));
                    if bt {
                        let mut eg = u("(");
                        eg.extend_from_slice(slice(&self.src, inner, pos));
                        text.extend_from_slice(&eg);
                        if bp && prefix != EQ {
                            if !lit.is_empty() {
                                lit.pop();
                                if !lit.is_empty() {
                                    parts.push(literal(std::mem::take(&mut lit), slice(&self.src, lit_start, inner.saturating_sub(2))));
                                }
                            }
                            let op: U = vec![prefix as u16];
                            let mut whole = op.clone();
                            whole.extend_from_slice(&eg);
                            let sub = if has_embedded_word_structure(&self.src, inner, pattern_end) {
                                self.sub_field_parts(inner, pattern_end)
                            } else {
                                None
                            };
                            parts.push(Part::ExtGlob { text: whole, operator: op, pattern: self.slice(inner, pattern_end), parts: sub });
                            lit_start = pos;
                        } else if bp {
                            lit.extend(eg);
                        }
                    }
                    continue;
                }
                if subscripts && state >= INDEX_BASE {
                    if let Some(close) = self.find_closing_bracket(pos, self.src_end) {
                        let span_end = close + 1;
                        state = scan_assignment_prefix(&self.src, pos, span_end, state);
                        last = self.at(close);
                        if bt {
                            text.extend_from_slice(slice(&self.src, pos, span_end));
                            if bp {
                                lit.extend_from_slice(slice(&self.src, pos, span_end));
                            }
                        }
                        pos = span_end;
                        continue;
                    }
                }
                break;
            }
            match ch {
                BACKSLASH => {
                    pos += 1;
                    if pos < len {
                        if self.at(pos) == NL {
                            pos += 1;
                            value_is_raw = false;
                        } else {
                            invalidate!();
                            quoted = true;
                            keyword_eligible = false;
                            value_is_raw = false;
                            last = self.at(pos);
                            if bt {
                                self.push_unit(&mut text, pos);
                                if bp {
                                    self.push_unit(&mut lit, pos);
                                }
                            }
                            pos += 1;
                        }
                    } else {
                        invalidate!();
                        quoted = true;
                        keyword_eligible = false;
                        last = BACKSLASH;
                        if bt {
                            text.push(92);
                            if bp {
                                lit.push(92);
                            }
                        }
                    }
                }
                SQUOTE => {
                    let from = pos;
                    invalidate!();
                    quoted = true;
                    keyword_eligible = false;
                    value_is_raw = false;
                    pos += 1;
                    let start = pos;
                    while pos < len && self.at(pos) != SQUOTE {
                        pos += 1;
                    }
                    if pos > start {
                        last = self.at(pos - 1);
                    }
                    let value = if bt { self.slice(start, pos) } else { U::new() };
                    if bt {
                        text.extend_from_slice(&value);
                    }
                    if pos < len {
                        pos += 1;
                    } else {
                        self.error("unterminated single quote", start.saturating_sub(1));
                    }
                    if bp {
                        flush(&mut parts, &mut lit, &self.src, lit_start, from);
                        parts.push(Part::SingleQuoted { value, text: self.slice(from, pos) });
                        lit_start = pos;
                    }
                }
                DQUOTE => {
                    let from = pos;
                    invalidate!();
                    quoted = true;
                    keyword_eligible = false;
                    value_is_raw = false;
                    pos += 1;
                    self.pos = pos;
                    let dq = self.read_double_quoted();
                    pos = self.pos;
                    if dq.end > from + 1 {
                        last = self.at(dq.end - 1);
                    }
                    if dq.has_expansions {
                        has_expansions = true;
                    }
                    if bt {
                        text.extend_from_slice(&dq.text);
                    }
                    if bp {
                        flush(&mut parts, &mut lit, &self.src, lit_start, from);
                        let inner = match dq.parts {
                            Some(p) => p,
                            None => vec![literal(dq.text, slice(&self.src, from + 1, dq.end))],
                        };
                        parts.push(Part::DoubleQuoted { text: self.slice(from, pos), parts: inner });
                        lit_start = pos;
                    }
                }
                DOLLAR => {
                    keyword_eligible = false;
                    let from = pos;
                    invalidate!();
                    self.pos = pos;
                    let r = self.read_dollar();
                    pos = self.pos;
                    if !r.is_raw {
                        value_is_raw = false;
                    }
                    if pos > from {
                        last = self.at(pos - 1);
                    }
                    if r.has_expansion {
                        has_expansions = true;
                    }
                    if bt {
                        text.extend_from_slice(&r.text);
                    }
                    if bp {
                        match r.part {
                            Some(part) => {
                                flush(&mut parts, &mut lit, &self.src, lit_start, from);
                                parts.push(part);
                                lit_start = pos;
                            }
                            None => lit.extend(r.text),
                        }
                    }
                }
                BACKTICK => {
                    keyword_eligible = false;
                    let from = pos;
                    invalidate!();
                    self.pos = pos;
                    let r = self.read_backtick();
                    pos = self.pos;
                    value_is_raw = false;
                    last = self.at(pos.saturating_sub(1));
                    has_expansions = true;
                    if bt {
                        text.extend_from_slice(&r.text);
                    }
                    if bp {
                        flush(&mut parts, &mut lit, &self.src, lit_start, from);
                        parts.extend(r.part);
                        lit_start = pos;
                    }
                }
                LBRACE => {
                    invalidate!();
                    if let Some(brace_end) = scan_brace_expansion(&self.src, pos, len) {
                        keyword_eligible = false;
                        last = self.at(brace_end - 1);
                        if bt {
                            let brace = self.slice(pos, brace_end);
                            text.extend_from_slice(&brace);
                            if bp {
                                flush(&mut parts, &mut lit, &self.src, lit_start, pos);
                                let sub = if has_embedded_word_structure(&self.src, pos + 1, brace_end - 1) {
                                    self.sub_field_parts(pos + 1, brace_end - 1)
                                } else {
                                    None
                                };
                                parts.push(Part::Brace { text: brace, parts: sub });
                                lit_start = brace_end;
                            }
                        }
                        pos = brace_end;
                        continue;
                    }
                    last = LBRACE;
                    if bt {
                        text.push(123);
                        if bp {
                            lit.push(123);
                        }
                    }
                    pos += 1;
                }
                _ => pos += 1,
            }
        }
        if bp && !lit.is_empty() {
            parts.push(literal(lit, slice(&self.src, lit_start, pos)));
        }
        self.pos = pos;
        let assignment = matched_assignment(state);
        WordScan {
            text,
            raw: value_is_raw,
            quoted,
            has_expansions,
            keyword_eligible,
            is_assignment: Some(assignment.is_some()),
            assignment_pos: assignment,
            parts: if bp { structured(parts) } else { None },
        }
    }

    /// The processed text and the parts of a span where nothing terminates a word.
    fn read_inner_word_text(&mut self) -> (U, Option<Vec<Part>>) {
        let len = self.src_end;
        let mut pos = self.pos;
        let mut text = U::new();
        let bp = self.build_parts;
        let mut parts: Vec<Part> = Vec::new();
        let mut lit = U::new();
        let mut lit_start = pos;
        while pos < len && !blown() {
            let ch = self.at(pos);
            if ch == BACKSLASH {
                pos += 1;
                if pos < len {
                    if self.at(pos) == NL {
                        pos += 1;
                    } else {
                        self.push_unit(&mut text, pos);
                        if bp {
                            self.push_unit(&mut lit, pos);
                        }
                        pos += 1;
                    }
                }
                continue;
            }
            if ch == SQUOTE {
                let from = pos;
                pos += 1;
                let start = pos;
                while pos < len && self.at(pos) != SQUOTE {
                    pos += 1;
                }
                let value = self.slice(start, pos);
                text.extend_from_slice(&value);
                if pos < len {
                    pos += 1;
                }
                if bp {
                    flush(&mut parts, &mut lit, &self.src, lit_start, from);
                    parts.push(Part::SingleQuoted { value, text: self.slice(from, pos) });
                    lit_start = pos;
                }
                continue;
            }
            if ch == DQUOTE {
                let from = pos;
                pos += 1;
                self.pos = pos;
                let dq = self.read_double_quoted();
                pos = self.pos;
                text.extend_from_slice(&dq.text);
                if bp {
                    flush(&mut parts, &mut lit, &self.src, lit_start, from);
                    let inner = match dq.parts {
                        Some(p) => p,
                        None => vec![literal(dq.text, slice(&self.src, from + 1, dq.end))],
                    };
                    parts.push(Part::DoubleQuoted { text: self.slice(from, pos), parts: inner });
                    lit_start = pos;
                }
                continue;
            }
            if ch == DOLLAR {
                let from = pos;
                self.pos = pos;
                let r = self.read_dollar();
                pos = self.pos;
                text.extend_from_slice(&r.text);
                if bp {
                    match r.part {
                        Some(part) => {
                            flush(&mut parts, &mut lit, &self.src, lit_start, from);
                            parts.push(part);
                            lit_start = pos;
                        }
                        None => lit.extend(r.text),
                    }
                }
                continue;
            }
            if ch == BACKTICK {
                let from = pos;
                self.pos = pos;
                let r = self.read_backtick();
                pos = self.pos;
                text.extend_from_slice(&r.text);
                if bp {
                    flush(&mut parts, &mut lit, &self.src, lit_start, from);
                    parts.extend(r.part);
                    lit_start = pos;
                }
                continue;
            }
            if (ch == LT || ch == GT) && pos + 1 < len && self.at(pos + 1) == LPAREN {
                let from = pos;
                self.pos = pos + 2;
                let inner = self.extract_balanced();
                pos = self.pos;
                let raw = self.slice(from, pos);
                text.extend_from_slice(&raw);
                if bp {
                    flush(&mut parts, &mut lit, &self.src, lit_start, from);
                    parts.push(Part::Process(Box::new(self.substitution(raw, ch as u16, inner, Some(from + 2)))));
                    lit_start = pos;
                }
                continue;
            }
            self.push_unit(&mut text, pos);
            if bp {
                self.push_unit(&mut lit, pos);
            }
            pos += 1;
        }
        if bp && !lit.is_empty() {
            parts.push(literal(lit, slice(&self.src, lit_start, pos)));
        }
        self.pos = pos;
        (text, if bp { structured(parts) } else { None })
    }

    /// The word over `[start, end)`: its parts are set now or never.
    fn sub_field(&mut self, start: usize, end: usize) -> Word {
        if start >= end {
            return Word::fixed(U::new(), start, start, None);
        }
        let frame = enter();
        if self.nesting >= MAX_SYNTAX_NESTING || frame.is_none() {
            return Word::fixed(self.slice(start, end), start, end, None);
        }
        self.nesting += 1;
        let saved = (self.src_end, self.pos);
        self.src_end = end;
        self.pos = start;
        let (_, parts) = self.read_inner_word_text();
        let word = Word::fixed(self.slice(start, end), start, end, if self.build_parts { parts.map(Rc::new) } else { None });
        self.src_end = saved.0;
        self.pos = saved.1;
        self.nesting -= 1;
        word
    }

    fn sub_field_parts(&mut self, start: usize, end: usize) -> Option<Rc<Vec<Part>>> {
        let word = self.sub_field(start, end);
        word.parts().map(|p| Rc::new(p.to_vec()))
    }

    fn skip_sq(&mut self) {
        while self.pos < self.src_end && self.at(self.pos) != SQUOTE {
            self.pos += 1;
        }
        if self.pos < self.src_end {
            self.pos += 1;
        }
    }

    fn skip_ansi_c(&mut self) {
        let quote = self.pos.saturating_sub(1);
        let (_, end, closed) = ansi_c::decode(&self.src, self.pos, self.src_end);
        self.pos = end;
        if !closed {
            self.error("unterminated ANSI-C quote", quote);
        }
    }

    fn skip_dq(&mut self) {
        let Some(_frame) = enter() else {
            self.pos = self.src_end;
            return;
        };
        let len = self.src_end;
        while self.pos < len {
            let ch = self.at(self.pos);
            if ch == DQUOTE {
                self.pos += 1;
                return;
            }
            if ch == BACKSLASH {
                self.pos += 2;
                continue;
            }
            if ch == DOLLAR && self.pos + 1 < len {
                let next = self.at(self.pos + 1);
                if next == LPAREN {
                    let from = self.pos;
                    self.pos += 2;
                    self.extract_balanced();
                    if self.unbalanced {
                        self.error("unterminated command substitution", from);
                    }
                    continue;
                }
                if next == LBRACE {
                    self.pos += 2;
                    let mut depth = 1u32;
                    while self.pos < len && depth > 0 {
                        let c = self.at(self.pos);
                        if c == RBRACE {
                            depth -= 1;
                            if depth == 0 {
                                self.pos += 1;
                                break;
                            }
                        } else if c == LBRACE && self.pos > 0 && self.at(self.pos - 1) == DOLLAR {
                            depth += 1;
                        } else if c == BACKSLASH {
                            self.pos += 1;
                        } else if c == SQUOTE {
                            self.pos += 1;
                            self.skip_sq();
                            continue;
                        } else if c == DQUOTE {
                            self.pos += 1;
                            self.skip_dq();
                            continue;
                        }
                        self.pos += 1;
                    }
                    continue;
                }
            }
            if ch == BACKTICK {
                self.pos += 1;
                while self.pos < len && self.at(self.pos) != BACKTICK {
                    if self.at(self.pos) == BACKSLASH {
                        self.pos += 1;
                    }
                    self.pos += 1;
                }
                if self.pos < len {
                    self.pos += 1;
                }
                continue;
            }
            self.pos += 1;
        }
    }

    pub fn skip_spaces_and_tabs(&mut self) {
        while self.pos < self.src_end {
            let ch = self.at(self.pos);
            if ch == SPACE || ch == TAB {
                self.pos += 1;
            } else if ch == BACKSLASH && self.pos + 1 < self.src_end && self.at(self.pos + 1) == NL {
                self.pos += 2;
            } else {
                break;
            }
        }
    }

    fn read_double_quoted(&mut self) -> Quoted {
        let len = self.src_end;
        let Some(_frame) = enter() else {
            self.pos = len;
            return Quoted { text: U::new(), has_expansions: false, parts: None, end: len };
        };
        let content = self.pos;
        let mut has_expansions = false;
        let bp = self.build_parts;
        let bt = self.building();
        if !bp {
            let mut p = self.pos;
            while p < len {
                let c = self.at(p);
                if c == DQUOTE {
                    let text = if bt { self.slice(content, p) } else { U::new() };
                    self.pos = p + 1;
                    return Quoted { text, has_expansions: false, parts: None, end: p };
                }
                if matches!(c, DOLLAR | BACKTICK | BACKSLASH) {
                    break;
                }
                p += 1;
            }
        }
        let mut text = U::new();
        let mut parts: Option<Vec<Part>> = None;
        let mut lit = U::new();
        let mut lit_start = if bp { self.pos } else { 0 };
        while self.pos < len && self.at(self.pos) != DQUOTE && !blown() {
            let run = self.pos;
            while self.pos < len && !matches!(self.at(self.pos), DQUOTE | BACKSLASH | DOLLAR | BACKTICK) {
                self.pos += 1;
            }
            if bt && self.pos > run {
                text.extend_from_slice(slice(&self.src, run, self.pos));
                if bp {
                    lit.extend_from_slice(slice(&self.src, run, self.pos));
                }
            }
            if self.pos >= len || self.at(self.pos) == DQUOTE {
                break;
            }
            let ch = self.at(self.pos);
            if ch == BACKSLASH {
                self.pos += 1;
                if self.pos < len {
                    let next = self.at(self.pos);
                    if next == NL {
                        self.pos += 1;
                        continue;
                    }
                    if bt {
                        if !matches!(next, DOLLAR | BACKTICK | DQUOTE | BACKSLASH) {
                            text.push(92);
                            if bp {
                                lit.push(92);
                            }
                        }
                        self.push_unit(&mut text, self.pos);
                        if bp {
                            self.push_unit(&mut lit, self.pos);
                        }
                    }
                    self.pos += 1;
                }
                continue;
            }
            if ch == DOLLAR {
                let after = if self.pos + 1 < len { self.at(self.pos + 1) } else { 0 };
                if after == DQUOTE || after == SQUOTE {
                    if bt {
                        text.push(36);
                        if bp {
                            lit.push(36);
                        }
                    }
                    self.pos += 1;
                    continue;
                }
                let from = self.pos;
                let r = self.read_dollar();
                if bt {
                    text.extend_from_slice(&r.text);
                }
                if r.has_expansion {
                    has_expansions = true;
                }
                if bp {
                    match r.part {
                        Some(part @ (Part::Literal { .. } | Part::Simple { .. } | Part::Param(_) | Part::Command(_) | Part::Arithmetic { .. })) => {
                            let list = parts.get_or_insert_with(Vec::new);
                            flush(list, &mut lit, &self.src, lit_start, from);
                            list.push(part);
                            lit_start = self.pos;
                        }
                        _ => lit.extend(r.text),
                    }
                }
                continue;
            }
            // A backtick.
            let from = self.pos;
            let r = self.read_backtick();
            if bt {
                text.extend_from_slice(&r.text);
            }
            has_expansions = true;
            if bp {
                if let Some(part) = r.part {
                    let list = parts.get_or_insert_with(Vec::new);
                    flush(list, &mut lit, &self.src, lit_start, from);
                    list.push(part);
                    lit_start = self.pos;
                }
            }
        }
        if bp {
            if let Some(list) = parts.as_mut() {
                flush(list, &mut lit, &self.src, lit_start, self.pos);
            }
        }
        let end = self.pos;
        if self.pos < len {
            self.pos += 1;
        } else {
            self.error("unterminated double quote", content.saturating_sub(1));
        }
        Quoted { text, has_expansions, parts, end }
    }

    fn read_dollar(&mut self) -> Expansion {
        let r = self.read_dollar_construct();
        self.result = (r.text.clone(), r.is_raw, r.has_expansion);
        r
    }

    fn read_dollar_construct(&mut self) -> Expansion {
        let dollar = self.pos;
        self.pos += 1;
        let len = self.src_end;
        let bt = self.building();
        let plain = |text: U, is_raw: bool| Expansion { text, is_raw, has_expansion: false, part: None };
        let Some(_frame) = enter() else {
            self.pos = len.max(self.pos);
            return plain(U::new(), true);
        };
        if self.pos >= len {
            return plain(u("$"), true);
        }
        let ch = self.at(self.pos);
        if ch == LPAREN {
            if self.pos + 1 < len && self.at(self.pos + 1) == LPAREN {
                let saved = (self.pos, self.errors.len());
                let r = self.read_arithmetic_expansion();
                if let Some(r) = r {
                    return r;
                }
                self.errors.truncate(saved.1);
                self.pos = saved.0;
            }
            return self.read_command_substitution();
        }
        if ch == LBRACE {
            let after = if self.pos + 1 < len { self.at(self.pos + 1) } else { 0 };
            if matches!(after, SPACE | TAB | NL) {
                return self.read_brace_substitution(1);
            }
            if after == PIPE {
                return self.read_brace_substitution(2);
            }
            return self.read_parameter_expansion();
        }
        if ch == SQUOTE {
            self.pos += 1;
            let mut r = plain(U::new(), false);
            if bt {
                let quote = self.pos - 1;
                let (value, end, closed) = ansi_c::decode(&self.src, self.pos, self.src_end);
                self.pos = end;
                if !closed {
                    self.error("unterminated ANSI-C quote", quote);
                }
                if self.build_parts {
                    r.part = Some(Part::AnsiC { text: self.slice(dollar, self.pos), value: value.clone() });
                }
                r.text = value;
            } else {
                self.skip_ansi_c();
            }
            return r;
        }
        if ch == DQUOTE {
            self.pos += 1;
            let dq = self.read_double_quoted();
            let part = self.build_parts.then(|| {
                let inner = match dq.parts {
                    Some(p) => p,
                    None => vec![literal(dq.text.clone(), slice(&self.src, dollar + 2, dq.end))],
                };
                Part::Locale { text: self.slice(dollar, self.pos), parts: inner }
            });
            return Expansion { text: dq.text, is_raw: false, has_expansion: dq.has_expansions, part };
        }
        if matches!(ch, AT | STAR | HASH | QUESTION | DASH | DOLLAR | BANG) || digit(ch) {
            self.pos += 1;
            let text = if bt { self.slice(self.pos - 2, self.pos) } else { U::new() };
            let part = self.build_parts.then(|| Part::Simple { text: text.clone() });
            return Expansion { text, is_raw: true, has_expansion: false, part };
        }
        if id_start(ch) {
            let name = self.pos - 1;
            while self.pos < len && id_char(self.at(self.pos)) {
                self.pos += 1;
            }
            let text = if bt { self.slice(name, self.pos) } else { U::new() };
            let part = self.build_parts.then(|| Part::Simple { text: text.clone() });
            return Expansion { text, is_raw: true, has_expansion: false, part };
        }
        if ch == LBRACKET {
            if let Some(close) = self.find_closing_delimiter(self.pos + 1, self.src_end, RBRACKET, false, false) {
                let body_start = self.pos + 1;
                let body = self.slice(body_start, close);
                self.pos = close + 1;
                let text = if bt { self.slice(dollar, self.pos) } else { U::new() };
                self.result = (text.clone(), true, false);
                let part = if self.build_parts {
                    Some(Part::Arithmetic { text, expression: self.build_arithmetic(&body, body_start) })
                } else {
                    None
                };
                return self.clobbered(part);
            }
        }
        plain(u("$"), true)
    }

    /// Leaves `pos` past the `))`, or sets `not_arithmetic`. Returns the body.
    fn scan_arithmetic_body(&mut self) -> U {
        self.not_arithmetic = false;
        self.pos += 2;
        let mut depth = 1u32;
        let mut paren_depth = 0u32;
        let mut parent_paren_depth = 0u32;
        let mut paren_depths: Vec<u32> = Vec::new();
        let mut expansions = 0u32;
        let mut reported = false;
        let len = self.src_end;
        let start = self.pos;
        while self.pos < len && depth > 0 && !blown() {
            let c = self.at(self.pos);
            if c == BACKSLASH {
                self.pos += 2;
            } else if c == SQUOTE {
                self.pos += 1;
                self.skip_sq();
            } else if c == DQUOTE {
                self.pos += 1;
                self.skip_dq();
            } else if c == BACKTICK {
                self.pos += 1;
                while self.pos < len && self.at(self.pos) != BACKTICK {
                    if self.at(self.pos) == BACKSLASH {
                        self.pos += 1;
                    }
                    self.pos += 1;
                }
                if self.pos < len {
                    self.pos += 1;
                }
            } else if c == DOLLAR && self.pos + 2 < len && self.at(self.pos + 1) == LPAREN && self.at(self.pos + 2) != LPAREN {
                let dollar = self.pos;
                self.pos += 2;
                self.extract_balanced();
                if self.unbalanced {
                    self.error("unterminated command substitution", dollar);
                }
            } else if c == DOLLAR && self.pos + 1 < len && self.at(self.pos + 1) == LBRACE {
                self.pos = self.find_closing_brace(self.pos + 2, len).map_or(len, |c| c + 1);
            } else if (c == LT || c == GT) && self.pos + 1 < len && self.at(self.pos + 1) == LPAREN {
                self.pos += 2;
                self.extract_balanced();
            } else if c == LPAREN {
                if self.at(self.pos.wrapping_sub(1)) == DOLLAR && self.at(self.pos + 1) == LPAREN {
                    if depth == 1 {
                        parent_paren_depth = paren_depth;
                    } else {
                        paren_depths.push(paren_depth);
                    }
                    depth += 1;
                    paren_depth = 0;
                    expansions += 1;
                    if expansions + self.nesting >= MAX_SYNTAX_NESTING && !reported {
                        self.error("maximum arithmetic expansion nesting depth exceeded", self.pos - 1);
                        reported = true;
                    }
                    self.pos += 2;
                } else {
                    paren_depth += 1;
                    self.pos += 1;
                }
            } else if c == RPAREN && paren_depth > 0 {
                paren_depth -= 1;
                self.pos += 1;
            } else if c == RPAREN && self.pos + 1 < len && self.at(self.pos + 1) == RPAREN {
                depth -= 1;
                if depth == 0 {
                    self.pos += 2;
                    break;
                }
                paren_depth = if depth == 1 { parent_paren_depth } else { paren_depths.pop().unwrap_or(0) };
                self.pos += 2;
            } else if c == RPAREN && depth == 1 {
                self.not_arithmetic = true;
                return U::new();
            } else {
                self.pos += 1;
            }
        }
        if self.building() {
            self.slice(start, self.pos.saturating_sub(2))
        } else {
            U::new()
        }
    }

    /// The original assigns its result fields before building the part, and the
    /// words read while building assign them again: the last one wins.
    fn clobbered(&mut self, part: Option<Part>) -> Expansion {
        let (text, is_raw, has_expansion) = self.result.clone();
        Expansion { text, is_raw, has_expansion, part }
    }

    fn read_arithmetic_expansion(&mut self) -> Option<Expansion> {
        let body_start = self.pos + 2;
        let body = self.scan_arithmetic_body();
        if self.not_arithmetic {
            return None;
        }
        let mut text = U::new();
        if self.building() {
            text = u("$((");
            text.extend_from_slice(&body);
            text.extend(u("))"));
        }
        self.result = (text.clone(), true, false);
        let part = if self.build_parts {
            Some(Part::Arithmetic { text, expression: self.build_arithmetic(&body, body_start) })
        } else {
            None
        };
        // Building may have scanned another `$((` and left its verdict.
        (!self.not_arithmetic).then(|| self.clobbered(part))
    }

    fn build_arithmetic(&mut self, body: &[u16], body_start: usize) -> Option<Rc<Arith>> {
        if !has_embedded_word_structure(&self.src, body_start, body_start + body.len()) {
            return arith::parse(body, body_start, None).map(|p| Rc::new(p.arith));
        }
        let parsed = arith::parse(body, body_start, Some(self))?;
        let mut tree = parsed.arith;
        for id in parsed.commands {
            let depth = self.nesting + 1;
            let src = self.src.clone();
            if let Some(node) = tree.nodes.get_mut(id) {
                let pos = node.pos;
                if let super::ArithKind::Command { sub } = &mut node.kind {
                    // `inner` is the text without `$(` and `)`, parsed from where it sits.
                    let inner = sub.text.len().saturating_sub(3);
                    let region = if depth > MAX_SYNTAX_NESTING + 1 {
                        Region::Unresolved
                    } else {
                        Region::Window { src, start: pos + 2, end: pos + 2 + inner, depth }
                    };
                    **sub = Sub::new(std::mem::take(&mut sub.text), 0, region);
                }
            }
        }
        for id in parsed.words {
            let Some((pos, end)) = tree.nodes.get(id).map(|n| (n.pos, n.end)) else { continue };
            let found = self.sub_field_parts(pos, end);
            if let Some(node) = tree.nodes.get_mut(id) {
                if let super::ArithKind::Word { parts, .. } = &mut node.kind {
                    *parts = found;
                }
            }
        }
        Some(Rc::new(tree))
    }

    fn read_arithmetic_command(&mut self, out: &mut Tok, start: usize) {
        let saved = self.build_value;
        self.build_value = true;
        let body = self.scan_arithmetic_body();
        self.build_value = saved;
        out.set(Token::ArithCmd, Some(body), start, self.pos, false);
    }

    fn read_command_substitution(&mut self) -> Expansion {
        let dollar = self.pos - 1;
        self.pos += 1;
        let inner = self.extract_balanced();
        if self.unbalanced {
            self.error("unterminated command substitution", dollar);
        }
        let text = if self.building() { self.slice(dollar, self.pos) } else { U::new() };
        let part = if self.build_parts {
            Some(Part::Command(Box::new(self.substitution(text.clone(), 0, inner, Some(dollar + 2)))))
        } else {
            None
        };
        Expansion { text, is_raw: true, has_expansion: true, part }
    }

    fn read_brace_substitution(&mut self, skip: usize) -> Expansion {
        let dollar = self.pos - 1;
        self.pos += skip;
        let len = self.src_end;
        let mut depth = 1u32;
        let start = self.pos;
        while self.pos < len {
            let c = self.at(self.pos);
            if c == LBRACE {
                depth += 1;
            } else if c == RBRACE {
                depth -= 1;
                if depth == 0 {
                    self.pos += 1;
                    break;
                }
            } else if c == SQUOTE {
                self.pos += 1;
                self.skip_sq();
                continue;
            } else if c == DQUOTE {
                self.pos += 1;
                self.skip_dq();
                continue;
            } else if c == BACKSLASH {
                self.pos += 1;
            }
            self.pos += 1;
        }
        let mut text = U::new();
        let mut part = None;
        if self.building() {
            let raw = self.slice(start, self.pos.saturating_sub(1));
            text = self.slice(dollar, self.pos);
            if self.build_parts {
                let lead = raw.iter().position(|&c| !super::js_space(c)).unwrap_or(raw.len());
                let inner = trim(&raw).to_vec();
                part = Some(Part::Command(Box::new(self.substitution(text.clone(), 0, inner, Some(start + lead)))));
            }
        }
        Expansion { text, is_raw: true, has_expansion: true, part }
    }

    fn read_backtick(&mut self) -> Expansion {
        let r = self.read_backtick_construct();
        self.result = (r.text.clone(), r.is_raw, r.has_expansion);
        r
    }

    fn read_backtick_construct(&mut self) -> Expansion {
        self.pos += 1;
        let len = self.src_end;
        let start = self.pos;
        if !self.building() {
            while self.pos < len && self.at(self.pos) != BACKTICK {
                if self.at(self.pos) == BACKSLASH && self.pos + 1 < len {
                    self.pos += 1;
                }
                self.pos += 1;
            }
            if self.pos < len {
                self.pos += 1;
            } else {
                self.error("unterminated backtick", start - 1);
            }
            return Expansion { text: U::new(), is_raw: false, has_expansion: true, part: None };
        }
        let mut escapes = false;
        while self.pos < len && self.at(self.pos) != BACKTICK {
            if self.at(self.pos) == BACKSLASH {
                escapes = true;
                break;
            }
            self.pos += 1;
        }
        let mut inner = self.slice(start, self.pos);
        if escapes {
            while self.pos < len && self.at(self.pos) != BACKTICK {
                if self.at(self.pos) == BACKSLASH {
                    self.pos += 1;
                    if self.pos < len {
                        if !matches!(self.at(self.pos), DOLLAR | BACKTICK | BACKSLASH) {
                            inner.push(92);
                        }
                        self.push_unit(&mut inner, self.pos);
                        self.pos += 1;
                    }
                } else {
                    let run = self.pos;
                    while self.pos < len && !matches!(self.at(self.pos), BACKTICK | BACKSLASH) {
                        self.pos += 1;
                    }
                    inner.extend_from_slice(slice(&self.src, run, self.pos));
                }
            }
        }
        if self.pos < len {
            self.pos += 1;
        } else {
            self.error("unterminated backtick", start - 1);
        }
        // Raw source including the backticks.
        let text = self.slice(start - 1, self.pos);
        let part = if self.build_parts {
            let at = (!escapes).then_some(start);
            Some(Part::Command(Box::new(self.substitution(text, 0, inner.clone(), at))))
        } else {
            None
        };
        Expansion { text: inner, is_raw: false, has_expansion: true, part }
    }

    fn read_parameter_expansion(&mut self) -> Expansion {
        let len = self.src_end;
        let start = self.pos;
        self.pos += 1;
        let mut depth = 1u32;
        let mut reported = false;
        while self.pos < len && depth > 0 {
            let ch = self.at(self.pos);
            if ch == DOLLAR {
                let next = if self.pos + 1 < len { self.at(self.pos + 1) } else { 0 };
                if next == LBRACE {
                    depth += 1;
                    if self.nesting + depth > MAX_SYNTAX_NESTING && !reported {
                        self.error("maximum parameter expansion nesting depth exceeded", self.pos);
                        reported = true;
                    }
                    self.pos += 2;
                    continue;
                }
                if next == DOLLAR {
                    self.pos += 2;
                    continue;
                }
                if next == LPAREN {
                    let dollar = self.pos;
                    self.pos += 2;
                    self.extract_balanced();
                    if self.unbalanced {
                        self.error("unterminated command substitution", dollar);
                    }
                    continue;
                }
            } else if ch == BACKTICK {
                self.pos += 1;
                while self.pos < len && self.at(self.pos) != BACKTICK {
                    if self.at(self.pos) == BACKSLASH {
                        self.pos += 1;
                    }
                    self.pos += 1;
                }
                if self.pos < len {
                    self.pos += 1;
                }
                continue;
            } else if ch == RBRACE {
                depth -= 1;
                if depth == 0 {
                    self.pos += 1;
                    break;
                }
            } else if ch == BACKSLASH {
                self.pos += 1;
            } else if ch == SQUOTE {
                self.pos += 1;
                if self.pos > start + 1 && self.at(self.pos - 2) == DOLLAR {
                    self.skip_ansi_c();
                } else {
                    self.skip_sq();
                }
                continue;
            } else if ch == DQUOTE {
                self.pos += 1;
                self.skip_dq();
                continue;
            }
            self.pos += 1;
        }
        let closed = depth == 0;
        if !closed {
            self.error("unterminated parameter expansion", start - 1);
        }
        let text = if self.building() { self.slice(start - 1, self.pos) } else { U::new() };
        self.result = (text.clone(), true, false);
        let part = if self.build_parts {
            let end = if closed { self.pos.saturating_sub(1) } else { self.pos };
            let inner = self.slice(start + 1, end);
            Some(Part::Param(Box::new(self.parse_param_inner(text, &inner, start + 1))))
        } else {
            None
        };
        self.clobbered(part)
    }

    fn closing_in(&mut self, inner: &[u16], base: usize, from: usize) -> Option<usize> {
        self.find_closing_bracket(base + from, base + inner.len()).map(|c| c.saturating_sub(base))
    }

    fn parse_param_inner(&mut self, text: U, inner: &[u16], base: usize) -> Param {
        let mut result = Param { text, ..Param::default() };
        let len = inner.len();
        if len == 0 {
            return result;
        }
        let at = |i: usize| unit(inner, i);
        let part = |a: usize, b: usize| slice(inner, a, b).to_vec();
        macro_rules! sub {
            ($a:expr, $b:expr) => {
                self.sub_field(base + $a, base + $b)
            };
        }
        let mut i = 0;
        if at(0) == BANG {
            result.indirect = true;
            i = 1;
        }
        if !result.indirect && at(0) == HASH {
            if len == 1 {
                result.parameter = u("#");
                return result;
            }
            if at(1) == HASH {
                result.parameter = u("#");
                i = 1;
            } else {
                let name_end = scan_param_name(inner, 1);
                if name_end > 1 {
                    let mut end = name_end;
                    if end < len && at(end) == LBRACKET {
                        if let Some(close) = self.closing_in(inner, base, end + 1) {
                            end = close + 1;
                        }
                    }
                    if end >= len {
                        result.length = true;
                        result.parameter = part(1, name_end);
                        if name_end < len && at(name_end) == LBRACKET {
                            if let Some(close) = self.closing_in(inner, base, name_end + 1) {
                                result.index = Some(part(name_end + 1, close));
                                result.index_parts = sub!(name_end + 1, close).parts().map(|p| Rc::new(p.to_vec()));
                            }
                        }
                        return result;
                    }
                }
                result.parameter = u("#");
                i = 1;
            }
        }
        if result.parameter.is_empty() {
            let from = i;
            i = scan_param_name(inner, i);
            result.parameter = part(from, i);
        }
        if i < len && at(i) == LBRACKET {
            if let Some(close) = self.closing_in(inner, base, i + 1) {
                result.index = Some(part(i + 1, close));
                result.index_parts = sub!(i + 1, close).parts().map(|p| Rc::new(p.to_vec()));
                i = close + 1;
            }
        }
        if i >= len {
            return result;
        }
        let op = at(i);
        if op == COLON {
            if i + 1 < len && matches!(at(i + 1), DASH | EQ | PLUS | QUESTION) {
                result.operator = Some(part(i, i + 2));
                result.operand = Some(sub!(i + 2, len));
                return result;
            }
            i += 1;
            result.slice = Some(match find_unnested(slice(inner, i, len), COLON) {
                None => (sub!(i, len), None),
                Some(colon) => {
                    let offset = sub!(i, i + colon);
                    (offset, Some(sub!(i + colon + 1, len)))
                }
            });
            return result;
        }
        if matches!(op, DASH | EQ | PLUS | QUESTION) {
            result.operator = Some(part(i, i + 1));
            result.operand = Some(sub!(i + 1, len));
            return result;
        }
        if op == HASH || op == PERCENT {
            let take = if i + 1 < len && at(i + 1) == op { 2 } else { 1 };
            result.operator = Some(part(i, i + take));
            result.operand = Some(sub!(i + take, len));
            return result;
        }
        if op == SLASH {
            i += 1;
            let mut operator = u("/");
            if i < len && matches!(at(i), SLASH | HASH | PERCENT) {
                operator.push(at(i) as u16);
                i += 1;
            }
            result.operator = Some(operator);
            result.replace = Some(match find_unnested(slice(inner, i, len), SLASH) {
                None => (sub!(i, len), Word::fixed(U::new(), base + len, base + len, None)),
                Some(sep) => {
                    let pattern = sub!(i, i + sep);
                    (pattern, sub!(i + sep + 1, len))
                }
            });
            return result;
        }
        if op == CARET || op == COMMA {
            let take = if i + 1 < len && at(i + 1) == op { 2 } else { 1 };
            result.operator = Some(vec![op as u16; take]);
            if i + take < len {
                result.operand = Some(sub!(i + take, len));
            }
            return result;
        }
        if op == AT {
            result.operator = Some(u("@"));
            result.operand = Some(sub!(i + 1, len));
            return result;
        }
        result.operator = Some(part(i, len));
        result
    }

    fn extract_balanced(&mut self) -> U {
        let len = self.src_end;
        let Some(_frame) = enter() else {
            self.pos = len;
            self.unbalanced = true;
            return U::new();
        };
        let bt = self.building();
        let mut depth = 1u32;
        let start = self.pos;
        self.unbalanced = false;
        macro_rules! inner {
            () => {
                if bt {
                    self.slice(start, self.pos)
                } else {
                    U::new()
                }
            };
        }
        while self.pos < len {
            let c = self.at(self.pos);
            let boundary = self.pos == start || metachar(self.at(self.pos.wrapping_sub(1)));
            if c == RPAREN {
                let result = inner!();
                self.pos += 1;
                return result;
            } else if matches!(c, LPAREN | BACKSLASH | SQUOTE | DQUOTE | BACKTICK)
                || (c == LT && self.pos + 1 < len && self.at(self.pos + 1) == LT)
                || (c == HASH && boundary)
                || (c == 99
                    && boundary
                    && self.pos + 3 < len
                    && self.at(self.pos + 1) == 97
                    && self.at(self.pos + 2) == 115
                    && self.at(self.pos + 3) == 101
                    && (self.pos + 4 >= len || metachar(self.at(self.pos + 4))))
            {
                break;
            } else {
                self.pos += 1;
            }
        }
        let mut case_depth = 0u32;
        let mut case_parens = 0u32;
        let mut pending: Vec<HereDoc> = Vec::new();
        let mut arith_base: i64 = -1;
        let arith_extent = start >= 2 && self.at(start) == LPAREN && self.at(start - 1) == LPAREN && self.at(start - 2) == DOLLAR;
        let mut substitutions = 0u32;
        let mut reported = false;
        while self.pos < len && depth > 0 && !blown() {
            let ch = self.at(self.pos);
            if ch == LPAREN {
                if arith_base < 0 && self.pos + 1 < len && self.at(self.pos + 1) == LPAREN {
                    arith_base = depth as i64;
                }
                if self.at(self.pos.wrapping_sub(1)) == DOLLAR {
                    substitutions += 1;
                    if substitutions + self.nesting >= MAX_SYNTAX_NESTING && !reported {
                        self.error("maximum command substitution nesting depth exceeded", self.pos - 1);
                        reported = true;
                    }
                }
                depth += 1;
                if case_depth > 0 {
                    case_parens += 1;
                }
                self.pos += 1;
            } else if ch == RPAREN {
                if case_depth > 0 && case_parens == 0 {
                    self.pos += 1;
                } else {
                    if case_depth > 0 {
                        case_parens -= 1;
                    }
                    depth -= 1;
                    if depth == 0 {
                        let result = inner!();
                        self.pos += 1;
                        return result;
                    }
                    if (depth as i64) <= arith_base {
                        arith_base = -1;
                    }
                    self.pos += 1;
                }
            } else if ch == BACKSLASH {
                self.pos += 1;
                if self.pos < len {
                    self.pos += 1;
                }
            } else if ch == SQUOTE {
                self.pos += 1;
                self.skip_sq();
            } else if ch == DQUOTE {
                self.pos += 1;
                self.skip_dq();
            } else if ch == BACKTICK {
                self.pos += 1;
                while self.pos < len && self.at(self.pos) != BACKTICK {
                    if self.at(self.pos) == BACKSLASH {
                        self.pos += 1;
                    }
                    if self.pos < len {
                        self.pos += 1;
                    }
                }
                if self.pos < len {
                    self.pos += 1;
                }
            } else if ch == LT && arith_base < 0 && self.pos + 1 < len && self.at(self.pos + 1) == LT {
                if self.pos + 2 < len && self.at(self.pos + 2) == LT {
                    self.pos += 3;
                } else {
                    self.pos += 2;
                    let strip = self.pos < len && self.at(self.pos) == DASH;
                    if strip {
                        self.pos += 1;
                    }
                    self.skip_spaces_and_tabs();
                    self.read_heredoc_delimiter();
                    if !self.here_delimiter.is_empty() || self.here_quoted {
                        pending.push(HereDoc { delimiter: self.here_delimiter.clone(), strip, quoted: self.here_quoted, target: None });
                    }
                }
            } else if ch == NL && !pending.is_empty() {
                self.pos += 1;
                for hd in std::mem::take(&mut pending) {
                    self.skip_heredoc_body(&hd.delimiter, hd.strip, true, hd.quoted);
                }
            } else if ch == HASH && arith_base < 0 && !arith_extent && opens_comment(&self.src, self.pos, start) {
                while self.pos < len && self.at(self.pos) != NL {
                    self.pos += 1;
                }
            } else {
                let word = self.pos;
                while self.pos < len && !special(self.at(self.pos)) {
                    self.pos += 1;
                }
                if self.pos > word {
                    if self.pos - word == 4 && (word == start || (word > start && metachar(self.at(word - 1)))) {
                        let w = slice(&self.src, word, self.pos);
                        if w == [99, 97, 115, 101] {
                            case_depth += 1;
                        } else if w == [101, 115, 97, 99] && case_depth > 0 {
                            case_depth -= 1;
                            if case_depth == 0 {
                                case_parens = 0;
                            }
                        }
                    }
                } else {
                    self.pos += 1;
                }
            }
        }
        self.unbalanced = true;
        inner!()
    }
}

fn scan_param_name(s: &[u16], start: usize) -> usize {
    let mut i = start;
    if i >= s.len() {
        return i;
    }
    let c = unit(s, i);
    if matches!(c, AT | STAR | HASH | QUESTION | DASH | DOLLAR | BANG) {
        return i + 1;
    }
    if digit(c) {
        while i < s.len() && digit(unit(s, i)) {
            i += 1;
        }
        return i;
    }
    if id_start(c) {
        i += 1;
        while i < s.len() && id_char(unit(s, i)) {
            i += 1;
        }
    }
    i
}
