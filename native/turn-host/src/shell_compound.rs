//! The compound commands of the shell grammar (`parser.js`): subshells, brace
//! groups, `if`, loops, `case`, `[[ ]]`, functions and coprocs.

use crate::shell_lexer::{exceed, is_meta, Word, MAX_DEPTH};
use crate::shell_parser::{Command, Node, Parser};
use crate::shell_tokens::{Ctx, Tk};

impl<'a> Parser<'a> {
    /// Enters a compound command as unbash counts them (`syntaxDepth`): past
    /// 256 levels the command does not parse, and the parse stops here.
    pub(crate) fn enter(&mut self) -> bool {
        if self.syntax >= MAX_DEPTH {
            exceed();
            self.errors = true;
            return false;
        }
        self.syntax += 1;
        true
    }

    pub(crate) fn leave(&mut self) {
        self.syntax -= 1;
    }

    pub(crate) fn subshell_body(&mut self) -> Node {
        if !self.enter() {
            return Node::Subshell(Box::new(Node::List(Vec::new())));
        }
        let body = self.list();
        self.leave();
        self.expect(Tk::RParen, Ctx::Normal);
        self.trailing_redirects();
        Node::Subshell(Box::new(Node::List(body)))
    }

    pub(crate) fn brace_group(&mut self) -> (Node, Vec<Node>) {
        self.lx.next(Ctx::CommandStart);
        if !self.enter() {
            return (Node::Brace(Box::new(Node::List(Vec::new()))), Vec::new());
        }
        let body = self.list();
        self.leave();
        self.expect(Tk::RBrace, Ctx::Normal);
        self.trailing_redirects();
        (Node::Brace(Box::new(Node::List(body.clone()))), body)
    }

    pub(crate) fn if_clause(&mut self) -> Node {
        self.lx.next(Ctx::CommandStart);
        if !self.enter() {
            return Node::List(Vec::new());
        }
        let mut branches: Vec<(Node, Node)> = Vec::new();
        loop {
            let clause = Node::List(self.list());
            self.skip_semi();
            if !self.accept(Tk::Then, Ctx::CommandStart) {
                self.errors = true;
            }
            let then = Node::List(self.list());
            self.skip_semi();
            branches.push((clause, then));
            if !self.accept(Tk::Elif, Ctx::CommandStart) {
                break;
            }
        }
        let mut otherwise = None;
        if self.accept(Tk::Else, Ctx::CommandStart) {
            otherwise = Some(Box::new(Node::List(self.list())));
            self.skip_semi();
        }
        self.expect(Tk::Fi, Ctx::CommandStart);
        self.leave();
        self.trailing_redirects();
        let mut node = None;
        for (clause, then) in branches.into_iter().rev() {
            let otherwise = match node.take() {
                Some(n) => Some(Box::new(n)),
                None => otherwise.take(),
            };
            node = Some(Node::If { clause: Box::new(clause), then: Box::new(then), otherwise });
        }
        node.unwrap()
    }

    pub(crate) fn do_body(&mut self) -> Node {
        if self.peek(Ctx::CommandStart) == Tk::LBrace {
            let (_, body) = self.brace_group();
            return Node::List(body);
        }
        if !self.accept(Tk::Do, Ctx::CommandStart) {
            self.errors = true;
        }
        if !self.enter() {
            return Node::List(Vec::new());
        }
        let body = self.list();
        self.leave();
        self.skip_semi();
        self.expect(Tk::Done, Ctx::CommandStart);
        self.trailing_redirects();
        Node::List(body)
    }

