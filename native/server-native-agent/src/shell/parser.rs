//! Port of `unbash/dist/parser.js` and `parts.js`.

use std::cell::RefCell;
use std::rc::Rc;

use super::lexer::{has_embedded_word_structure, Ctx, Lexer, Tok, Token, MAX_SYNTAX_NESTING};
use super::*;

/// Branches of one `if … elif …` chain: a longer one is a tree this deep.
const MAX_ELIF: usize = 2_000;

pub fn parse(source: &[u16]) -> Script {
    let src: Src = source.into();
    let end = src.len();
    Parser::new(src, 0, end, 0).run()
}

fn parse_region(src: &Src, start: usize, end: usize, depth: u32) -> Script {
    Parser::new(src.clone(), start, end, depth).run()
}

pub(super) fn resolve_script(region: &Region) -> Option<Script> {
    let _frame = enter()?;
    match region {
        Region::Window { src, start, end, depth } => Some(parse_region(src, *start, *end, *depth)),
        Region::Decoded(inner) => {
            let mut script = parse(inner);
            script.source = Some(inner.as_slice().into());
            Some(script)
        }
        Region::Unresolved => None,
    }
}

pub(super) fn resolve_parts(src: &Src, resolver: &Resolver, pos: usize, end: usize, depth: u32) -> ast::Parts {
    let _frame = enter()?;
    charge(end.saturating_sub(pos));
    let parts = match resolver {
        Resolver::Word => {
            let mut lexer = Lexer::new(src.clone(), pos, end);
            lexer.nesting = depth;
            lexer.build_word_parts(pos)
        }
        Resolver::Embedded => {
            if !has_embedded_word_structure(src, pos, end) {
                return None;
            }
            let mut lexer = Lexer::new(src.clone(), pos, end);
            lexer.nesting = depth;
            lexer.build_embedded_word_parts(pos)
        }
        Resolver::HeredocBody => {
            let mut lexer = Lexer::new(src.clone(), pos, end);
            lexer.nesting = depth;
            lexer.build_heredoc_parts(pos, end)
        }
        Resolver::Heredoc(value) => {
            let raw = slice(src, pos, end);
            (raw != value.as_slice()).then(|| vec![Part::Literal { value: value.clone(), text: raw.to_vec() }])
        }
    };
    parts.map(Rc::new)
}

pub(super) fn resolve_arithmetic(body: &[u16], offset: usize, src: &Src, depth: u32) -> Option<Arith> {
    let _frame = enter()?;
    if !has_embedded_word_structure(src, offset, offset + body.len()) {
        return arith::parse(body, offset, None).map(|p| p.arith);
    }
    let mut lexer = Lexer::new(src.clone(), 0, src.len());
    let parsed = arith::parse(body, offset, Some(&mut lexer))?;
    let mut tree = parsed.arith;
    for id in parsed.commands {
        if let Some(node) = tree.nodes.get_mut(id) {
            let pos = node.pos;
            if let ArithKind::Command { sub } = &mut node.kind {
                let inner = sub.text.len().saturating_sub(3);
                let region = if depth <= MAX_SYNTAX_NESTING {
                    Region::Window { src: src.clone(), start: pos + 2, end: pos + 2 + inner, depth: depth + 1 }
                } else {
                    Region::Unresolved
                };
                **sub = Sub::new(std::mem::take(&mut sub.text), 0, region);
            }
        }
    }
    for id in parsed.words {
        if let Some(node) = tree.nodes.get_mut(id) {
            let (pos, end) = (node.pos, node.end);
            if let ArithKind::Word { parts, .. } = &mut node.kind {
                *parts = resolve_parts(src, &Resolver::Embedded, pos, end, depth);
            }
        }
    }
    Some(tree)
}

fn command_start(t: Token) -> bool {
    use Token::*;
    matches!(t, Word | Assignment | Bang | LParen | LBrace | DblLBracket | If | For | While | Until | Case | Function | Select | ArithCmd | Coproc | Redirect)
}

fn list_terminator(t: Token) -> bool {
    use Token::*;
    matches!(t, Eof | RParen | RBrace | Then | Else | Elif | Fi | Do | Done | Esac | DoubleSemi | SemiAmp | DoubleSemiAmp)
}

const UNARY_TEST_OPS: [&str; 26] = [
    "-a", "-b", "-c", "-d", "-e", "-f", "-g", "-h", "-k", "-p", "-r", "-s", "-t", "-u", "-v", "-w", "-x", "-z", "-n", "-o", "-N", "-S", "-L", "-G", "-O", "-R",
];
const BINARY_TEST_OPS: [&str; 15] = ["==", "!=", "=~", "=", "-eq", "-ne", "-lt", "-le", "-gt", "-ge", "-nt", "-ot", "-ef", "<", ">"];

fn one_of(value: &[u16], list: &[&str]) -> bool {
    list.iter().any(|op| op.encode_utf16().eq(value.iter().copied()))
}

struct Parser {
    tok: Lexer,
    source: Src,
    start: usize,
    end: usize,
    depth: u32,
    errors: Vec<ParseError>,
    redirects: Vec<Redirect>,
    syntax_depth: u32,
}

impl Parser {
    fn new(source: Src, start: usize, end: usize, depth: u32) -> Parser {
        charge(end.saturating_sub(start));
        let mut tok = Lexer::new(source.clone(), start, end);
        tok.nesting = depth;
        Parser { tok, source, start, end, depth, errors: Vec::new(), redirects: Vec::new(), syntax_depth: 0 }
    }

