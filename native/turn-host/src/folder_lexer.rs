//! A shell line as the guard reads it: its commands, the values of its words and its globs.

use crate::folder_places::{user_home, FOLD_CASE, WINDOWS, is_absolute};
use crate::folder_guard::rx;
use regex::Regex;
use std::collections::HashMap;
use std::sync::OnceLock;

pub(crate) const MAX_VALUES: usize = 64;

#[derive(Default)]
pub(crate) struct Word {
    pub(crate) text: String,
    pub(crate) raw: String,
    pub(crate) quoted: bool,
    /// It holds a wildcard or an expansion outside quotes, which the shell expands before the command sees it.
    pub(crate) bare: bool,
    pub(crate) subs: Vec<String>,
}

#[derive(Default)]
pub(crate) struct Cmd {
    pub(crate) id: usize,
    pub(crate) words: Vec<Word>,
    pub(crate) redirects: Vec<Word>,
    pub(crate) heredocs: Vec<String>,
    pub(crate) piped: bool,
}

/// The index past the `)` or backtick that closes what starts at `from`.
pub(crate) fn closing(s: &[char], from: usize, open: char, close: char) -> usize {
    let mut depth = 1;
    let mut quote = None;
    let mut i = from;
    while i < s.len() {
        let c = s[i];
        if c == '\\' {
            i += 2;
            continue;
        }
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
        } else if c == '\'' || c == '"' {
            quote = Some(c);
        } else if c == close {
            depth -= 1;
            if depth == 0 {
                return i;
            }
        } else if c == open && open != close {
            depth += 1;
        }
        i += 1;
    }
    s.len()
}

pub(crate) fn slice(s: &[char], from: usize, to: usize) -> String {
    let to = to.min(s.len());
    s[from.min(to)..to].iter().collect()
}

#[derive(Default)]
pub(crate) struct Lexer {
    out: Vec<Cmd>,
    cmd: Cmd,
    word: Option<Word>,
    redirect: bool,
    pending: Vec<(String, usize)>,
    heredoc_next: bool,
}

impl Lexer {
    fn add(&mut self, text: &str, raw: &str) -> &mut Word {
        let word = self.word.get_or_insert_with(Word::default);
        word.text.push_str(text);
        word.raw.push_str(raw);
        word
    }

    fn push(&mut self, c: char) {
        let s = c.to_string();
        self.add(&s, &s);
    }

    fn end_word(&mut self) {
        let Some(word) = self.word.take() else { return };
        if self.heredoc_next {
            self.pending.push((word.text, self.cmd.id));
            self.heredoc_next = false;
        } else if self.redirect {
            self.cmd.redirects.push(word);
        } else {
            self.cmd.words.push(word);
        }
        self.redirect = false;
    }

    fn end_command(&mut self, piped: bool) {
        self.end_word();
        self.cmd.piped = piped;
        let next = Cmd { id: self.cmd.id + 1, ..Cmd::default() };
        let cmd = std::mem::replace(&mut self.cmd, next);
        if !cmd.words.is_empty() || !cmd.redirects.is_empty() || self.pending.iter().any(|p| p.1 == cmd.id) {
            self.out.push(cmd);
        }
    }
}