    pub(crate) fn for_clause(&mut self) -> Node {
        let kw = self.lx.next(Ctx::CommandStart).kind;
        if kw == Tk::For && self.peek(Ctx::Normal) == Tk::LParen {
            let (start, end) = self.c_style_for();
            let header = self.arith_word(start, end);
            if self.peek(Ctx::CommandStart) == Tk::Semi {
                self.lx.next(Ctx::CommandStart);
            }
            self.skip_newlines(Ctx::CommandStart);
            // The header is arithmetic: the code in it runs before the body.
            return Node::For { wordlist: vec![header], body: Box::new(self.do_body()) };
        }
        self.lx.next(Ctx::Normal);
        let mut wordlist = Vec::new();
        self.skip_newlines(Ctx::CommandStart);
        if self.peek(Ctx::CommandStart) == Tk::In {
            self.lx.next(Ctx::CommandStart);
            while self.peek(Ctx::Normal) == Tk::Word {
                if let Some(w) = self.lx.next(Ctx::Normal).word {
                    wordlist.push(w);
                }
            }
        }
        self.skip_semi();
        self.skip_newlines(Ctx::CommandStart);
        let body = self.do_body();
        Node::For { wordlist, body: Box::new(body) }
    }

    /// `readCStyleForExprs`: past `((...))`, the first `(` already peeked; where its body starts and ends.
    pub(crate) fn c_style_for(&mut self) -> (usize, usize) {
        let sc = &mut self.lx.sc;
        self.lx.peeked = None;
        while sc.pos < sc.end && matches!(sc.b[sc.pos], b' ' | b'\t') {
            sc.pos += 1;
        }
        if sc.pos < sc.end && sc.b[sc.pos] == b'(' {
            sc.pos += 1;
        }
        let start = sc.pos;
        let mut end = sc.end;
        let mut depth = 1;
        while sc.pos < sc.end && depth > 0 {
            match sc.b[sc.pos] {
                b'(' => {
                    depth += 1;
                    sc.pos += 1;
                }
                b')' => {
                    depth -= 1;
                    sc.pos += 1;
                    if depth == 0 {
                        end = sc.pos - 1;
                        while sc.pos < sc.end && matches!(sc.b[sc.pos], b' ' | b'\t') {
                            sc.pos += 1;
                        }
                        if sc.pos < sc.end && sc.b[sc.pos] == b')' {
                            sc.pos += 1;
                        }
                    }
                }
                b'\'' => {
                    sc.pos += 1;
                    sc.skip_sq();
                }
                b'"' => {
                    sc.pos += 1;
                    sc.skip_dq();
                }
                _ => sc.pos += 1,
            }
        }
        (start, end)
    }

    pub(crate) fn while_clause(&mut self) -> Node {
        self.lx.next(Ctx::CommandStart);
        if !self.enter() {
            return Node::List(Vec::new());
        }
        let clause = Node::List(self.list());
        self.skip_semi();
        if !self.accept(Tk::Do, Ctx::CommandStart) {
            self.errors = true;
        }
        let body = Node::List(self.list());
        self.skip_semi();
        self.expect(Tk::Done, Ctx::CommandStart);
        self.leave();
        self.trailing_redirects();
        Node::While { clause: Box::new(clause), body: Box::new(body) }
    }

    pub(crate) fn case_clause(&mut self) -> Node {
        self.lx.next(Ctx::CommandStart);
        let t = self.lx.next(Ctx::Normal);
        let word = t.word.unwrap_or(Word { text: String::new(), value: String::new(), parts: None });
        self.skip_newlines(Ctx::CommandStart);
        if !self.accept(Tk::In, Ctx::CommandStart) {
            self.errors = true;
        }
        self.skip_newlines(Ctx::CommandStart);
        if !self.enter() {
            return Node::List(Vec::new());
        }
        let mut patterns = Vec::new();
        let mut items = Vec::new();
        let mut t = self.peek(Ctx::CommandStart);
        while t != Tk::Esac && t != Tk::Eof {
            self.accept(Tk::LParen, Ctx::Normal);
            t = self.peek(Ctx::Normal);
            while t != Tk::RParen && t != Tk::Eof {
                // bash expands a pattern before it compares it.
                patterns.extend(self.lx.next(Ctx::Normal).word);
                t = self.peek(Ctx::Normal);
            }
            self.accept(Tk::RParen, Ctx::Normal);
            items.push(Node::List(self.list()));
            if matches!(self.peek(Ctx::CommandStart), Tk::DoubleSemi | Tk::SemiAmp | Tk::DoubleSemiAmp) {
                self.lx.next(Ctx::CommandStart);
            }
            self.skip_newlines(Ctx::CommandStart);
            t = self.peek(Ctx::CommandStart);
        }
        self.leave();
        self.expect(Tk::Esac, Ctx::CommandStart);
        self.trailing_redirects();
        Node::Case { word, patterns, items }
    }

