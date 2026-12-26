//! Port of `unbash/dist/arithmetic.js`. The tree goes in an arena.

use super::lexer::Lexer;
use super::{enter, slice, u, Arith, ArithKind, ArithNode, Region, Sub, U};

pub struct Parsed {
    pub arith: Arith,
    /// Nodes of `$(…)` atoms still to resolve.
    pub commands: Vec<usize>,
    /// Word nodes whose parts are still to read.
    pub words: Vec<usize>,
}

struct Parser<'a, 'l> {
    src: &'a [u16],
    offset: usize,
    pos: usize,
    nodes: Vec<ArithNode>,
    commands: Vec<usize>,
    words: Vec<usize>,
    /// The collector of the original: present when the body holds anything to expand.
    lexer: Option<&'l mut Lexer>,
}

fn precedence(op: &str) -> i32 {
    match op {
        "," => 1,
        "=" | "+=" | "-=" | "*=" | "/=" | "%=" | "<<=" | ">>=" | "&=" | "|=" | "^=" => 2,
        "||" => 4,
        "&&" => 5,
        "|" => 6,
        "^" => 7,
        "&" => 8,
        "==" | "!=" => 9,
        "<" | "<=" | ">" | ">=" => 10,
        "<<" | ">>" => 11,
        "+" | "-" => 12,
        "*" | "/" | "%" => 13,
        "**" => 14,
        _ => -1,
    }
}

impl Parser<'_, '_> {
    fn at(&self, i: usize) -> u8 {
        self.src.get(i).map_or(0, |&c| if c < 128 { c as u8 } else { 0x80 })
    }

    fn len(&self) -> usize {
        self.src.len()
    }

    fn push(&mut self, pos: usize, end: usize, kind: ArithKind) -> usize {
        self.nodes.push(ArithNode { pos, end, kind });
        self.nodes.len() - 1
    }

    fn pos_of(&self, id: usize) -> usize {
        self.nodes.get(id).map_or(0, |n| n.pos)
    }

    fn end_of(&self, id: usize) -> usize {
        self.nodes.get(id).map_or(0, |n| n.end)
    }

    fn word(&mut self, start: usize, end: usize, embedded: bool) -> usize {
        let value: U = slice(self.src, start, end).to_vec();
        let id = self.push(start + self.offset, end + self.offset, ArithKind::Word { value, parts: None });
        if embedded && self.lexer.is_some() {
            self.words.push(id);
        }
        id
    }

    fn skip_ws(&mut self) {
        while matches!(self.at(self.pos), b' ' | b'\t' | b'\n') && self.pos < self.len() {
            self.pos += 1;
        }
    }