/// The simple commands of a line. `text` of a word is what the shell hands over
/// (quotes and escapes removed, variables still written), `raw` the same with
/// backslashes kept, for the shells where they separate folders.
pub(crate) fn commands_of(line: &str) -> Vec<Cmd> {
    let s: Vec<char> = line.chars().collect();
    let at = |i: usize| s.get(i).copied();
    let mut lx = Lexer::default();
    let mut i = 0;
    while i < s.len() {
        let c = s[i];
        let next = at(i + 1);
        if c == '\\' {
            if next == Some('\n') {
                i += 2;
                continue;
            }
            let n = next.map(String::from).unwrap_or_default();
            lx.add(&n, &format!("\\{n}"));
            i += 1;
        } else if c == '$' && next == Some('\'') {
            lx.add("", "").quoted = true;
            i += 2;
            while i < s.len() && s[i] != '\'' {
                if s[i] != '\\' {
                    lx.push(s[i]);
                } else {
                    let ahead = slice(&s, i + 1, i + 7);
                    let hex = rx!(r"^x([0-9a-fA-F]{1,2})|^([0-7]{1,3})|^u([0-9a-fA-F]{1,4})").captures(&ahead);
                    if let Some(hex) = hex {
                        let (digits, radix) = match (hex.get(1), hex.get(2), hex.get(3)) {
                            (_, Some(o), _) => (o.as_str(), 8),
                            (Some(x), _, _) => (x.as_str(), 16),
                            (_, _, u) => (u.map_or("", |m| m.as_str()), 16),
                        };
                        if let Some(ch) = u32::from_str_radix(digits, radix).ok().and_then(char::from_u32) {
                            lx.push(ch);
                        }
                        i += hex[0].len();
                    } else {
                        i += 1;
                        if let Some(e) = at(i) {
                            lx.push(match e {
                                'n' => '\n',
                                't' => '\t',
                                'r' => '\r',
                                other => other,
                            });
                        }
                    }
                }
                i += 1;
            }
        } else if c == '\'' {
            let end = (i + 1..s.len()).find(|&j| s[j] == '\'').unwrap_or(s.len());
            let body = slice(&s, i + 1, end);
            lx.add(&body, &body).quoted = true;
            i = end;
        } else if c == '"' {
            lx.add("", "").quoted = true;
            i += 1;
            while i < s.len() && s[i] != '"' {
                let d = s[i];
                if d == '\\' && at(i + 1).is_some_and(|e| "\"\\$`\n".contains(e)) {
                    i += 1;
                    let e = s[i].to_string();
                    lx.add(&e, &format!("\\{e}"));
                } else if d == '`' || (d == '$' && at(i + 1) == Some('(')) {
                    let (open, close, from) = if d == '`' { ('`', '`', i + 1) } else { ('(', ')', i + 2) };
                    let end = closing(&s, from, open, close);
                    let all = slice(&s, i, end + 1);
                    let sub = slice(&s, from, end);
                    lx.add(&all, &all).subs.push(sub);
                    i = end;
                } else {
                    lx.push(d);
                }
                i += 1;
            }
        } else if c == '`' || (matches!(c, '$' | '<' | '>') && next == Some('(')) {
            let (open, close, from) = if c == '`' { ('`', '`', i + 1) } else { ('(', ')', i + 2) };
            let end = closing(&s, from, open, close);
            let all = slice(&s, i, end + 1);
            let sub = slice(&s, from, end);
            lx.add(&all, &all).subs.push(sub);
            i = end;
        } else if c == '$' && next == Some('{') {
            let end = closing(&s, i + 2, '{', '}');
            let all = slice(&s, i, end + 1);
            lx.add(&all, &all).bare = true;
            i = end;
        } else if c == ' ' || c == '\t' || c == '\r' {
            lx.end_word();
        } else if c == '#' && lx.word.is_none() {
            while i + 1 < s.len() && s[i + 1] != '\n' {
                i += 1;
            }
        } else if c == '\n' {
            lx.end_command(false);
            while !lx.pending.is_empty() {
                let (end, into) = lx.pending.remove(0);
                let mut body: Vec<String> = Vec::new();
                while i + 1 < s.len() {
                    let stop = (i + 1..s.len()).find(|&j| s[j] == '\n').unwrap_or(s.len());
                    let text = slice(&s, i + 1, stop);
                    i = stop;
                    if crate::js_text::trim(&text) == end {
                        break;
                    }
                    body.push(text);
                }
                if let Some(cmd) = lx.out.iter_mut().find(|c| c.id == into) {
                    cmd.heredocs.push(body.join("\n"));
                }
            }
        } else if c == '<' && next == Some('<') && at(i + 2) != Some('<') {
            lx.end_word();
            lx.heredoc_next = true;
            i += if at(i + 2) == Some('-') { 2 } else { 1 };
        } else if c == '<' || c == '>' {
            if lx.word.as_ref().is_some_and(|w| w.text.len() == 1 && w.text.as_bytes()[0].is_ascii_digit()) {
                lx.word = None;
            }
            lx.end_word();
            lx.redirect = true;
            while at(i + 1).is_some_and(|e| e == c || e == '&' || e == '|') {
                i += 1;
            }
        } else if c == '&' && next == Some('>') {
            lx.end_word();
        } else if matches!(c, ';' | '&' | '|' | '(' | ')') {
            lx.end_command(c == '|' && next != Some('|'));
            if (c == '|' || c == '&') && next == Some(c) {
                i += 1;
            }
        } else if (c == '{' || c == '}') && lx.word.is_none() && next.is_none_or(|e| e.is_whitespace() || e == ';') {
            lx.end_command(false);
        } else {
            let one = c.to_string();
            let word = lx.add(&one, &one);
            word.bare |= matches!(c, '*' | '?' | '[' | '$');
        }
        i += 1;
    }
    lx.end_command(false);
    lx.out
}