    pub(crate) fn test_command(&mut self) -> Node {
        let pos = self.lx.next(Ctx::CommandStart).pos;
        self.test_or(0);
        let end = self.expect(Tk::DblRBracket, Ctx::TestMode).unwrap_or(pos);
        self.trailing_redirects();
        Node::Opaque { pos, end, words: std::mem::take(&mut self.test_words), evaluated: std::mem::take(&mut self.test_evaluated) }
    }

    /// A word of the test, kept: bash expands it before it tests anything.
    fn test_word(&mut self, evaluated: bool) {
        if let Some(w) = self.lx.next(Ctx::TestMode).word {
            if evaluated {
                self.test_evaluated.push(w.clone());
            }
            self.test_words.push(w);
        }
    }

    pub(crate) fn test_or(&mut self, depth: usize) {
        self.test_and(depth);
        while self.peek(Ctx::TestMode) == Tk::Or {
            self.lx.next(Ctx::TestMode);
            self.test_and(depth);
        }
    }

    pub(crate) fn test_and(&mut self, depth: usize) {
        self.test_not(depth);
        while self.peek(Ctx::TestMode) == Tk::And {
            self.lx.next(Ctx::TestMode);
            self.test_not(depth);
        }
    }

    pub(crate) fn test_word_is(&mut self, check: impl Fn(&str) -> bool) -> bool {
        let t = self.lx.peek(Ctx::TestMode);
        t.kind == Tk::Word && t.keyword && check(&t.value)
    }

    pub(crate) fn test_not(&mut self, depth: usize) {
        while self.test_word_is(|v| v == "!") {
            self.lx.next(Ctx::TestMode);
        }
        self.test_primary(depth);
    }

    /// `parseTestPrimary`: a group, a unary test, a binary test, or a lone word.
    pub(crate) fn test_primary(&mut self, depth: usize) {
        const UNARY: &[&str] = &["-a", "-b", "-c", "-d", "-e", "-f", "-g", "-h", "-k", "-p", "-r", "-s", "-t", "-u", "-v", "-w", "-x", "-z", "-n", "-o", "-N", "-S", "-L", "-G", "-O", "-R"];
        const BINARY: &[&str] = &["==", "!=", "=~", "=", "-eq", "-ne", "-lt", "-le", "-gt", "-ge", "-nt", "-ot", "-ef", "<", ">"];
        if self.peek(Ctx::TestMode) == Tk::LParen {
            self.lx.next(Ctx::TestMode);
            if depth > 200 {
                self.errors = true;
                return;
            }
            self.test_or(depth + 1);
            self.expect(Tk::RParen, Ctx::TestMode);
            return;
        }
        const ARITHMETIC: &[&str] = &["-eq", "-ne", "-lt", "-le", "-gt", "-ge"];
        let first = self.lx.next(Ctx::TestMode);
        if first.keyword && UNARY.contains(&first.value.as_str()) && self.peek(Ctx::TestMode) == Tk::Word {
            // `-v` names a variable, whose index bash evaluates.
            self.test_word(first.value == "-v");
            return;
        }
        if let Some(w) = first.word.clone() {
            self.test_words.push(w);
        }
        if self.test_word_is(|v| BINARY.contains(&v)) {
            let op = self.lx.next(Ctx::TestMode);
            let arithmetic = ARITHMETIC.contains(&op.value.as_str());
            if arithmetic {
                self.test_evaluated.extend(first.word);
            }
            if op.value == "=~" {
                let start = self.lx.sc.pos;
                let end = self.regex_word();
                // The pattern is expanded too: `[[ x =~ $(cmd) ]]` runs cmd.
                let word = self.lx.sc.sub_field_word(start, end);
                self.test_words.push(word);
            } else {
                self.test_word(arithmetic);
            }
        }
    }

