//! A shell command read as words and operators (`live-shell.ts`). Part of
//! `live_checkout.rs`.

pub(super) enum Part {
    Lit { text: String, quoted: bool },
    Var(String),
    Sub { tokens: Vec<Token>, text: String },
    /// An expansion nothing here can know.
    Odd { text: String, subs: Vec<Vec<Token>> },
}

pub(super) enum Token {
    Op(String),
    Word(Vec<Part>),
    /// The word after `>`, `<` and the like.
    Target(Vec<Part>),
    Here(Vec<Part>),
    Doc { body: String, subs: Vec<Vec<Token>> },
}

#[derive(Clone, Copy, PartialEq)]
enum Redirect {
    None,
    Target,
    Here,
    Doc,
}

struct Pending {
    delimiter: String,
    tabs: bool,
    expand: bool,
    at: usize,
}

struct Reader {
    tokens: Vec<Token>,
    parts: Option<Vec<Part>>,
    redirect: Redirect,
    strip_tabs: bool,
    pending: Vec<Pending>,
}

impl Reader {
    fn add(&mut self, part: Part) {
        self.parts.get_or_insert_with(Vec::new).push(part);
    }

    fn lit(&mut self, text: &str, quoted: bool) {
        if let Some(Part::Lit { text: last, quoted: was }) = self.parts.as_mut().and_then(|p| p.last_mut()) {
            if *was == quoted {
                last.push_str(text);
                return;
            }
        }
        self.add(Part::Lit { text: text.to_string(), quoted });
    }

    fn flush(&mut self) {
        let Some(parts) = self.parts.take() else { return };
        match self.redirect {
            Redirect::Doc => {
                let delimiter = parts
                    .iter()
                    .map(|p| match p {
                        Part::Lit { text, .. } => text.clone(),
                        Part::Var(name) => format!("${name}"),
                        _ => String::new(),
                    })
                    .collect();
                let expand = !parts.iter().any(|p| matches!(p, Part::Lit { quoted: true, .. }));
                self.pending.push(Pending { delimiter, tabs: self.strip_tabs, expand, at: self.tokens.len() });
                self.tokens.push(Token::Doc { body: String::new(), subs: Vec::new() });
            }
            Redirect::Target => self.tokens.push(Token::Target(parts)),
            Redirect::Here => self.tokens.push(Token::Here(parts)),
            Redirect::None => self.tokens.push(Token::Word(parts)),
        }
        self.redirect = Redirect::None;
    }
}

fn starts(src: &[char], at: usize, text: &str) -> bool {
    text.chars().enumerate().all(|(k, c)| src.get(at + k) == Some(&c))
}

fn slice(src: &[char], from: usize, to: usize) -> String {
    src[from.min(src.len())..to.clamp(from.min(src.len()), src.len())].iter().collect()
}

fn name_at(src: &[char], from: usize) -> Option<String> {
    src.get(from).filter(|c| c.is_ascii_alphabetic() || **c == '_')?;
    Some(src[from..].iter().take_while(|c| c.is_ascii_alphanumeric() || **c == '_').collect())
}

pub(super) fn is_name(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    name_at(&chars, 0).is_some_and(|name| name == text)
}

fn substitution(reader: &mut Reader, src: &[char], start: usize, open: usize, end: char, depth: usize) -> usize {
    // Deeper than any real command: left unread, so the caller doubts it.
    let (tokens, stop) = if depth > 24 { (Vec::new(), src.len()) } else { read(src, open, Some(end), depth + 1) };
    reader.add(Part::Sub { tokens, text: slice(src, start, stop) });
    stop
}

fn substitutions_in(text: &[char], depth: usize) -> Vec<Vec<Token>> {
    let mut out = Vec::new();
    let mut at = 0;
    while at < text.len() && depth <= 24 {
        if text[at] == '\\' {
            at += 2;
            continue;
        }
        let open = if starts(text, at, "$(") && text.get(at + 2) != Some(&'(') { 2 } else if text[at] == '`' { 1 } else { 0 };
        if open == 0 {
            at += 1;
            continue;
        }
        let (tokens, end) = read(text, at + open, Some(if open == 2 { ')' } else { '`' }), depth + 1);
        out.push(tokens);
        at = end.max(at + 1);
    }
    out
}

/// The expansion at `i`; where the text goes on.
fn dollar(reader: &mut Reader, src: &[char], i: usize, quoted: bool, depth: usize) -> usize {
    let next = src.get(i + 1).copied().unwrap_or('\0');
    if next == '(' && src.get(i + 2) != Some(&'(') {
        return substitution(reader, src, i, i + 2, ')', depth);
    }
    if next == '(' || next == '{' {
        let (open, close) = if next == '(' { ('(', ')') } else { ('{', '}') };
        let mut level = 0i32;
        let mut end = i + 1;
        while end < src.len() {
            if src[end] == open {
                level += 1;
            } else if src[end] == close {
                level -= 1;
                if level == 0 {
                    break;
                }
            }
            end += 1;
        }
        let inner = slice(src, i + 2, end);
        if next == '{' && is_name(&inner) {
            reader.add(Part::Var(inner));
        } else {
            let chars: Vec<char> = inner.chars().collect();
            reader.add(Part::Odd { text: slice(src, i, end + 1), subs: substitutions_in(&chars, depth) });
        }
        return end + 1;
    }
    if let Some(name) = name_at(src, i + 1) {
        let after = i + name.len() + 1;
        reader.add(Part::Var(name));
        return after;
    }
    if next == '$' {
        reader.lit("0", quoted);
        return i + 2;
    }
    if !quoted && next == '\'' {
        let mut end = i + 2;
        while end < src.len() && src[end] != '\'' {
            end += if src[end] == '\\' { 2 } else { 1 };
        }
        reader.add(Part::Odd { text: slice(src, i, end + 1), subs: Vec::new() });
        return end + 1;
    }
    if !quoted && next == '"' {
        return i + 1;
    }
    if next.is_ascii_digit() || "@*#?!-".contains(next) {
        reader.add(Part::Odd { text: format!("${next}"), subs: Vec::new() });
        return i + 2;
    }
    reader.lit("$", quoted);
    i + 1
}