    fn run(mut self) -> Script {
        let start = self.start;
        if self.depth > MAX_SYNTAX_NESTING {
            self.error("maximum substitution nesting depth exceeded", start);
        }
        let mut commands = self.list();
        loop {
            let unexpected = self.tok.peek(Ctx::CommandStart);
            if unexpected.token == Token::Eof {
                break;
            }
            let value = self.tok.value_of(&unexpected);
            self.error(&format!("unexpected token '{}'", s(&value)), unexpected.pos);
            if !list_terminator(unexpected.token) && unexpected.token != Token::In {
                break;
            }
            self.tok.next(Ctx::CommandStart);
            let mut separator = self.peek(Ctx::CommandStart);
            if !matches!(separator, Token::Semi | Token::Newline | Token::Amp) {
                break;
            }
            while matches!(separator, Token::Semi | Token::Newline | Token::Amp) {
                self.tok.next(Ctx::CommandStart);
                separator = self.peek(Ctx::CommandStart);
            }
            commands.extend(self.list());
        }
        self.errors.append(&mut self.tok.errors);
        self.errors.sort_by_key(|e| e.pos);
        Script { pos: start, end: self.end, commands, errors: self.errors, source: None }
    }

    fn error(&mut self, message: &str, pos: usize) {
        // A runaway input must not grow this without bound.
        if self.errors.len() < 10_000 {
            self.errors.push(ParseError { message: message.to_string(), pos });
        }
    }

    fn peek(&mut self, ctx: Ctx) -> Token {
        self.tok.peek(ctx).token
    }

    fn skip_semi(&mut self) {
        if self.peek(Ctx::Normal) == Token::Semi {
            self.tok.next(Ctx::Normal);
        }
    }

    fn accept(&mut self, token: Token, ctx: Ctx) -> Option<Tok> {
        (self.peek(ctx) == token).then(|| self.tok.next(ctx))
    }

    fn accept_end(&mut self, token: Token, ctx: Ctx) -> Option<usize> {
        self.accept(token, ctx).map(|t| t.end)
    }

    fn skip_newlines(&mut self, ctx: Ctx) {
        while self.peek(ctx) == Token::Newline {
            self.tok.next(ctx);
        }
    }

    fn take_redirects(&mut self) -> Vec<Redirect> {
        std::mem::take(&mut self.redirects)
    }

    fn statement(command: Node, redirects: Vec<Redirect>) -> Statement {
        let end = redirects.last().map_or(command.end, |r| r.end);
        Statement { pos: command.pos, end, command, background: false, redirects }
    }

    fn statement_node(command: Node, redirects: Vec<Redirect>) -> Node {
        let st = Self::statement(command, redirects);
        Node { pos: st.pos, end: st.end, kind: NodeKind::Statement(Box::new(st)) }
    }

    fn list(&mut self) -> Vec<Statement> {
        let mut commands: Vec<Statement> = Vec::new();
        self.skip_newlines(Ctx::CommandStart);
        let t = self.peek(Ctx::CommandStart);
        if list_terminator(t) || !command_start(t) {
            return commands;
        }
        if let Some(first) = self.and_or() {
            let redirects = self.take_redirects();
            commands.push(Self::statement(first, redirects));
        }
        loop {
            let t = self.tok.peek_follow().token;
            if !matches!(t, Token::Semi | Token::Newline | Token::Amp) {
                break;
            }
            let background = t == Token::Amp;
            let sep_end = self.tok.next(Ctx::Normal).end;
            if background {
                if let Some(st) = commands.last_mut() {
                    st.background = true;
                    st.end = sep_end;
                }
            }
            self.skip_newlines(Ctx::CommandStart);
            let t = self.peek(Ctx::CommandStart);
            if list_terminator(t) || !command_start(t) {
                break;
            }
            if let Some(node) = self.and_or() {
                let redirects = self.take_redirects();
                commands.push(Self::statement(node, redirects));
            }
        }
        commands
    }

    fn and_or(&mut self) -> Option<Node> {
        let first = self.pipeline()?;
        let t = self.peek(Ctx::Normal);
        if t != Token::And && t != Token::Or {
            return Some(first);
        }
        let pos = first.pos;
        let first = if self.redirects.is_empty() {
            first
        } else {
            let redirects = self.take_redirects();
            Self::statement_node(first, redirects)
        };
        let mut commands = vec![first];
        let mut and = Vec::new();
        loop {
            let is_and = self.tok.next(Ctx::Normal).token == Token::And;
            let operator = self.tok.current_slot();
            self.skip_newlines(Ctx::CommandStart);
            let Some(next) = self.pipeline() else {
                // The end of whatever the operator's token object holds by now.
                let end = self.tok.slot(operator).end;
                self.error(&format!("expected command after '{}'", if is_and { "&&" } else { "||" }), end);
                break;
            };
            and.push(is_and);
            commands.push(next);
            let t = self.peek(Ctx::Normal);
            if t != Token::And && t != Token::Or {
                break;
            }
        }
        let end = commands.last().map_or(pos, |c| c.end);
        Some(Node { pos, end, kind: NodeKind::AndOr { commands, and } })
    }

    fn wrap_compound_redirects(&mut self, node: Node) -> Node {
        let redirects = self.take_redirects();
        if redirects.is_empty() {
            return node;
        }
        Self::statement_node(node, redirects)
    }

    fn keyword_word(&mut self, tok: &Tok, text: &str) -> bool {
        tok.token == Token::Word && tok.keyword_eligible && self.tok.value_of(tok) == u(text)
    }