    /// `readTestRegexWord`: the right side of `=~`, where `(` and `|` are pattern text.
    pub(crate) fn regex_word(&mut self) -> usize {
        self.lx.peeked = None;
        let sc = &mut self.lx.sc;
        sc.skip_spaces();
        let mut depth = 0;
        while sc.pos < sc.end {
            let ch = sc.b[sc.pos];
            match ch {
                b'(' => {
                    depth += 1;
                    sc.pos += 1;
                }
                b'\\' => sc.pos = (sc.pos + 2).min(sc.end),
                b'\'' => {
                    sc.pos += 1;
                    sc.skip_sq();
                }
                b'"' => {
                    sc.pos += 1;
                    sc.skip_dq();
                }
                _ if depth > 0 => {
                    if ch == b')' {
                        depth -= 1;
                    }
                    sc.pos += 1;
                }
                _ if is_meta(ch) && ch != b'|' => break,
                _ => sc.pos += 1,
            }
        }
        sc.pos
    }

    pub(crate) fn function_def(&mut self) -> Node {
        self.lx.next(Ctx::CommandStart);
        self.lx.next(Ctx::Normal);
        let body = if self.peek(Ctx::CommandStart) == Tk::LParen {
            self.lx.next(Ctx::CommandStart);
            if self.peek(Ctx::CommandStart) == Tk::RParen {
                self.lx.next(Ctx::CommandStart);
                self.skip_newlines(Ctx::CommandStart);
                self.command_as_body()
            } else {
                self.subshell_body()
            }
        } else {
            self.skip_newlines(Ctx::CommandStart);
            self.command_as_body()
        };
        self.function(body)
    }

    /// A function's trailing redirects are expanded, and feed its body, when it is called.
    pub(crate) fn function(&mut self, body: Node) -> Node {
        Node::Body { body: Box::new(body), redirects: std::mem::take(&mut self.pending_redirects) }
    }

    /// The redirects of a coproc: those its pipeline left behind, then those that follow.
    fn coproc_node(&mut self, body: Node) -> Node {
        let mut redirects = std::mem::take(&mut self.pending_redirects);
        self.trailing_redirects();
        redirects.append(&mut self.pending_redirects);
        Node::Body { body: Box::new(body), redirects }
    }

    pub(crate) fn command_as_body(&mut self) -> Node {
        match self.peek(Ctx::CommandStart) {
            Tk::LBrace => self.brace_group().0,
            Tk::LParen => {
                self.lx.next(Ctx::CommandStart);
                self.subshell_body()
            }
            _ => self.command().unwrap_or(Node::List(Vec::new())),
        }
    }

    pub(crate) fn coproc(&mut self) -> Node {
        self.lx.next(Ctx::CommandStart);
        let t = self.peek(Ctx::CommandStart);
        if !matches!(t, Tk::Word | Tk::Assignment | Tk::Redirect) {
            let body = self.pipeline().unwrap_or(Node::List(Vec::new()));
            return self.coproc_node(body);
        }
        let tentative = self.lx.next(Ctx::CommandStart);
        let body = match self.pipeline() {
            None => {
                let w = tentative.word.clone();
                Node::Command(Command { pos: tentative.pos, end: tentative.end, name: w, prefix: Vec::new(), suffix: Vec::new(), redirects: Vec::new(), indexes: Vec::new(), arrays: Vec::new() })
            }
            Some(Node::Command(mut c)) => {
                if let Some(n) = c.name.take() {
                    c.suffix.insert(0, n);
                }
                c.name = tentative.word.clone();
                c.pos = tentative.pos;
                Node::Command(c)
            }
            Some(other) => other,
        };
        self.coproc_node(body)
    }

}
