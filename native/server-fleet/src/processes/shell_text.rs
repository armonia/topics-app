//! `lib/shell-exec-text.ts`: the text a shell actually executes out of a command
//! line. A state tokenizer, not a parser.

use super::js_space;

const SHELLS: [&str; 5] = ["bash", "sh", "zsh", "dash", "ksh"];
const MAX_DEPTH: usize = 6;
const SEPARATORS: &[char] = &[';', '&', '|', '(', ')', '{', '}', '\n', '`'];

fn is_shell(word: &str) -> bool {
    let word = word.trim_end_matches('/');
    SHELLS.contains(&word.rsplit('/').next().unwrap_or_default())
}

fn segment(tail: &str) -> impl Iterator<Item = &str> {
    tail.rsplit(SEPARATORS).next().unwrap_or_default().split(js_space).filter(|w| !w.is_empty())
}

/// Is the next string code the shell runs (`bash -lc `, `eval `)?
fn exec_context(tail: &str) -> bool {
    let words: Vec<&str> = segment(tail).collect();
    let Some((last, before)) = words.split_last() else { return false };
    if *last == "eval" {
        return true;
    }
    let flag = last.strip_prefix('-').and_then(|f| f.strip_suffix('c')).is_some_and(|f| f.chars().all(|c| c.is_ascii_alphabetic()));
    flag && before.iter().any(|w| is_shell(w))
}

/// Is the current segment a shell: its heredoc body is code.
fn shell_fed(tail: &str) -> bool {
    segment(tail).any(is_shell)
}

/// Bodies of `$( )` (not `$(( ))`) and backticks.
fn substitutions(text: &[char]) -> Vec<Vec<char>> {
    let mut found = Vec::new();
    let mut i = 0;
    let at = |i: usize| text.get(i).copied();
    while i < text.len() {
        if at(i) == Some('$') && at(i + 1) == Some('(') && at(i + 2) == Some('(') {
            i += 3;
            continue;
        }
        if at(i) == Some('$') && at(i + 1) == Some('(') {
            let mut depth = 1;
            let mut j = i + 2;
            while j < text.len() && depth > 0 {
                match text[j] {
                    '(' => depth += 1,
                    ')' => depth -= 1,
                    _ => {}
                }
                j += 1;
            }
            found.push(text[i + 2..if depth == 0 { j - 1 } else { j }].to_vec());
            i = j;
            continue;
        }
        if at(i) == Some('`') {
            let Some(j) = find(text, '`', i + 1) else { break };
            found.push(text[i + 1..j].to_vec());
            i = j + 1;
            continue;
        }
        if at(i) == Some('\\') {
            i += 1;
        }
        i += 1;
    }
    found
}

fn find(text: &[char], needle: char, from: usize) -> Option<usize> {
    text.get(from..)?.iter().position(|c| *c == needle).map(|p| p + from)
}

struct Heredoc {
    delimiter: String,
    dash: bool,
    keep: bool,
    quoted: bool,
}

/// `shellExecText`.
pub fn shell_exec_text(source: &str) -> String {
    let source: Vec<char> = source.chars().collect();
    let mut out = String::new();
    walk(&source, 0, &mut out);
    out
}

/// The last 400 UTF-16 units written, which is all a context question reads.
fn tail(out: &str) -> &str {
    let mut units = 0;
    for (at, c) in out.char_indices().rev() {
        units += c.len_utf16();
        if units > 400 {
            return &out[at + c.len_utf8()..];
        }
    }
    out
}