    fn pipeline(&mut self) -> Option<Node> {
        let mut time = false;
        let mut pipeline_pos = 0;
        let mut prefix_end = 0;
        let first_token = self.tok.peek(Ctx::CommandStart);
        if self.keyword_word(&first_token, "time") {
            time = true;
            let token = self.tok.next(Ctx::CommandStart);
            pipeline_pos = token.pos;
            prefix_end = token.end;
            let flag = self.tok.peek(Ctx::CommandStart);
            if self.keyword_word(&flag, "-p") {
                prefix_end = self.tok.next(Ctx::CommandStart).end;
            }
        }
        let mut negated = false;
        let bang = self.tok.peek(Ctx::CommandStart);
        if bang.token == Token::Bang {
            if !time {
                pipeline_pos = bang.pos;
            }
            prefix_end = self.tok.next(Ctx::CommandStart).end;
            negated = true;
            let repeated = self.tok.peek(Ctx::CommandStart);
            if repeated.token == Token::Bang {
                self.error("unexpected token '!'", repeated.pos);
                loop {
                    prefix_end = self.tok.next(Ctx::CommandStart).end;
                    if self.peek(Ctx::CommandStart) != Token::Bang {
                        break;
                    }
                }
            }
        }
        let Some(first) = self.command() else {
            if time || negated {
                return Some(Node { pos: pipeline_pos, end: prefix_end, kind: NodeKind::Pipeline { commands: Vec::new(), negated, time } });
            }
            return None;
        };
        if !time && !negated {
            pipeline_pos = first.pos;
        }
        let mut first = Some(first);
        let mut commands: Vec<Node> = Vec::new();
        let mut count = 1;
        let mut first_redirects = self.take_redirects();
        while self.peek(Ctx::Normal) == Token::Pipe {
            if count == 1 && !first_redirects.is_empty() {
                if let Some(node) = first.take() {
                    commands.push(Self::statement_node(node, std::mem::take(&mut first_redirects)));
                }
            } else if let Some(node) = first.take() {
                commands.push(node);
            }
            let pipe = self.tok.next(Ctx::Normal);
            let pipe_slot = self.tok.current_slot();
            let operator = if self.tok.value_of(&pipe) == u("|&") { "|&" } else { "|" };
            self.skip_newlines(Ctx::CommandStart);
            let Some(cmd) = self.command() else {
                let end = self.tok.slot(pipe_slot).end;
                self.error(&format!("expected command after '{operator}'"), end);
                break;
            };
            count += 1;
            let cmd = self.wrap_compound_redirects(cmd);
            commands.push(cmd);
        }
        if count == 1 && !negated && !time {
            // Redirects go up for `list` to consume.
            self.redirects = first_redirects;
            return first.or_else(|| commands.pop());
        }
        if let Some(node) = first.take() {
            commands.push(if first_redirects.is_empty() { node } else { Self::statement_node(node, first_redirects) });
        } else if !first_redirects.is_empty() && !commands.is_empty() {
            let node = commands.remove(0);
            commands.insert(0, Self::statement_node(node, first_redirects));
        }
        let end = commands.last().map_or(pipeline_pos, |c| c.end);
        Some(Node { pos: pipeline_pos, end, kind: NodeKind::Pipeline { commands, negated, time } })
    }

    fn command(&mut self) -> Option<Node> {
        let token = self.peek(Ctx::CommandStart);
        let _frame = enter()?;
        match token {
            Token::LParen => Some(self.subshell()),
            Token::LBrace => Some(self.brace_group()),
            Token::If => Some(self.if_clause()),
            Token::For => Some(self.for_clause()),
            Token::While => Some(self.while_clause(false)),
            Token::Until => Some(self.while_clause(true)),
            Token::Case => Some(self.case_clause()),
            Token::Function => Some(self.function_def()),
            Token::Select => Some(self.select_clause()),
            Token::DblLBracket => Some(self.test_command()),
            Token::ArithCmd => Some(self.arith_command()),
            Token::Coproc => Some(self.coproc_command()),
            Token::Word | Token::Assignment | Token::Redirect => Some(self.simple_command_or_function()),
            _ => None,
        }
    }

    fn trailing_redirects(&mut self) -> Vec<Redirect> {
        let mut redirects = Vec::new();
        while self.tok.peek_follow().token == Token::Redirect {
            self.collect_redirect(&mut redirects, Ctx::Normal);
        }
        redirects
    }

    fn arith_command(&mut self) -> Node {
        self.tok.next(Ctx::CommandStart);
        let slot = self.tok.current_slot();
        self.redirects = self.trailing_redirects();
        // Read only now, as the original does: after redirects the token object
        // holds a later token, and the node takes that one's span and text.
        let tok = self.tok.slot(slot);
        let body = self.tok.value_of(&tok);
        let expression = LazyArith::new(body, tok.pos + 2, self.source.clone(), self.depth);
        Node { pos: tok.pos, end: tok.end, kind: NodeKind::ArithmeticCommand { expression: Box::new(expression) } }
    }

    fn coproc(pos: usize, name: Option<Word>, body: Node, redirects: Vec<Redirect>) -> Node {
        let end = redirects.last().map_or(body.end, |r| r.end);
        Node { pos, end, kind: NodeKind::Coproc { name: name.map(Box::new), body: Box::new(body), redirects } }
    }

    fn coproc_command(&mut self) -> Node {
        let start = self.tok.next(Ctx::CommandStart);
        let pos = start.pos;
        let t = self.peek(Ctx::CommandStart);
        let simple = |name: Option<Word>, pos: usize, end: usize| Node {
            pos,
            end,
            kind: NodeKind::Command(Box::new(Command { pos, end, name, ..Command::default() })),
        };
        if !matches!(t, Token::Word | Token::Assignment | Token::Redirect) {
            let body = self.pipeline().unwrap_or_else(|| simple(None, pos, start.end));
            let mut all = self.take_redirects();
            all.extend(self.trailing_redirects());
            return Self::coproc(pos, None, body, all);
        }
        let tok = self.tok.next(Ctx::CommandStart);
        let tentative = self.word_of_token(&tok);
        let Some(mut body) = self.pipeline() else {
            let cmd = simple(Some(tentative.clone()), tentative.pos, tentative.end);
            let redirects = self.trailing_redirects();
            return Self::coproc(pos, None, cmd, redirects);
        };
        if let NodeKind::Command(cmd) = &mut body.kind {
            if let Some(name) = cmd.name.take() {
                cmd.suffix.insert(0, name);
            }
            cmd.pos = tentative.pos;
            body.pos = tentative.pos;
            cmd.name = Some(tentative);
            let redirects = self.trailing_redirects();
            return Self::coproc(pos, None, body, redirects);
        }
        let mut all = self.take_redirects();
        all.extend(self.trailing_redirects());
        Self::coproc(pos, Some(tentative), body, all)
    }

