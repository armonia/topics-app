//! `lib/command-redirect.ts`: the file a command sends its own stdout to, read
//! the way the shell would read it and without running anything.
//!
//! Paths are resolved by the POSIX rules.

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum StdoutTarget {
    File { path: String, append: bool },
    Unresolved { target: String, reason: &'static str },
}

#[derive(Debug, Clone)]
struct Word {
    text: String,
    dynamic: Option<&'static str>,
    tilde: bool,
}

#[derive(Debug, Clone)]
struct Redirect {
    fd: Option<f64>,
    op: &'static str,
}

#[derive(Debug, Clone)]
enum Token {
    Word(Word),
    Op(&'static str),
    Redir(Redirect),
}

const KEYWORDS: [&str; 10] = ["{", "}", "!", "if", "then", "else", "elif", "while", "until", "do"];

fn is_space(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\r')
}

fn ends_word(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\r' | '\n' | ';' | '&' | '|' | '(' | ')' | '<' | '>')
}

struct Source(Vec<char>);

impl Source {
    fn at(&self, i: usize) -> char {
        self.0.get(i).copied().unwrap_or('\0')
    }

    fn len(&self) -> usize {
        self.0.len()
    }

    fn find(&self, c: char, from: usize) -> Option<usize> {
        (from..self.len()).find(|i| self.0[*i] == c)
    }

    fn slice(&self, from: usize, to: usize) -> String {
        let to = to.min(self.len());
        self.0[from.min(to)..to].iter().collect()
    }

    fn starts_with(&self, text: &str, at: usize) -> bool {
        text.chars().enumerate().all(|(k, c)| self.0.get(at + k) == Some(&c))
    }

    /// The index after the bracket that closes the one opened at `start`.
    fn skip_balanced(&self, start: usize, open: char, close: char) -> usize {
        let mut depth = 0i64;
        let mut i = start;
        while i < self.len() {
            let c = self.0[i];
            if c == '\\' {
                i += 2;
                continue;
            }
            if c == '\'' {
                i = self.find('\'', i + 1).unwrap_or(self.len()) + 1;
                continue;
            }
            if c == '"' {
                i = self.skip_double_quoted(i + 1);
                continue;
            }
            if c == '`' {
                i = self.skip_backtick(i + 1);
                continue;
            }
            if c == open {
                depth += 1;
            } else if c == close {
                depth -= 1;
                if depth == 0 {
                    return i + 1;
                }
            }
            i += 1;
        }
        self.len()
    }

    fn skip_double_quoted(&self, from: usize) -> usize {
        let mut i = from;
        while i < self.len() {
            if self.0[i] == '\\' {
                i += 2;
            } else if self.0[i] == '$' && self.at(i + 1) == '(' {
                i = self.skip_balanced(i + 1, '(', ')');
            } else if self.0[i] == '`' {
                i = self.skip_backtick(i + 1);
            } else if self.0[i] == '"' {
                return i + 1;
            } else {
                i += 1;
            }
        }
        self.len()
    }

    fn skip_backtick(&self, from: usize) -> usize {
        let mut i = from;
        while i < self.len() {
            if self.0[i] == '\\' {
                i += 2;
            } else if self.0[i] == '`' {
                return i + 1;
            } else {
                i += 1;
            }
        }
        self.len()
    }
}

#[derive(Default)]
struct Tokens {
    out: Vec<Token>,
    heredocs: Vec<(String, bool)>,
    expect_delimiter: Option<bool>,
}

impl Tokens {
    fn push(&mut self, token: Token) {
        if let Token::Word(word) = &token {
            if let Some(strip_tabs) = self.expect_delimiter.take() {
                self.heredocs.push((word.text.clone(), strip_tabs));
            }
        }
        self.out.push(token);
    }

    fn redirect(&mut self, s: &Source, i: usize, fd: Option<f64>) -> usize {
        const OPS: [&str; 10] = [">>", ">|", ">&", "<<<", "<<-", "<<", "<&", "<>", ">", "<"];
        let op = OPS.into_iter().find(|o| s.starts_with(o, i)).unwrap_or(">");
        self.push(Token::Redir(Redirect { fd, op }));
        if op == "<<" || op == "<<-" {
            self.expect_delimiter = Some(op == "<<-");
        }
        i + op.len()
    }
}

fn tokenize(s: &Source) -> Vec<Token> {
    let mut t = Tokens::default();
    let mut i = 0;
    while i < s.len() {
        let c = s.0[i];
        let next = s.at(i + 1);
        if is_space(c) {
            i += 1;
        } else if c == '\\' && next == '\n' {
            i += 2;
        } else if c == '\n' {
            t.out.push(Token::Op("\n"));
            i += 1;
            // The bodies of the heredocs opened on this line are not commands.
            for (delimiter, strip_tabs) in std::mem::take(&mut t.heredocs) {
                while i < s.len() {
                    let end = s.find('\n', i);
                    let line = s.slice(i, end.unwrap_or(s.len()));
                    i = end.map_or(s.len(), |e| e + 1);
                    let line = if strip_tabs { line.trim_start_matches('\t') } else { &line };
                    if line == delimiter {
                        break;
                    }
                }
            }
        } else if c == '#' {
            while i < s.len() && s.0[i] != '\n' {
                i += 1;
            }
        } else if c == ';' {
            t.push(Token::Op(";"));
            i += if next == ';' { 2 } else { 1 };
        } else if c == '&' {
            if next == '&' {
                t.push(Token::Op("&&"));
                i += 2;
            } else if next == '>' {
                let append = s.at(i + 2) == '>';
                t.push(Token::Redir(Redirect { fd: None, op: if append { "&>>" } else { "&>" } }));
                i += if append { 3 } else { 2 };
            } else {
                t.push(Token::Op("&"));
                i += 1;
            }
        } else if c == '|' {
            if next == '|' || next == '&' {
                t.push(Token::Op(if next == '|' { "||" } else { "|&" }));
                i += 2;
            } else {
                t.push(Token::Op("|"));
                i += 1;
            }
        } else if c == '(' {
            // `(( … ))` at the head of a command is arithmetic.
            let head = matches!(t.out.last(), None | Some(Token::Op(_)));
            if next == '(' && head {
                i = s.skip_balanced(i, '(', ')');
            } else {
                t.push(Token::Op("("));
                i += 1;
            }
        } else if c == ')' {
            t.push(Token::Op(")"));
            i += 1;
        } else if (c == '>' || c == '<') && next == '(' {
            i = s.skip_balanced(i + 1, '(', ')');
            t.push(Token::Word(Word { text: String::new(), dynamic: Some("variable"), tilde: false }));
        } else if c == '>' || c == '<' {
            i = t.redirect(s, i, None);
        } else {
            // A number right against `>`/`<` is the redirect's descriptor.
            let mut digits = 0;
            while digits < 12 && s.at(i + digits).is_ascii_digit() {
                digits += 1;
            }
            if digits > 0 && digits < 12 && matches!(s.at(i + digits), '<' | '>') {
                let fd = s.slice(i, i + digits).parse::<f64>().ok();
                i = t.redirect(s, i + digits, fd);
                continue;
            }
            let (word, after) = read_word(s, i);
            i = after;
            t.push(Token::Word(word));
        }
    }
    t.out
}

fn read_word(s: &Source, mut i: usize) -> (Word, usize) {
    static SUBSTITUTION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\\[^\n\r\u{2028}\u{2029}]").expect("static pattern"));
    static ESCAPED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"\\(["\\$`])"#).expect("static pattern"));
    let mut text = String::new();
    let mut dynamic: Option<&'static str> = None;
    let tilde = s.at(i) == '~';
    while i < s.len() && !ends_word(s.0[i]) {
        let ch = s.0[i];
        let next = s.at(i + 1);
        if ch == '\\' {
            if next != '\n' && i + 1 < s.len() {
                text.push(next);
            }
            i += 2;
        } else if ch == '\'' {
            let end = s.find('\'', i + 1);
            text.push_str(&s.slice(i + 1, end.unwrap_or(s.len())));
            i = end.map_or(s.len(), |e| e + 1);
        } else if ch == '$' && next == '\'' {
            let mut j = i + 2;
            while j < s.len() && s.0[j] != '\'' {
                if s.0[j] == '\\' {
                    j += 1;
                }
                j += 1;
            }
            text.push_str(&s.slice(i + 2, j));
            i = j + 1;
        } else if ch == '"' {
            let end = s.skip_double_quoted(i + 1);
            let inner = s.slice(i + 1, (i + 1).max(end.saturating_sub(1)));
            if SUBSTITUTION.replace_all(&inner, "").contains(['$', '`']) {
                dynamic.get_or_insert("variable");
            }
            text.push_str(&ESCAPED.replace_all(&inner, "$1"));
            i = end;
        } else if ch == '$' {
            dynamic.get_or_insert("variable");
            if next == '(' {
                i = s.skip_balanced(i + 1, '(', ')');
            } else if next == '{' {
                i = s.skip_balanced(i + 1, '{', '}');
            } else {
                text.push(ch);
                i += 1;
            }
        } else if ch == '`' {
            dynamic.get_or_insert("variable");
            i = s.skip_backtick(i + 1);
        } else {
            if matches!(ch, '*' | '?' | '[') {
                dynamic.get_or_insert("pattern");
            }
            text.push(ch);
            i += 1;
        }
    }
    (Word { text, dynamic, tilde }, i)
}