fn walk(source: &[char], depth: usize, out: &mut String) {
    if depth > MAX_DEPTH {
        return;
    }
    let inner = |text: &[char]| {
        let mut s = String::new();
        walk(text, depth + 1, &mut s);
        s
    };
    // `out` is this level's alone: its tail never sees the caller's text.
    let start = out.len();
    let n = source.len();
    let at = |i: usize| source.get(i).copied();
    let index_from = |needle: char, from: usize| find(source, needle, from).unwrap_or(n);
    let mut pending: Vec<Heredoc> = Vec::new();
    let mut i = 0;
    while i < n {
        let c = source[i];
        if c == '\\' {
            if at(i + 1) == Some('\n') {
                out.push(' ');
            } else {
                out.extend(&source[i..n.min(i + 2)]);
            }
            i += 2;
        } else if c == '\'' {
            let j = index_from('\'', i + 1);
            let body = &source[i + 1..j];
            if exec_context(tail(&out[start..])) {
                let text = inner(body);
                out.push(' ');
                out.push_str(&text);
                out.push(' ');
            } else {
                out.push_str("\"\"");
            }
            i = j + 1;
        } else if c == '"' {
            let mut j = i + 1;
            let mut raw = Vec::new();
            while j < n && source[j] != '"' {
                if source[j] == '\\' && j + 1 < n {
                    raw.extend_from_slice(&source[j..j + 2]);
                    j += 2;
                } else {
                    raw.push(source[j]);
                    j += 1;
                }
            }
            if exec_context(tail(&out[start..])) {
                let mut plain = Vec::with_capacity(raw.len());
                let mut k = 0;
                while k < raw.len() {
                    if raw[k] == '\\' && raw.get(k + 1).is_some_and(|c| matches!(c, '"' | '\\' | '$' | '`')) {
                        k += 1;
                    }
                    plain.push(raw[k]);
                    k += 1;
                }
                let text = inner(&plain);
                out.push(' ');
                out.push_str(&text);
                out.push(' ');
            } else {
                out.push_str("\"\"");
                for sub in substitutions(&raw) {
                    let text = inner(&sub);
                    out.push_str(&format!(" ; {text} ; "));
                }
            }
            i = j + 1;
        } else if c == '#' && (i == 0 || " \t\n;&|(".contains(source[i - 1])) {
            i = index_from('\n', i);
        } else if c == '<' && at(i + 1) == Some('<') && at(i + 2) != Some('<') {
            let mut j = i + 2;
            let dash = at(j) == Some('-');
            if dash {
                j += 1;
            }
            while matches!(at(j), Some(' ' | '\t')) {
                j += 1;
            }
            let mut quoted = matches!(at(j), Some('\'' | '"'));
            let delimiter: String = if quoted {
                let quote = source[j];
                let k = index_from(quote, j + 1);
                let text = source[(j + 1).min(k)..k].iter().collect();
                j = k + 1;
                text
            } else {
                let word: Vec<char> = source[j.min(n)..].iter().copied().take_while(|c| !(js_space(*c) || ";&|()<>".contains(*c))).collect();
                quoted = word.iter().any(|c| matches!(c, '\\' | '\'' | '"'));
                j += word.len();
                word.into_iter().filter(|c| !matches!(c, '\\' | '\'' | '"')).collect()
            };
            let keep = shell_fed(tail(&out[start..]));
            pending.push(Heredoc { delimiter, dash, keep, quoted });
            out.push(' ');
            i = j;
        } else if c == '\n' && !pending.is_empty() {
            out.push('\n');
            i += 1;
            for heredoc in std::mem::take(&mut pending) {
                let mut body: Vec<String> = Vec::new();
                while i < n {
                    let k = index_from('\n', i);
                    let line: String = source[i..k].iter().collect();
                    i = (k + 1).min(n);
                    let matched = if heredoc.dash { line.trim_start_matches('\t') } else { line.as_str() };
                    if matched == heredoc.delimiter {
                        break;
                    }
                    body.push(line);
                }
                let text: Vec<char> = body.join("\n").chars().collect();
                if heredoc.keep {
                    let text = inner(&text);
                    out.push_str(&text);
                    out.push('\n');
                } else if !heredoc.quoted {
                    for sub in substitutions(&text) {
                        let text = inner(&sub);
                        out.push_str(&text);
                        out.push('\n');
                    }
                }
            }
        } else {
            out.push(c);
            i += 1;
        }
    }
}