    fn subshell(&mut self) -> Node {
        let pos = self.tok.next(Ctx::CommandStart).pos;
        self.subshell_body(pos)
    }

    fn subshell_body(&mut self, pos: usize) -> Node {
        let (end, body);
        if self.syntax_depth == MAX_SYNTAX_NESTING {
            self.error("maximum subshell nesting depth exceeded", pos);
            let close = self.tok.skip_subshell_body();
            if close.is_none() {
                self.error("expected ')' to close subshell", self.tok.pos);
            }
            end = close.unwrap_or(pos);
            self.redirects = self.trailing_redirects();
            body = self.compound_list(Vec::new());
        } else {
            self.syntax_depth += 1;
            let commands = self.list();
            self.syntax_depth -= 1;
            let close = self.accept_end(Token::RParen, Ctx::Normal);
            if close.is_none() {
                self.error("expected ')' to close subshell", self.tok.pos);
            }
            end = close.unwrap_or(pos);
            self.redirects = self.trailing_redirects();
            body = self.compound_list(commands);
        }
        Node { pos, end, kind: NodeKind::Subshell { body: Box::new(body) } }
    }

    fn brace_group(&mut self) -> Node {
        let pos = self.tok.next(Ctx::CommandStart).pos;
        let (end, body);
        if self.syntax_depth == MAX_SYNTAX_NESTING {
            self.error("maximum brace group nesting depth exceeded", pos);
            let close = self.tok.skip_compound_body(Token::RBrace);
            if close.is_none() {
                self.error("expected '}' to close brace group", self.tok.pos);
            }
            end = close.unwrap_or(pos);
            self.redirects = self.trailing_redirects();
            body = self.compound_list(Vec::new());
        } else {
            self.syntax_depth += 1;
            let commands = self.list();
            self.syntax_depth -= 1;
            let close = self.accept_end(Token::RBrace, Ctx::Normal);
            if close.is_none() {
                self.error("expected '}' to close brace group", self.tok.pos);
            }
            end = close.unwrap_or(pos);
            self.redirects = self.trailing_redirects();
            body = self.compound_list(commands);
        }
        Node { pos, end, kind: NodeKind::BraceGroup { body: Box::new(body) } }
    }

    fn branch(&mut self) -> List {
        let commands = self.list();
        self.compound_list(commands)
    }

    fn if_clause(&mut self) -> Node {
        let pos = self.tok.next(Ctx::CommandStart).pos;
        if self.syntax_depth == MAX_SYNTAX_NESTING {
            self.error("maximum if nesting depth exceeded", pos);
            let close = self.tok.skip_compound_body(Token::Fi);
            if close.is_none() {
                self.error("expected 'fi' to close 'if'", self.tok.pos);
            }
            let end = close.unwrap_or(pos);
            self.redirects = self.trailing_redirects();
            let clause = Box::new(self.compound_list(Vec::new()));
            let then = Box::new(self.compound_list(Vec::new()));
            return Node { pos, end, kind: NodeKind::If { clause, then, other: None } };
        }
        self.syntax_depth += 1;
        let mut earlier: Vec<(usize, List, List)> = Vec::new();
        let mut branch_pos = pos;
        let (clause, then) = loop {
            let clause = self.branch();
            self.skip_semi();
            if self.accept(Token::Then, Ctx::CommandStart).is_none() {
                self.error("expected 'then'", self.tok.pos);
            }
            let then = self.branch();
            self.skip_semi();
            let Some(elif) = self.accept(Token::Elif, Ctx::CommandStart) else { break (clause, then) };
            if earlier.len() < MAX_ELIF {
                earlier.push((branch_pos, clause, then));
            } else {
                blow();
            }
            branch_pos = elif.pos;
        };
        let mut other = None;
        if self.accept(Token::Else, Ctx::CommandStart).is_some() {
            let list = self.branch();
            self.skip_semi();
            other = Some(Box::new(Node { pos: list.pos, end: list.end, kind: NodeKind::CompoundList(Box::new(list)) }));
        }
        let close = self.accept_end(Token::Fi, Ctx::CommandStart);
        if close.is_none() {
            self.error("expected 'fi' to close 'if'", self.tok.pos);
        }
        let end = close.unwrap_or(branch_pos);
        self.syntax_depth -= 1;
        self.redirects = self.trailing_redirects();
        let mut node = Node { pos: branch_pos, end, kind: NodeKind::If { clause: Box::new(clause), then: Box::new(then), other } };
        while let Some((pos, clause, then)) = earlier.pop() {
            node = Node { pos, end, kind: NodeKind::If { clause: Box::new(clause), then: Box::new(then), other: Some(Box::new(node)) } };
        }
        node
    }

    /// `[IN word* (';'|NL)]` of `for` and `select`.
    fn in_wordlist(&mut self) -> Vec<Word> {
        let mut wordlist = Vec::new();
        self.skip_newlines(Ctx::CommandStart);
        if self.peek(Ctx::CommandStart) == Token::In {
            self.tok.next(Ctx::CommandStart);
            while self.peek(Ctx::Normal) == Token::Word {
                wordlist.push(self.read_word(Ctx::Normal));
            }
        }
        self.skip_semi();
        self.skip_newlines(Ctx::CommandStart);
        wordlist
    }