fn is_descriptor(text: &str) -> bool {
    text == "-" || (!text.is_empty() && text.chars().all(|c| c.is_ascii_digit()))
}

fn is_stdout_redirect(r: &Redirect, target: &Word) -> bool {
    if r.op == "&>" || r.op == "&>>" {
        return r.fd.is_none();
    }
    if r.fd.is_some_and(|fd| fd != 1.0) {
        return false;
    }
    if matches!(r.op, ">" | ">>" | ">|") {
        return true;
    }
    r.op == ">&" && target.dynamic.is_none() && !is_descriptor(&target.text)
}

/// `path.posix.normalize`.
fn normalize(path: &str) -> String {
    let absolute = path.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|p| *p != "..") {
                    parts.pop();
                } else if !absolute {
                    parts.push("..");
                }
            }
            other => parts.push(other),
        }
    }
    let mut out = parts.join("/");
    if out.is_empty() && !absolute {
        out.push('.');
    }
    if !out.is_empty() && path.ends_with('/') {
        out.push('/');
    }
    if absolute {
        out.insert(0, '/');
    }
    out
}

fn resolve(base: &str, path: &str) -> String {
    let joined = if path.starts_with('/') { path.to_string() } else { format!("{base}/{path}") };
    let joined = if joined.starts_with('/') {
        joined
    } else {
        let cwd = std::env::current_dir().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default();
        format!("{cwd}/{joined}")
    };
    let out = normalize(&joined);
    if out.len() > 1 {
        out.trim_end_matches('/').to_string()
    } else {
        out
    }
}