pub(crate) type Vars = HashMap<String, Vec<String>>;

/// `a{b,c}d` and `{1..3}`.
pub(crate) fn braces(s: &str, out: &mut Vec<String>) {
    if out.len() >= MAX_VALUES {
        return;
    }
    let c: Vec<char> = s.chars().collect();
    for i in 0..c.len() {
        if c[i] != '{' || (i > 0 && c[i - 1] == '$') {
            continue;
        }
        let mut depth = 0;
        let mut commas: Vec<usize> = Vec::new();
        for j in i..c.len() {
            if c[j] == '{' {
                depth += 1;
            } else if c[j] == ',' && depth == 1 {
                commas.push(j);
            } else if c[j] == '}' {
                depth -= 1;
                if depth != 0 {
                    continue;
                }
                let inner = slice(&c, i + 1, j);
                let mut options: Vec<String> = Vec::new();
                if !commas.is_empty() {
                    let mut from = i;
                    for &to in commas.iter().chain(std::iter::once(&j)) {
                        options.push(slice(&c, from + 1, to));
                        from = to;
                    }
                } else if let Some(range) = rx!(r"^(-?[0-9]+|[a-zA-Z])\.\.(-?[0-9]+|[a-zA-Z])$").captures(&inner) {
                    let letters = range[1].chars().any(|x| x.is_ascii_alphabetic());
                    let value = |v: &str| if letters { v.chars().next().map(|x| x as i64) } else { v.parse::<i32>().ok().map(i64::from) };
                    if let (Some(a), Some(b)) = (value(&range[1]), value(&range[2])) {
                        for k in 0..=(b - a).abs().min(MAX_VALUES as i64) {
                            let n = a + if b >= a { k } else { -k };
                            options.push(if letters { u32::try_from(n).ok().and_then(char::from_u32).map(String::from).unwrap_or_default() } else { n.to_string() });
                        }
                    }
                }
                if options.is_empty() {
                    break;
                }
                for o in options {
                    braces(&format!("{}{o}{}", slice(&c, 0, i), slice(&c, j + 1, c.len())), out);
                }
                return;
            }
        }
    }
    out.push(s.to_string());
}

/// `~` alone or before a separator.
pub(crate) fn expand_tilde(s: &str, home: &str) -> String {
    match s.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with(['/', '\\']) => format!("{home}{rest}"),
        _ => s.to_string(),
    }
}