    /// The `do … done` of a loop: its end and its commands.
    fn do_group(&mut self, pos: usize, kind: &str, skip_semi: bool) -> (usize, Vec<Statement>) {
        if self.syntax_depth == MAX_SYNTAX_NESTING {
            self.error(&format!("maximum {kind} nesting depth exceeded"), pos);
            let close = self.tok.skip_compound_body(Token::Done);
            if close.is_none() {
                self.error(&format!("expected 'done' to close '{kind}'"), self.tok.pos);
            }
            self.redirects = self.trailing_redirects();
            return (close.unwrap_or(pos), Vec::new());
        }
        self.syntax_depth += 1;
        let body = self.list();
        self.syntax_depth -= 1;
        if skip_semi {
            self.skip_semi();
        }
        let close = self.accept_end(Token::Done, Ctx::CommandStart);
        if close.is_none() {
            self.error(&format!("expected 'done' to close '{kind}'"), self.tok.pos);
        }
        self.redirects = self.trailing_redirects();
        (close.unwrap_or(pos), body)
    }

    fn brace_body(node: Node) -> (usize, Box<List>) {
        match node.kind {
            NodeKind::BraceGroup { body } => (node.end, body),
            _ => (node.end, Box::default()),
        }
    }

    fn for_clause(&mut self) -> Node {
        let pos = self.tok.next(Ctx::CommandStart).pos;
        if self.peek(Ctx::Normal) == Token::LParen {
            return self.cstyle_for(pos);
        }
        let name = Box::new(self.read_word(Ctx::Normal));
        let wordlist = self.in_wordlist();
        let (end, body);
        if self.peek(Ctx::CommandStart) == Token::LBrace {
            let group = self.brace_group();
            (end, body) = Self::brace_body(group);
        } else {
            if self.accept(Token::Do, Ctx::CommandStart).is_none() {
                self.error("expected 'do'", self.tok.pos);
            }
            let (e, commands) = self.do_group(pos, "for", true);
            end = e;
            body = Box::new(self.compound_list(commands));
        }
        Node { pos, end, kind: NodeKind::For { name, wordlist, body } }
    }

    fn cstyle_for(&mut self, pos: usize) -> Node {
        let exprs = self.tok.read_cstyle_for_exprs();
        if self.peek(Ctx::CommandStart) == Token::Semi {
            self.tok.next(Ctx::CommandStart);
        }
        self.skip_newlines(Ctx::CommandStart);
        let (end, body);
        if self.peek(Ctx::CommandStart) == Token::LBrace {
            let group = self.brace_group();
            (end, body) = Self::brace_body(group);
        } else {
            if self.accept(Token::Do, Ctx::CommandStart).is_none() {
                self.error("expected 'do'", self.tok.pos);
            }
            let (e, commands) = self.do_group(pos, "for", false);
            end = e;
            body = Box::new(self.compound_list(commands));
        }
        let [initialize, test, update] = exprs.map(|(text, at)| (!text.is_empty()).then(|| Box::new(LazyArith::new(text, at, self.source.clone(), self.depth))));
        Node { pos, end, kind: NodeKind::ArithmeticFor { initialize, test, update, body } }
    }

    fn while_clause(&mut self, until: bool) -> Node {
        let kind = if until { "until" } else { "while" };
        let pos = self.tok.next(Ctx::CommandStart).pos;
        if self.syntax_depth == MAX_SYNTAX_NESTING {
            self.error(&format!("maximum {kind} nesting depth exceeded"), pos);
            let close = self.tok.skip_compound_body(Token::Done);
            if close.is_none() {
                self.error(&format!("expected 'done' to close '{kind}'"), self.tok.pos);
            }
            let end = close.unwrap_or(pos);
            self.redirects = self.trailing_redirects();
            let clause = Box::new(self.compound_list(Vec::new()));
            let body = Box::new(self.compound_list(Vec::new()));
            return Node { pos, end, kind: NodeKind::While { until, clause, body } };
        }
        self.syntax_depth += 1;
        let clause = Box::new(self.branch());
        self.skip_semi();
        if self.accept(Token::Do, Ctx::CommandStart).is_none() {
            self.error("expected 'do'", self.tok.pos);
        }
        let body = self.list();
        self.skip_semi();
        let close = self.accept_end(Token::Done, Ctx::CommandStart);
        if close.is_none() {
            self.error(&format!("expected 'done' to close '{kind}'"), self.tok.pos);
        }
        let end = close.unwrap_or(pos);
        self.syntax_depth -= 1;
        self.redirects = self.trailing_redirects();
        let body = Box::new(self.compound_list(body));
        Node { pos, end, kind: NodeKind::While { until, clause, body } }
    }