/// `~` and `~/…` on the home; `~user` is somebody else's.
fn expand_tilde(w: &Word, home: &str) -> Option<String> {
    if !w.tilde {
        return Some(w.text.clone());
    }
    if w.text == "~" {
        return Some(home.to_string());
    }
    let rest = w.text.strip_prefix("~/")?;
    let joined = [home, rest].into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join("/");
    Some(normalize(&joined))
}

fn is_flag(text: &str) -> bool {
    text.len() > 1 && text.starts_with('-') && text[1..].chars().all(|c| "LPe@".contains(c))
}

fn cd_target(cwd: Option<&str>, args: &[Word], home: &str) -> Option<String> {
    let Some(arg) = args.iter().find(|a| !is_flag(&a.text)) else { return Some(home.to_string()) };
    if arg.dynamic.is_some() || arg.text == "-" {
        return None;
    }
    let path = expand_tilde(arg, home)?;
    if path.starts_with('/') {
        return Some(path);
    }
    cwd.filter(|c| !c.is_empty()).map(|c| resolve(c, &path))
}

fn resolve_target(word: &Word, append: bool, dir: Option<&str>, home: &str) -> Option<StdoutTarget> {
    let raw = &word.text;
    if let Some(reason) = word.dynamic {
        let target = if raw.is_empty() { "?".to_string() } else { raw.clone() };
        return Some(StdoutTarget::Unresolved { target, reason });
    }
    let Some(path) = expand_tilde(word, home) else { return Some(StdoutTarget::Unresolved { target: raw.clone(), reason: "variable" }) };
    if path.is_empty() {
        return None;
    }
    if path.starts_with('/') {
        return (path != "/dev" && !path.starts_with("/dev/")).then_some(StdoutTarget::File { path, append });
    }
    Some(match dir.filter(|d| !d.is_empty()) {
        Some(dir) => StdoutTarget::File { path: resolve(dir, &path), append },
        None => StdoutTarget::Unresolved { target: raw.clone(), reason: "cwd" },
    })
}