/// Every value a word may take: braces, the line's variables, `~`.
pub(crate) fn values(text: &str, vars: &Vars) -> Vec<String> {
    let variable = rx!(r"(?i)\$(?:env:([a-z0-9_]+)|\{env:([a-z0-9_]+)\}|\{([a-z0-9_]+)(?::?[-=]([^}]*))?\}|([a-z0-9_]+))|%([a-z0-9_]+)%");
    let mut out = Vec::new();
    braces(text, &mut out);
    for _ in 0..3 {
        if !out.iter().any(|s| s.contains(['$', '%'])) {
            break;
        }
        let mut next: Vec<String> = Vec::new();
        for s in &out {
            if next.len() >= MAX_VALUES {
                break;
            }
            let Some(m) = variable.captures(s) else {
                next.push(s.clone());
                continue;
            };
            let name = [1, 2, 3, 5, 6].iter().find_map(|&k| m.get(k)).map_or("", |g| g.as_str());
            let loose = m.get(1).is_some() || m.get(2).is_some() || m.get(6).is_some();
            let found = vars
                .get(name)
                .cloned()
                .or_else(|| if loose { vars.get(&name.to_uppercase()).cloned() } else { None })
                .or_else(|| m.get(4).map(|d| vec![d.as_str().to_string()]))
                // Unknown: taken as empty, as the shell does.
                .unwrap_or_else(|| vec![String::new()]);
            let whole = m.get(0).map_or(0..0, |g| g.range());
            next.extend(found.iter().map(|v| format!("{}{v}{}", &s[..whole.start], &s[whole.end..])));
        }
        next.truncate(MAX_VALUES);
        out = next;
    }
    let home = user_home();
    out.iter().map(|s| expand_tilde(s, &home)).collect()
}

/// Git Bash writes `C:\x` as `/c/x`.
pub(crate) fn native(path: &str) -> String {
    let b = path.as_bytes();
    if WINDOWS && b.len() >= 2 && b[0] == b'/' && b[1].is_ascii_alphabetic() && (b.len() == 2 || b[2] == b'/') {
        return format!("{}:{}", b[1] as char, &path[2..]);
    }
    path.to_string()
}

pub(crate) fn under(dir: &str, path: &str) -> String {
    let p = native(path);
    if is_absolute(&p) {
        p
    } else {
        format!("{dir}/{path}")
    }
}

/// A glob of one name, as a test of names. `None` matches nothing.
pub(crate) fn name_test(pattern: &str) -> Option<Regex> {
    let token = rx!(r"\[!?\^?([^\]]*)\]|\*+|\?|[.+^${}()|\\\[\]]");
    let mut source = String::from(if FOLD_CASE { "(?is)^" } else { "(?s)^" });
    let mut end = 0;
    for m in token.captures_iter(pattern) {
        let all = m.get(0)?;
        source.push_str(&regex::escape(&pattern[end..all.start()]));
        end = all.end();
        if let Some(set) = m.get(1) {
            let negated = matches!(all.as_str().as_bytes().get(1), Some(b'!' | b'^'));
            if set.as_str().is_empty() {
                source.push_str(if negated { "." } else { r"[^\s\S]" });
                continue;
            }
            source.push_str(if negated { "[^" } else { "[" });
            for c in set.as_str().chars() {
                if c == '-' {
                    source.push('-');
                } else {
                    source.push_str(&regex::escape(&c.to_string()));
                }
            }
            source.push(']');
        } else if all.as_str().starts_with('*') {
            source.push_str(".*");
        } else if all.as_str() == "?" {
            source.push('.');
        } else {
            source.push_str(&regex::escape(all.as_str()));
        }
    }
    source.push_str(&regex::escape(&pattern[end..]));
    source.push('$');
    Regex::new(&source).ok()
}

pub(crate) fn has_glob(s: &str) -> bool {
    s.contains(['*', '?', '['])
}

/// A wildcard takes a hidden name only when it starts with the dot itself.
pub(crate) fn glob_matches(pattern: &str, name: &str) -> bool {
    (!name.starts_with('.') || pattern.starts_with('.')) && name_test(pattern).is_some_and(|re| re.is_match(name))
}

pub(crate) fn trim_sep(dir: &str) -> &str {
    dir.strip_suffix(['/', '\\']).unwrap_or(dir)
}