    fn case_clause(&mut self) -> Node {
        let pos = self.tok.next(Ctx::CommandStart).pos;
        let word = Box::new(self.read_word(Ctx::Normal));
        self.skip_newlines(Ctx::CommandStart);
        if self.accept(Token::In, Ctx::CommandStart).is_none() {
            self.error("expected 'in' after 'case' word", self.tok.pos);
        }
        self.skip_newlines(Ctx::CommandStart);
        if self.syntax_depth == MAX_SYNTAX_NESTING {
            self.error("maximum case nesting depth exceeded", pos);
            let close = self.tok.skip_compound_body(Token::Esac);
            if close.is_none() {
                self.error("expected 'esac' to close 'case'", self.tok.pos);
            }
            let end = close.unwrap_or(pos);
            self.redirects = self.trailing_redirects();
            return Node { pos, end, kind: NodeKind::Case { word, items: Vec::new() } };
        }
        self.syntax_depth += 1;
        let mut items = Vec::new();
        let mut t = self.peek(Ctx::CommandStart);
        while t != Token::Esac && t != Token::Eof {
            let item_pos = self.tok.peek(Ctx::Normal).pos;
            self.accept(Token::LParen, Ctx::Normal);
            let mut pattern = Vec::new();
            t = self.peek(Ctx::Normal);
            while t != Token::RParen && t != Token::Eof {
                if t != Token::Pipe {
                    let tok = self.tok.next(Ctx::Normal);
                    pattern.push(self.word_of_token(&tok));
                } else {
                    self.tok.next(Ctx::Normal);
                }
                t = self.peek(Ctx::Normal);
            }
            let rparen = self.accept_end(Token::RParen, Ctx::Normal);
            let commands = self.list();
            let mut item_end = rparen.unwrap_or(item_pos);
            if let Some(last) = commands.last() {
                item_end = last.end;
            }
            let body = self.compound_list(commands);
            let mut item = CaseItem { pos: item_pos, end: item_end, pattern, body, terminator: None };
            t = self.peek(Ctx::CommandStart);
            if matches!(t, Token::DoubleSemi | Token::SemiAmp | Token::DoubleSemiAmp) {
                let term = self.tok.next(Ctx::CommandStart);
                item.terminator = Some(match term.token {
                    Token::DoubleSemi => ";;",
                    Token::SemiAmp => ";&",
                    _ => ";;&",
                });
                item.end = term.end;
            }
            items.push(item);
            self.skip_newlines(Ctx::CommandStart);
            t = self.peek(Ctx::CommandStart);
        }
        let close = self.accept_end(Token::Esac, Ctx::CommandStart);
        if close.is_none() {
            self.error("expected 'esac' to close 'case'", self.tok.pos);
        }
        let end = close.unwrap_or(pos);
        self.syntax_depth -= 1;
        self.redirects = self.trailing_redirects();
        Node { pos, end, kind: NodeKind::Case { word, items } }
    }

    fn select_clause(&mut self) -> Node {
        let pos = self.tok.next(Ctx::CommandStart).pos;
        let name = Box::new(self.read_word(Ctx::Normal));
        let wordlist = self.in_wordlist();
        let (end, body);
        if self.peek(Ctx::CommandStart) == Token::LBrace {
            let group = self.brace_group();
            (end, body) = Self::brace_body(group);
        } else {
            if self.accept(Token::Do, Ctx::CommandStart).is_none() {
                self.error("expected 'do'", self.tok.pos);
            }
            let (e, commands) = self.do_group(pos, "select", true);
            end = e;
            body = Box::new(self.compound_list(commands));
        }
        Node { pos, end, kind: NodeKind::Select { name, wordlist, body } }
    }

    fn test_command(&mut self) -> Node {
        let pos = self.tok.next(Ctx::CommandStart).pos;
        let mut test = Test { nodes: Vec::new(), root: 0 };
        test.root = self.test_or(&mut test.nodes);
        let close = self.accept_end(Token::DblRBracket, Ctx::TestMode);
        if close.is_none() {
            self.error("expected ']]' to close '[['", self.tok.pos);
        }
        let end = close.unwrap_or(pos);
        self.redirects = self.trailing_redirects();
        Node { pos, end, kind: NodeKind::TestCommand { expression: Box::new(test) } }
    }

    fn test_push(nodes: &mut Vec<TestNode>, pos: usize, end: usize, kind: TestKind) -> usize {
        nodes.push(TestNode { pos, end, kind });
        nodes.len() - 1
    }

    fn test_span(nodes: &[TestNode], id: usize) -> (usize, usize) {
        nodes.get(id).map_or((0, 0), |n| (n.pos, n.end))
    }

    fn test_logical(&mut self, nodes: &mut Vec<TestNode>, and: bool) -> usize {
        let operator = if and { Token::And } else { Token::Or };
        let mut left = if and { self.test_not(nodes) } else { self.test_logical(nodes, true) };
        while self.peek(Ctx::TestMode) == operator {
            self.tok.next(Ctx::TestMode);
            let right = if and { self.test_not(nodes) } else { self.test_logical(nodes, true) };
            let pos = Self::test_span(nodes, left).0;
            let end = Self::test_span(nodes, right).1;
            left = Self::test_push(nodes, pos, end, TestKind::Logical { and, left, right });
        }
        left
    }

    fn test_or(&mut self, nodes: &mut Vec<TestNode>) -> usize {
        self.test_logical(nodes, false)
    }

    fn test_negation(&mut self) -> bool {
        let t = self.tok.peek(Ctx::TestMode);
        self.keyword_word(&t, "!")
    }

    fn test_not(&mut self, nodes: &mut Vec<TestNode>) -> usize {
        let mut positions = Vec::new();
        while self.test_negation() {
            positions.push(self.tok.next(Ctx::TestMode).pos);
        }
        let mut expression = self.test_primary(nodes);
        while let Some(pos) = positions.pop() {
            let end = Self::test_span(nodes, expression).1;
            expression = Self::test_push(nodes, pos, end, TestKind::Not { operand: expression });
        }
        expression
    }

