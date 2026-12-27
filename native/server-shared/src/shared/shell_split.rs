//! `shared/shell-split.ts`: a shell script as the programs it runs. Not a shell:
//! it respects quotes, `$( )`, comments, redirections and heredoc bodies, runs
//! and expands nothing, and any string gives some answer.

use std::sync::LazyLock;

use fancy_regex::Regex;

use crate::shared::views_util::{js_trim, utf16_head};

#[derive(Debug, Clone, Default)]
pub(crate) struct ShellStage {
    /// The program and its words, without their quotes; a `$VAR` stays as written.
    pub words: Vec<String>,
    /// The next stage reads this one's output.
    pub piped: bool,
    /// The body of the heredoc this program reads.
    pub heredoc: Option<String>,
    /// The file the output goes to.
    pub writes_to: Option<String>,
}

const MAX_COMMAND: usize = 20_000;
/// Marks, in the script, where heredoc number N was: no command carries it.
const HEREDOC_MARK: char = '\u{1}';
/// In front of a name the script defines as a function (`name() { … }`).
pub(crate) const FUNCTION_MARK: char = '\u{2}';

static HEREDOC: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?<!<)<<-?[\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1"#).expect("a constant pattern"));

/// Takes the heredoc bodies out of a script: a body is data, not commands.
fn take_heredocs(script: &str) -> (String, Vec<String>) {
    let mut bodies = Vec::new();
    let lines: Vec<&str> = script.split('\n').collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        let Ok(Some(open)) = HEREDOC.captures(line) else {
            out.push(line.to_string());
            i += 1;
            continue;
        };
        let (matched, delimiter) = (open.get(0).map_or("", |m| m.as_str()), open.get(2).map_or("", |m| m.as_str()));
        let mut j = i + 1;
        let mut body = Vec::new();
        while j < lines.len() && js_trim(lines[j]) != delimiter {
            body.push(lines[j]);
            j += 1;
        }
        out.push(line.replacen(matched, &format!(" {HEREDOC_MARK}{} ", bodies.len()), 1));
        bodies.push(body.join("\n"));
        i = j + 1;
    }
    (out.join("\n"), bodies)
}

/// Where the substitution opened at `i` ends: `` `…` ``, `$( … )`, `<( … )`.
fn end_of_substitution(script: &[char], i: usize) -> usize {
    if script[i] == '`' {
        return script[i + 1..].iter().position(|c| *c == '`').map_or(script.len(), |at| i + 1 + at);
    }
    let mut depth = 0i64;
    for (j, c) in script.iter().enumerate().skip(i) {
        if *c == '(' {
            depth += 1;
        } else if *c == ')' {
            depth -= 1;
            if depth == 0 {
                return j;
            }
        }
    }
    script.len()
}

fn end_of_quote(script: &[char], i: usize) -> usize {
    let quote = script[i];
    let mut j = i + 1;
    while j < script.len() && script[j] != quote {
        j += if quote == '"' && script[j] == '\\' { 2 } else { 1 };
    }
    j
}

/// What the next word is, when it is not an argument.
#[derive(Clone, Copy, PartialEq)]
enum Target {
    /// A file to write.
    Out,
    /// A redirection nobody reads.
    Other,
}

#[derive(Default)]
struct Splitter {
    bodies: Vec<String>,
    stages: Vec<ShellStage>,
    stage: ShellStage,
    word: Option<String>,
    target: Option<Target>,
}

impl Splitter {
    fn push(&mut self, c: char) {
        self.word.get_or_insert_with(String::new).push(c);
    }

    fn append(&mut self, text: &[char]) {
        self.word.get_or_insert_with(String::new).extend(text);
    }

    fn end_word(&mut self) {
        let Some(word) = self.word.take() else { return };
        if let Some(number) = word.strip_prefix(HEREDOC_MARK) {
            let number = if number.is_empty() { Some(0) } else { number.parse::<usize>().ok() };
            self.stage.heredoc = number.and_then(|n| self.bodies.get(n).cloned());
        } else if self.target == Some(Target::Out) {
            if !word.starts_with("/dev/") {
                self.stage.writes_to = Some(word);
            }
        } else if self.target.is_none() {
            self.stage.words.push(word);
        }
        self.target = None;
    }

    fn end_stage(&mut self, piped: bool) {
        self.end_word();
        self.target = None;
        let mut stage = std::mem::take(&mut self.stage);
        if !stage.words.is_empty() || stage.heredoc.is_some() || stage.writes_to.as_deref().is_some_and(|w| !w.is_empty()) {
            stage.piped = piped;
            self.stages.push(stage);
        }
    }
}

pub(crate) fn split_shell(source: &str) -> Vec<ShellStage> {
    let (script, bodies) = take_heredocs(&utf16_head(source, MAX_COMMAND));
    let script: Vec<char> = script.chars().collect();
    let len = script.len();
    let mut s = Splitter { bodies, ..Splitter::default() };
    let mut i = 0;
    while i < len {
        let c = script[i];
        let next = script.get(i + 1).copied();
        match c {
            '\\' => {
                if next != Some('\n') {
                    let word = s.word.get_or_insert_with(String::new);
                    word.extend(next);
                }
                i += 1;
            }
            '\'' | '"' => {
                let end = end_of_quote(&script, i);
                s.append(&script[i + 1..end.min(len)]);
                i = end;
            }
            '`' => {
                let end = end_of_substitution(&script, i);
                s.append(&script[i..(end + 1).min(len)]);
                i = end;
            }
            '$' | '<' if next == Some('(') => {
                let end = end_of_substitution(&script, i);
                s.append(&script[i..(end + 1).min(len)]);
                i = end;
            }
            '#' if s.word.is_none() => {
                while i + 1 < len && script[i + 1] != '\n' {
                    i += 1;
                }
            }
            '(' if next == Some(')') && s.word.is_some() => {
                if let Some(word) = s.word.as_mut() {
                    word.insert(0, FUNCTION_MARK);
                }
                s.end_stage(false);
                i += 1;
            }
            '\n' | ';' | '(' | ')' => s.end_stage(false),
            '&' => {
                if next == Some('>') {
                    s.end_word();
                    s.target = Some(Target::Out);
                    i += if script.get(i + 2) == Some(&'>') { 2 } else { 1 };
                } else {
                    s.end_stage(false);
                    if next == Some('&') {
                        i += 1;
                    }
                }
            }
            '|' => {
                s.end_stage(next != Some('|'));
                if next == Some('|') || next == Some('&') {
                    i += 1;
                }
            }
            '>' => {
                let descriptor = s.word.as_deref().filter(|w| w.len() == 1 && w.as_bytes()[0].is_ascii_digit()).map(str::to_string);
                if descriptor.is_some() {
                    s.word = None;
                }
                s.end_word();
                if script.get(i + 1) == Some(&'>') {
                    i += 1;
                }
                if script.get(i + 1) == Some(&'&') {
                    i += 1;
                    while script.get(i + 1).is_some_and(|c| c.is_ascii_digit() || *c == '-') {
                        i += 1;
                    }
                } else {
                    s.target = Some(if descriptor.as_deref() == Some("2") { Target::Other } else { Target::Out });
                }
            }
            '<' => {
                s.end_word();
                s.target = Some(Target::Other);
                if next == Some('<') {
                    i += 2;
                }
            }
            ' ' | '\t' => s.end_word(),
            _ => s.push(c),
        }
        i += 1;
    }
    s.end_stage(false);
    s.stages
}