fn appends(flag: &str) -> bool {
    let cluster = flag.strip_prefix('-').is_some_and(|rest| {
        let letters: Vec<char> = rest.chars().take_while(char::is_ascii_lowercase).collect();
        letters.contains(&'a')
    });
    cluster || flag == "--append"
}

struct Walk<'a> {
    home: &'a str,
    cwd: Option<String>,
    found: Vec<StdoutTarget>,
    words: Vec<Word>,
    outs: Vec<(Redirect, Word)>,
}

impl Walk<'_> {
    fn end_command(&mut self) {
        let name = self.words.first().map(|w| if w.dynamic.is_some() { String::new() } else { w.text.clone() });
        let redirected = self.outs.iter().any(|(r, target)| is_stdout_redirect(r, target));
        if name.as_deref() == Some("tee") && redirected {
            let append = self.words.iter().skip(1).any(|w| appends(&w.text));
            for w in self.words.iter().skip(1) {
                if !w.text.starts_with('-') || w.dynamic.is_some() {
                    self.found.extend(resolve_target(w, append, self.cwd.as_deref(), self.home));
                }
            }
        }
        for (r, target) in &self.outs {
            if is_stdout_redirect(r, target) {
                let append = r.op == ">>" || r.op == "&>>";
                self.found.extend(resolve_target(target, append, self.cwd.as_deref(), self.home));
            }
        }
        if name.as_deref() == Some("cd") {
            self.cwd = cd_target(self.cwd.as_deref(), &self.words[1..], self.home);
        }
        self.words.clear();
        self.outs.clear();
    }
}

fn is_assignment(text: &str) -> bool {
    let Some((name, _)) = text.split_once('=') else { return false };
    name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// The file `command`, run in `cwd`, sends its own stdout to; `None` when the
/// stdout reaches the log (or goes to `/dev`).
pub fn stdout_target_of(command: &str, cwd: &str, home: &str) -> Option<StdoutTarget> {
    let tokens = tokenize(&Source(command.chars().collect()));
    let mut walk = Walk { home, cwd: Some(cwd.to_string()), found: Vec::new(), words: Vec::new(), outs: Vec::new() };
    let mut subshells: Vec<Option<String>> = Vec::new();
    let mut in_test = false;
    let mut k = 0;
    while k < tokens.len() {
        let token = &tokens[k];
        k += 1;
        if in_test {
            if matches!(token, Token::Word(w) if w.text == "]]") {
                in_test = false;
            }
            continue;
        }
        match token {
            Token::Word(word) => {
                if walk.words.is_empty() && word.dynamic.is_none() {
                    if word.text == "[[" {
                        in_test = true;
                        continue;
                    }
                    if KEYWORDS.contains(&word.text.as_str()) || word.text == "time" || is_assignment(&word.text) {
                        continue;
                    }
                }
                walk.words.push(word.clone());
            }
            Token::Redir(redirect) => {
                let Some(Token::Word(target)) = tokens.get(k) else { continue };
                k += 1;
                if !redirect.op.starts_with('<') {
                    walk.outs.push((redirect.clone(), target.clone()));
                }
            }
            Token::Op(op) => {
                walk.end_command();
                if *op == "(" {
                    subshells.push(walk.cwd.clone());
                } else if *op == ")" {
                    if let Some(previous) = subshells.pop() {
                        walk.cwd = previous;
                    }
                }
            }
        }
    }
    walk.end_command();
    walk.found.iter().find(|t| matches!(t, StdoutTarget::File { .. })).or_else(|| walk.found.first()).cloned()
}