    fn test_primary(&mut self, nodes: &mut Vec<TestNode>) -> usize {
        if self.peek(Ctx::TestMode) == Token::LParen {
            let open = self.tok.next(Ctx::TestMode).pos;
            if self.syntax_depth == MAX_SYNTAX_NESTING {
                self.error("maximum test group nesting depth exceeded", open);
                let close = self.tok.skip_test_group();
                if close.is_none() {
                    self.error("expected ')' to close test group", self.tok.pos);
                }
                let end = close.unwrap_or(open);
                let operand = Word::lazy(U::new(), open, open, self.source.clone(), Resolver::Word, self.depth);
                let inner = Self::test_push(nodes, open, open, TestKind::Unary { operator: u("-n"), operand });
                return Self::test_push(nodes, open, end, TestKind::Group { expression: inner });
            }
            self.syntax_depth += 1;
            let expression = self.test_or(nodes);
            self.syntax_depth -= 1;
            let close = self.accept_end(Token::RParen, Ctx::TestMode);
            if close.is_none() {
                self.error("expected ')' to close test group", self.tok.pos);
            }
            let end = close.unwrap_or(open);
            return Self::test_push(nodes, open, end, TestKind::Group { expression });
        }
        let first = self.tok.next(Ctx::TestMode);
        let value = self.tok.value_of(&first);
        if first.keyword_eligible && one_of(&value, &UNARY_TEST_OPS) && self.peek(Ctx::TestMode) == Token::Word {
            let operand = self.read_word(Ctx::TestMode);
            let end = operand.end;
            return Self::test_push(nodes, first.pos, end, TestKind::Unary { operator: value, operand });
        }
        let next = self.tok.peek(Ctx::TestMode);
        if next.token == Token::Word && next.keyword_eligible && one_of(&self.tok.value_of(&next), &BINARY_TEST_OPS) {
            let op_tok = self.tok.next(Ctx::TestMode);
            let operator = self.tok.value_of(&op_tok);
            let right = if operator == u("=~") {
                let (pos, end) = self.tok.read_test_regex_word();
                let text = slice(&self.source, pos, end).to_vec();
                Word::lazy(text, pos, end, self.source.clone(), Resolver::Embedded, self.depth)
            } else {
                self.read_word(Ctx::TestMode)
            };
            let left = self.word_from_span(&first);
            let end = right.end;
            return Self::test_push(nodes, first.pos, end, TestKind::Binary { operator, left, right });
        }
        let word = self.word_from_span(&first);
        let end = word.end;
        Self::test_push(nodes, first.pos, end, TestKind::Unary { operator: u("-n"), operand: word })
    }

    fn function_def(&mut self) -> Node {
        let pos = self.tok.next(Ctx::CommandStart).pos;
        let name = Box::new(self.read_word(Ctx::Normal));
        let body;
        if self.peek(Ctx::CommandStart) == Token::LParen {
            let open = self.tok.next(Ctx::CommandStart).pos;
            if self.peek(Ctx::CommandStart) == Token::RParen {
                self.tok.next(Ctx::CommandStart);
                self.skip_newlines(Ctx::CommandStart);
                body = self.command_as_body();
            } else {
                body = self.subshell_body(open);
            }
        } else {
            self.skip_newlines(Ctx::CommandStart);
            body = self.command_as_body();
        }
        let redirects = self.take_redirects();
        let end = redirects.last().map_or(body.end, |r| r.end);
        Node { pos, end, kind: NodeKind::Function { name, body: Box::new(body), redirects } }
    }

    fn simple_command_or_function(&mut self) -> Node {
        let mut prefix = Vec::new();
        let mut redirects = Vec::new();
        let pos = self.tok.peek(Ctx::CommandStart).pos;
        let mut last_end = pos;
        let mut ctx = Ctx::CommandStart;
        loop {
            match self.peek(ctx) {
                Token::Assignment => {
                    let assignment = self.tok.next(ctx);
                    last_end = assignment.end;
                    let parsed = self.parse_assignment(&assignment);
                    prefix.push(parsed);
                }
                Token::Redirect => {
                    self.collect_redirect(&mut redirects, ctx);
                    last_end = redirects.last().map_or(last_end, |r| r.end);
                }
                _ => break,
            }
            ctx = Ctx::CommandPrefix;
        }
        let command = |name: Option<Word>, prefix, suffix, redirects, end| Node {
            pos,
            end,
            kind: NodeKind::Command(Box::new(Command { pos, end, name, prefix, suffix, redirects })),
        };
        if self.peek(Ctx::Normal) != Token::Word {
            return command(None, prefix, Vec::new(), redirects, last_end);
        }
        let name = self.read_word(Ctx::Normal);
        last_end = name.end;
        if self.peek(Ctx::Normal) == Token::LParen {
            self.tok.next(Ctx::Normal);
            if self.peek(Ctx::Normal) == Token::RParen {
                self.tok.next(Ctx::Normal);
                self.skip_newlines(Ctx::CommandStart);
                let body = self.command_as_body();
                let redirects = self.take_redirects();
                let end = redirects.last().map_or(body.end, |r| r.end);
                return Node { pos: name.pos, end, kind: NodeKind::Function { name: Box::new(name), body: Box::new(body), redirects } };
            }
        }
        let mut suffix = Vec::new();
        loop {
            match self.peek(Ctx::Normal) {
                Token::Word | Token::Assignment => {
                    let w = self.read_word(Ctx::Normal);
                    last_end = w.end;
                    suffix.push(w);
                }
                Token::Redirect => {
                    self.collect_redirect(&mut redirects, Ctx::Normal);
                    last_end = redirects.last().map_or(last_end, |r| r.end);
                }
                _ => break,
            }
        }
        command(Some(name), prefix, suffix, redirects, last_end)
    }