    fn binary_operator(&mut self) -> Option<&'static str> {
        if self.pos >= self.len() {
            return None;
        }
        let c = self.at(self.pos);
        let nc = self.at(self.pos + 1);
        let nnc = self.at(self.pos + 2);
        let op: &'static str = match c {
            b',' => ",",
            b'=' => if nc == b'=' { "==" } else { "=" },
            b'!' => if nc == b'=' { "!=" } else { return None },
            b'<' => match (nc, nnc) {
                (b'<', b'=') => "<<=",
                (b'<', _) => "<<",
                (b'=', _) => "<=",
                _ => "<",
            },
            b'>' => match (nc, nnc) {
                (b'>', b'=') => ">>=",
                (b'>', _) => ">>",
                (b'=', _) => ">=",
                _ => ">",
            },
            b'+' => match nc {
                b'=' => "+=",
                b'+' => return None,
                _ => "+",
            },
            b'-' => match nc {
                b'=' => "-=",
                b'-' => return None,
                _ => "-",
            },
            b'*' => match nc {
                b'*' => "**",
                b'=' => "*=",
                _ => "*",
            },
            b'/' => if nc == b'=' { "/=" } else { "/" },
            b'%' => if nc == b'=' { "%=" } else { "%" },
            b'|' => match nc {
                b'|' => "||",
                b'=' => "|=",
                _ => "|",
            },
            b'&' => match nc {
                b'&' => "&&",
                b'=' => "&=",
                _ => "&",
            },
            b'^' => if nc == b'=' { "^=" } else { "^" },
            b'?' => "?",
            _ => return None,
        };
        self.pos += op.len();
        Some(op)
    }

    fn binary(&mut self, min: i32) -> usize {
        let Some(_frame) = enter() else {
            self.pos = self.len();
            return self.word(self.pos, self.pos, false);
        };
        let mut left = self.unary();
        loop {
            self.skip_ws();
            if self.pos >= self.len() {
                break;
            }
            let saved = self.pos;
            let Some(op) = self.binary_operator() else { break };
            if op == "?" {
                if 3 < min {
                    self.pos = saved;
                    break;
                }
                let consequent = self.binary(1);
                self.skip_ws();
                if self.pos < self.len() && self.at(self.pos) == b':' {
                    self.pos += 1;
                }
                let alternate = self.binary(3);
                let (pos, end) = (self.pos_of(left), self.end_of(alternate));
                left = self.push(pos, end, ArithKind::Ternary { test: left, consequent, alternate });
                continue;
            }
            let prec = precedence(op);
            if prec < min {
                self.pos = saved;
                break;
            }
            // Assignments and `**` associate to the right.
            let right = self.binary(if prec == 2 || op == "**" { prec } else { prec + 1 });
            let (pos, end) = (self.pos_of(left), self.end_of(right));
            left = self.push(pos, end, ArithKind::Binary { operator: op, left, right });
        }
        left
    }

    fn prefix(&mut self, start: usize, operator: &'static str) -> usize {
        self.pos += operator.len();
        let operand = self.unary();
        let end = self.end_of(operand);
        self.push(start + self.offset, end, ArithKind::Unary { operator, operand, prefix: true })
    }

    fn unary(&mut self) -> usize {
        self.skip_ws();
        let Some(_frame) = enter() else {
            self.pos = self.len();
            return self.word(self.pos, self.pos, false);
        };
        if self.pos >= self.len() {
            return self.word(self.pos, self.pos, false);
        }
        let start = self.pos;
        let c = self.at(self.pos);
        let nc = self.at(self.pos + 1);
        match c {
            b'+' if nc == b'+' => self.prefix(start, "++"),
            b'-' if nc == b'-' => self.prefix(start, "--"),
            b'!' => self.prefix(start, "!"),
            b'~' => self.prefix(start, "~"),
            b'+' if nc != b'=' => self.prefix(start, "+"),
            b'-' if nc != b'=' => self.prefix(start, "-"),
            _ => self.postfix(),
        }
    }

    fn postfix(&mut self) -> usize {
        let operand = self.atom();
        self.skip_ws();
        if self.pos + 1 < self.len() {
            let c = self.at(self.pos);
            if (c == b'+' || c == b'-') && self.at(self.pos + 1) == c {
                self.pos += 2;
                let (pos, end) = (self.pos_of(operand), self.pos + self.offset);
                let operator = if c == b'+' { "++" } else { "--" };
                return self.push(pos, end, ArithKind::Unary { operator, operand, prefix: false });
            }
        }
        operand
    }

    /// Where the shell-expanded word that starts at `start` ends, relative to the body.
    fn word_end(&self, start: usize) -> Option<usize> {
        let (offset, len) = (self.offset, self.len());
        self.lexer.as_ref().map(|l| l.find_arithmetic_word_end(start + offset, offset + len).saturating_sub(offset))
    }

    fn atom(&mut self) -> usize {
        self.skip_ws();
        if self.pos >= self.len() {
            return self.word(self.pos, self.pos, false);
        }
        let c = self.at(self.pos);
        let start = self.pos;
        if c == b'(' {
            self.pos += 1;
            let expression = self.binary(0);
            self.skip_ws();
            if self.pos < self.len() && self.at(self.pos) == b')' {
                self.pos += 1;
            }
            let (pos, end) = (start + self.offset, self.pos + self.offset);
            return self.push(pos, end, ArithKind::Group { expression });
        }
        if c == b'$' {
            let (commands, words) = (self.commands.len(), self.words.len());
            let atom = self.dollar_atom();
            if let Some(end) = self.word_end(start).filter(|&e| e > self.pos) {
                self.commands.truncate(commands);
                self.words.truncate(words);
                self.pos = end;
                return self.word(start, end, true);
            }
            return atom;
        }
        if matches!(c, b'`' | b'"' | b'\'') {
            // `pos` can only move forward.
            self.pos = self.word_end(start).unwrap_or(start + 1).max(start + 1);
            return self.word(start, self.pos, true);
        }
        let words = self.words.len();
        let atom = self.word_atom();
        if let Some(end) = self.word_end(start).filter(|&e| e > self.pos) {
            self.words.truncate(words);
            self.pos = end;
            return self.word(start, end, true);
        }
        atom
    }

    fn dollar_atom(&mut self) -> usize {
        let start = self.pos;
        self.pos += 1;
        if self.pos >= self.len() {
            return self.word(start, self.pos, false);
        }
        let c = self.at(self.pos);
        let (offset, len) = (self.offset, self.len());
        if c == b'(' {
            if self.pos + 1 < len && self.at(self.pos + 1) == b'(' {
                let end = self.lexer.as_ref().map(|l| l.find_arithmetic_expansion_end(start + offset, offset + len));
                match end {
                    Some(end) => self.pos = end.saturating_sub(offset).max(self.pos),
                    None => {
                        self.pos += 2;
                        let mut depth = 1u32;
                        while self.pos < len && depth > 0 {
                            if self.at(self.pos) == b'(' && self.at(self.pos + 1) == b'(' {
                                depth += 1;
                                self.pos += 2;
                            } else if self.at(self.pos) == b')' && self.at(self.pos + 1) == b')' {
                                depth -= 1;
                                self.pos += 2;
                            } else {
                                self.pos += 1;
                            }
                        }
                    }
                }
            } else {
                self.pos += 1;
                let from = self.pos;
                let close = self.lexer.as_mut().and_then(|l| l.find_closing_parenthesis(from + offset, offset + len));
                match close {
                    Some(close) => self.pos = (close + 1).saturating_sub(offset),
                    None => {
                        let mut depth = 1u32;
                        while self.pos < len && depth > 0 {
                            match self.at(self.pos) {
                                b'(' => depth += 1,
                                b')' => depth -= 1,
                                _ => {}
                            }
                            self.pos += 1;
                        }
                    }
                }
                let text: U = slice(self.src, start, self.pos).to_vec();
                let sub = Sub::new(if text.is_empty() { u("") } else { text }, 0, Region::Unresolved);
                let id = self.push(start + offset, self.pos + offset, ArithKind::Command { sub: Box::new(sub) });
                if self.lexer.is_some() {
                    self.commands.push(id);
                }
                return id;
            }
        } else if c == b'{' {
            let from = self.pos;
            let close = self.lexer.as_mut().and_then(|l| l.find_closing_brace(from + offset + 1, offset + len));
            match close {
                Some(close) => self.pos = (close + 1).saturating_sub(offset),
                None => {
                    self.pos += 1;
                    let mut depth = 1u32;
                    while self.pos < len && depth > 0 {
                        match self.at(self.pos) {
                            b'{' => depth += 1,
                            b'}' => depth -= 1,
                            _ => {}
                        }
                        self.pos += 1;
                    }
                }
            }
        } else {
            while self.pos < len && (self.at(self.pos).is_ascii_alphanumeric() || self.at(self.pos) == b'_') {
                self.pos += 1;
            }
        }
        self.word(start, self.pos, c == b'(' || c == b'{')
    }

    fn word_atom(&mut self) -> usize {
        let start = self.pos;
        let len = self.len();
        while self.pos < len && (self.at(self.pos).is_ascii_alphanumeric() || matches!(self.at(self.pos), b'_' | b'#')) {
            self.pos += 1;
        }
        if self.pos > start && self.pos < len && self.at(self.pos) == b'[' {
            let (from, offset) = (self.pos, self.offset);
            let close = self.lexer.as_mut().and_then(|l| l.find_closing_bracket(from + offset + 1, offset + len));
            match close {
                Some(close) => self.pos = (close + 1).saturating_sub(offset),
                None => {
                    self.pos += 1;
                    let mut depth = 1u32;
                    while self.pos < len && depth > 0 {
                        match self.at(self.pos) {
                            b'[' => depth += 1,
                            b']' => depth -= 1,
                            _ => {}
                        }
                        self.pos += 1;
                    }
                }
            }
            return self.word(start, self.pos, true);
        }
        if self.pos == start {
            // Unknown character: advance, or the loop never ends.
            self.pos += 1;
            return self.word(start, self.pos, false);
        }
        self.word(start, self.pos, false)
    }
}

pub fn parse(src: &[u16], offset: usize, lexer: Option<&mut Lexer>) -> Option<Parsed> {
    let mut p = Parser { src, offset, pos: 0, nodes: Vec::new(), commands: Vec::new(), words: Vec::new(), lexer };
    p.skip_ws();
    if p.pos >= src.len() {
        return None;
    }
    let mut root = p.binary(0);
    p.skip_ws();
    if p.pos < src.len() && p.lexer.is_some() {
        p.commands.clear();
        p.words.clear();
        root = p.word(0, src.len(), true);
    }
    Some(Parsed { arith: Arith { nodes: p.nodes, root }, commands: p.commands, words: p.words })
}