fn read_bodies(reader: &mut Reader, src: &[char], mut i: usize, depth: usize) -> usize {
    for doc in std::mem::take(&mut reader.pending) {
        let mut kept: Vec<String> = Vec::new();
        while i < src.len() {
            let stop = src[i..].iter().position(|c| *c == '\n').map(|at| i + at);
            let line = slice(src, i, stop.unwrap_or(src.len()));
            i = stop.map_or(src.len(), |at| at + 1);
            let candidate = if doc.tabs { line.trim_start_matches('\t') } else { &line };
            if candidate.strip_suffix('\r').unwrap_or(candidate) == doc.delimiter {
                break;
            }
            kept.push(line);
        }
        let text = kept.join("\n");
        let found = if doc.expand { substitutions_in(&text.chars().collect::<Vec<_>>(), depth) } else { Vec::new() };
        if let Some(Token::Doc { body, subs }) = reader.tokens.get_mut(doc.at) {
            *body = text;
            *subs = found;
        }
    }
    i
}

fn read(src: &[char], from: usize, closer: Option<char>, depth: usize) -> (Vec<Token>, usize) {
    let mut i = from;
    let mut reader = Reader { tokens: Vec::new(), parts: None, redirect: Redirect::None, strip_tabs: false, pending: Vec::new() };
    let mut parens = 0i32;
    while i < src.len() {
        let c = src[i];
        let next = src.get(i + 1).copied();
        if closer == Some(c) && (c != ')' || parens == 0) {
            reader.flush();
            return (reader.tokens, i + 1);
        }
        match c {
            '\\' => {
                if next != Some('\n') {
                    reader.lit(&next.map(String::from).unwrap_or_default(), true);
                }
                i += 2;
            }
            '\'' => {
                let end = src[i + 1..].iter().position(|c| *c == '\'').map(|at| i + 1 + at);
                reader.lit(&slice(src, i + 1, end.unwrap_or(src.len())), true);
                i = end.map_or(src.len(), |at| at + 1);
            }
            '"' => {
                i += 1;
                reader.lit("", true);
                while i < src.len() && src[i] != '"' {
                    let d = src[i];
                    let escaped = src.get(i + 1).copied().filter(|e| "$`\"\\\n".contains(*e));
                    if let (true, Some(escaped)) = (d == '\\', escaped) {
                        if escaped != '\n' {
                            reader.lit(&escaped.to_string(), true);
                        }
                        i += 2;
                    } else if d == '$' {
                        i = dollar(&mut reader, src, i, true, depth);
                    } else if d == '`' {
                        i = substitution(&mut reader, src, i, i + 1, '`', depth);
                    } else {
                        reader.lit(&d.to_string(), true);
                        i += 1;
                    }
                }
                i += 1;
            }
            '$' => i = dollar(&mut reader, src, i, false, depth),
            '`' => i = substitution(&mut reader, src, i, i + 1, '`', depth),
            // The byte order mark is no blank to bash; reading it as one only refuses more.
            ' ' | '\t' | '\r' | '\u{FEFF}' => {
                reader.flush();
                i += 1;
            }
            '#' if reader.parts.is_none() => {
                while i < src.len() && src[i] != '\n' {
                    i += 1;
                }
            }
            '\n' => {
                reader.flush();
                i = read_bodies(&mut reader, src, i + 1, depth);
                reader.tokens.push(Token::Op("\n".into()));
            }
            '<' | '>' if next == Some('(') => i = substitution(&mut reader, src, i, i + 2, ')', depth),
            _ if c == '<' || c == '>' || (c == '&' && next == Some('>')) => {
                // `2>file`: the digits name a descriptor, they are no word.
                if matches!(reader.parts.as_deref(), Some([Part::Lit { text, .. }]) if !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())) {
                    reader.parts = None;
                }
                reader.flush();
                if starts(src, i, "<<<") {
                    reader.redirect = Redirect::Here;
                    i += 3;
                } else if starts(src, i, "<<") {
                    reader.redirect = Redirect::Doc;
                    reader.strip_tabs = src.get(i + 2) == Some(&'-');
                    i += if reader.strip_tabs { 3 } else { 2 };
                } else {
                    reader.redirect = Redirect::Target;
                    i += 1;
                    while matches!(src.get(i), Some('>' | '&' | '|')) {
                        i += 1;
                    }
                }
            }
            ';' | '&' | '|' | '(' | ')' => {
                reader.flush();
                let two = slice(src, i, i + 2);
                let op = if matches!(two.as_str(), "&&" | "||" | ";;" | "|&") { two } else { c.to_string() };
                if op == "(" {
                    parens += 1;
                }
                if op == ")" {
                    parens -= 1;
                }
                i += op.len();
                reader.tokens.push(Token::Op(op));
            }
            _ => {
                reader.lit(&c.to_string(), false);
                i += 1;
            }
        }
    }
    reader.flush();
    read_bodies(&mut reader, src, src.len(), depth);
    (reader.tokens, src.len())
}

pub(super) fn lex(source: &str) -> Vec<Token> {
    read(&source.chars().collect::<Vec<_>>(), 0, None, 0).0
}