    fn collect_redirect(&mut self, redirects: &mut Vec<Redirect>, ctx: Ctx) {
        let t = self.tok.next(ctx);
        let value = self.tok.value_of(&t);
        let heredoc = value == u("<<") || value == u("<<-");
        let known = ["<", ">", ">>", "<<", "<<-", "<<<", "<>", "<&", ">&", ">|", "&>", "&>>"];
        let content = Rc::new(RefCell::new(t.content.clone()));
        let heredoc_body = Rc::new(RefCell::new(Heredoc::default()));
        let descriptor = (t.has_descriptor && t.variable_name.is_none()).then(|| {
            let digits = self.source.iter().skip(t.pos).take_while(|c| (48..=57).contains(*c));
            digits.fold(0u64, |n, &c| n.saturating_mul(10).saturating_add(u64::from(c - 48)))
        });
        let mut target = None;
        if t.target_end > t.target_pos {
            let resolver = if heredoc { Resolver::Heredoc(t.content.clone().unwrap_or_default()) } else { Resolver::Word };
            let text = slice(&self.source, t.target_pos, t.target_end).to_vec();
            target = Some(Word::lazy(text, t.target_pos, t.target_end, self.source.clone(), resolver, self.depth));
        } else {
            self.error("expected redirect target", t.target_pos);
        }
        if target.is_some() && heredoc {
            self.tok.register_heredoc_target(content.clone(), heredoc_body.clone());
        }
        redirects.push(Redirect {
            pos: t.pos,
            end: t.end,
            operator: if one_of(&value, &known) { value } else { u(">") },
            target,
            has_descriptor: t.has_descriptor,
            variable_name: t.variable_name.clone(),
            content,
            descriptor,
            heredoc: heredoc_body,
        });
    }

    fn command_as_body(&mut self) -> Node {
        match self.peek(Ctx::CommandStart) {
            Token::LBrace => {
                let Some(_frame) = enter() else { return self.empty_body() };
                self.brace_group()
            }
            Token::LParen => {
                let Some(_frame) = enter() else { return self.empty_body() };
                self.subshell()
            }
            _ => match self.command() {
                Some(node) => node,
                None => self.empty_body(),
            },
        }
    }

    fn empty_body(&mut self) -> Node {
        let p = self.tok.pos;
        Node { pos: p, end: p, kind: NodeKind::CompoundList(Box::new(List { pos: p, end: p, commands: Vec::new() })) }
    }

    fn read_word(&mut self, ctx: Ctx) -> Word {
        let tok = self.tok.next(ctx);
        self.word_of_token(&tok)
    }

    fn word_of_token(&mut self, tok: &Tok) -> Word {
        let text = if tok.raw { self.tok.value_of(tok) } else { slice(&self.source, tok.pos, tok.end).to_vec() };
        Word::lazy(text, tok.pos, tok.end, self.source.clone(), Resolver::Word, self.depth)
    }

    /// `toWordFromPosEnd` with the token's own span.
    fn word_from_span(&mut self, tok: &Tok) -> Word {
        self.word_of_token(tok)
    }

    fn parse_assignment(&mut self, tok: &Tok) -> Assignment {
        let text = if tok.raw { self.tok.value_of(tok) } else { slice(&self.source, tok.pos, tok.end).to_vec() };
        let mut result = Assignment { pos: tok.pos, end: tok.end, text: text.clone(), ..Assignment::default() };
        let Some(eq) = tok.assignment_operator_pos.and_then(|p| p.checked_sub(tok.pos)).filter(|&e| e > 0) else {
            return result;
        };
        let at = |i: usize| text.get(i).copied().unwrap_or(0);
        let mut name_end = eq;
        let mut append_pos = eq;
        while append_pos >= 2 && at(append_pos - 2) == 0x5c && at(append_pos - 1) == 0x0a {
            append_pos -= 2;
        }
        if append_pos >= 1 && at(append_pos - 1) == 0x2b {
            result.append = true;
            name_end = append_pos - 1;
        }
        let mut index = None;
        if let Some(bracket) = text.iter().position(|&c| c == u16::from(b'[')) {
            if bracket > 0 && bracket < name_end {
                if let Some(close) = slice(&text, 0, eq + 1).iter().rposition(|&c| c == u16::from(b']')) {
                    if close > bracket {
                        index = Some((bracket, slice(&text, bracket + 1, close).to_vec()));
                        name_end = bracket;
                    }
                }
            }
        }
        let raw_name = slice(&text, 0, name_end);
        let mut name = U::new();
        let mut i = 0;
        while let Some(&c) = raw_name.get(i) {
            if c == 0x5c && raw_name.get(i + 1) == Some(&0x0a) {
                i += 2;
                continue;
            }
            name.push(c);
            i += 1;
        }
        result.name = Some(name);
        if let Some((bracket, index)) = index {
            let index_pos = tok.pos + bracket + 1;
            let index_end = index_pos + index.len();
            if has_embedded_word_structure(&self.source, index_pos, index_end) {
                result.index_word = Some(Word::lazy(index.clone(), index_pos, index_end, self.source.clone(), Resolver::Embedded, self.depth));
            }
            result.index = Some(index);
        }
        let value_start = eq + 1;
        if value_start < text.len() && at(value_start) == 0x28 && text.last() == Some(&0x29) {
            result.array = Some(self.parse_array_elements(tok.pos + value_start + 1, tok.end.saturating_sub(1)));
        } else {
            let value = slice(&text, value_start, text.len()).to_vec();
            result.value = Some(Word::lazy(value, tok.pos + value_start, tok.end, self.source.clone(), Resolver::Word, self.depth));
        }
        result
    }

    fn parse_array_elements(&mut self, start: usize, end: usize) -> Vec<Word> {
        let mut lexer = Lexer::new(self.source.clone(), start, end);
        let mut elements = Vec::new();
        loop {
            let t = lexer.next(Ctx::Normal);
            match t.token {
                Token::Eof => break,
                Token::Word | Token::Assignment => {
                    let text = if t.raw { lexer.value_of(&t) } else { slice(&self.source, t.pos, t.end).to_vec() };
                    elements.push(Word::lazy(text, t.pos, t.end, self.source.clone(), Resolver::Word, self.depth));
                }
                _ => {}
            }
        }
        elements
    }

    fn compound_list(&mut self, commands: Vec<Statement>) -> List {
        let p = self.tok.pos;
        let pos = commands.first().map_or(p, |c| c.pos);
        let end = commands.last().map_or(p, |c| c.end);
        List { pos, end, commands }
    }
}
