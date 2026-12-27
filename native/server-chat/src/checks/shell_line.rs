//! `server/lib/shell-line.ts`: the simple commands of a plain chain, with every
//! word literal. Bun parses with `unbash`; this reads the small grammar the
//! reviewer accepts and answers `None` for everything else, which the caller
//! treats as «not known». Where the two could differ this one refuses.

#[derive(Debug, Clone, PartialEq)]
pub struct LineCommand {
    pub words: Vec<String>,
    /// Part of a pipe: it runs in a shell of its own.
    pub piped: bool,
    /// Its input is the command before it in the pipe.
    pub fed: bool,
}

#[derive(Debug, Clone, PartialEq)]
enum Token {
    /// The value after quoting, and whether the word starts as an assignment.
    Word(String, bool),
    /// `;` or a newline.
    End,
    Newline,
    AndOr,
    Pipe,
}

const RESERVED: [&str; 19] = [
    "if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "function", "select", "time", "!", "{", "}", "coproc",
];

/// A piece written outside quotes, as it is in the line: no glob, no brace expansion, no `~` to expand.
fn plain_segment(raw: &str, starts_word: bool) -> bool {
    let checked = if starts_word && raw.starts_with("~/") { &raw[1..] } else { raw };
    let mut before: Option<char> = None;
    for c in checked.chars() {
        // A `~` after a letter or a digit is git's (`HEAD~1`).
        if matches!(c, '*' | '?' | '[') || (c == '~' && !before.is_some_and(|b| b.is_ascii_alphanumeric() || b == '_' || b == '^')) {
            return false;
        }
        before = Some(c);
    }
    let brace = raw.find('{').and_then(|open| raw[open..].rfind('}').map(|close| &raw[open..open + close]));
    !brace.is_some_and(|inner| inner.contains(',') || inner.contains(".."))
}

#[derive(Default)]
struct Word {
    value: String,
    /// The unquoted piece being read.
    raw: String,
    started: bool,
    quoted: bool,
    assignment: bool,
}

impl Word {
    fn close_segment(&mut self) -> Option<()> {
        if !self.raw.is_empty() {
            let starts_word = self.value.len() == self.raw.len() && !self.quoted;
            if !plain_segment(&self.raw, starts_word) {
                return None;
            }
            self.raw.clear();
        }
        Some(())
    }

    fn plain(&mut self, c: char) {
        self.started = true;
        self.value.push(c);
        self.raw.push(c);
    }
}

fn is_name(text: &str) -> bool {
    let name = text.strip_suffix('+').unwrap_or(text);
    let name = name.split_once('[').map_or(name, |(head, _)| head);
    name.chars().next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_') && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// The target of a redirection, which must be written plainly.
fn redirect_target(chars: &[char], at: &mut usize) -> String {
    while matches!(chars.get(*at), Some(' ' | '\t')) {
        *at += 1;
    }
    let mut target = String::new();
    while let Some(&c) = chars.get(*at).filter(|c| !matches!(c, ' ' | '\t' | '\n' | ';' | '&' | '|' | '<' | '>')) {
        target.push(c);
        *at += 1;
    }
    target
}

fn tokens(line: &str) -> Option<Vec<Token>> {
    let chars: Vec<char> = line.chars().collect();
    let mut out = Vec::new();
    let mut word = Word::default();
    let mut at = 0;
    macro_rules! flush {
        () => {
            if word.started {
                word.close_segment()?;
                let done = std::mem::take(&mut word);
                out.push(Token::Word(done.value, done.assignment));
            }
        };
    }
    while let Some(&c) = chars.get(at) {
        let next = chars.get(at + 1).copied();
        at += 1;
        match c {
            ' ' | '\t' => flush!(),
            '\n' => {
                flush!();
                out.push(Token::Newline);
            }
            ';' => {
                flush!();
                out.push(Token::End);
            }
            '&' if next == Some('&') => {
                flush!();
                out.push(Token::AndOr);
                at += 1;
            }
            '|' if next == Some('|') => {
                flush!();
                out.push(Token::AndOr);
                at += 1;
            }
            '|' if next != Some('&') => {
                flush!();
                out.push(Token::Pipe);
            }
            '>' => {
                // `2>&1` and `2>/dev/null` write no file; a number stuck to `>` is the descriptor.
                if word.started && !word.quoted && word.value.chars().all(|d| d.is_ascii_digit()) {
                    word = Word::default();
                }
                flush!();
                let duplicate = next == Some('&');
                if duplicate {
                    at += 1;
                }
                let target = redirect_target(&chars, &mut at);
                let harmless = if duplicate { target == "1" || target == "2" } else { target == "/dev/null" };
                if !harmless {
                    return None;
                }
            }
            '#' if !word.started => {
                while chars.get(at).is_some_and(|c| *c != '\n') {
                    at += 1;
                }
            }
            '\'' => {
                word.close_segment()?;
                (word.started, word.quoted) = (true, true);
                loop {
                    let q = *chars.get(at)?;
                    at += 1;
                    if q == '\'' {
                        break;
                    }
                    word.value.push(q);
                }
            }
            '"' => {
                word.close_segment()?;
                (word.started, word.quoted) = (true, true);
                loop {
                    let q = *chars.get(at)?;
                    at += 1;
                    match q {
                        '"' => break,
                        '$' | '`' => return None,
                        '\\' => {
                            let escaped = *chars.get(at)?;
                            at += 1;
                            match escaped {
                                '"' | '\\' | '$' | '`' => word.value.push(escaped),
                                '\n' => {}
                                other => word.value.extend(['\\', other]),
                            }
                        }
                        other => word.value.push(other),
                    }
                }
            }
            '\\' => match next? {
                '\n' => at += 1,
                // The raw text is what is judged: an escaped glob is refused all the same.
                escaped => {
                    word.started = true;
                    word.value.push(escaped);
                    word.raw.extend(['\\', escaped]);
                    at += 1;
                }
            },
            '$' | '`' | '(' | ')' | '<' | '&' | '|' => return None,
            '=' => {
                if !word.quoted && !word.assignment && is_name(&word.value) {
                    word.assignment = true;
                }
                word.plain('=');
            }
            other => word.plain(other),
        }
    }
    flush!();
    Some(out)
}

/// The commands of a line made only of `&&`, `||`, `;`, newlines and `|`.
pub fn line_commands(line: &str) -> Option<Vec<LineCommand>> {
    let mut found: Vec<LineCommand> = Vec::new();
    let mut words: Vec<String> = Vec::new();
    let mut piped = false;
    // An operator still waiting for its right side.
    let mut open = false;
    for token in tokens(line)?.into_iter().chain([Token::Newline]) {
        match token {
            Token::Word(value, assignment) => {
                if words.is_empty() && (assignment || RESERVED.contains(&value.as_str()) || value == "[[") {
                    return None;
                }
                words.push(value);
                open = false;
            }
            Token::Pipe => {
                if words.is_empty() {
                    return None;
                }
                found.push(LineCommand { words: std::mem::take(&mut words), piped: true, fed: piped });
                (piped, open) = (true, true);
            }
            Token::AndOr | Token::End | Token::Newline => {
                if words.is_empty() {
                    // Blank lines are fine, and so is a newline after an operator.
                    if token == Token::Newline {
                        continue;
                    }
                    return None;
                }
                found.push(LineCommand { words: std::mem::take(&mut words), piped, fed: piped });
                piped = false;
                open = token == Token::AndOr;
            }
        }
    }
    (!found.is_empty() && !open).then_some(found)
}

/// git accepts a long option in any unambiguous abbreviation: `--exe` is `--exec`.
pub fn uses_long_option(args: &[&str], names: &[&str]) -> bool {
    args.iter().any(|a| {
        let name = a.split('=').next().unwrap_or(a);
        name.starts_with("--") && name.len() > 2 && names.iter().any(|n| n.starts_with(name))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(line: &str) -> Option<Vec<Vec<String>>> {
        line_commands(line).map(|c| c.into_iter().map(|c| c.words).collect())
    }

    #[test]
    fn a_plain_chain_is_read() {
        let commands = line_commands("cd '/a b' && git log --format=\"%h %s\" 2>&1 | head -3 # done\n ls >/dev/null;").unwrap();
        assert_eq!(commands.len(), 4);
        assert_eq!(commands[0].words, ["cd", "/a b"]);
        assert_eq!(commands[1].words, ["git", "log", "--format=%h %s"]);
        assert_eq!((commands[1].piped, commands[1].fed, commands[2].fed, commands[3].piped), (true, false, true, false));
        assert_eq!(words("git show HEAD~1 HEAD@{1} ~/x a\\ b").unwrap()[0], ["git", "show", "HEAD~1", "HEAD@{1}", "~/x", "a b"]);
        assert_eq!(words("a &&\n b").unwrap().len(), 2);
    }

    #[test]
    fn everything_else_is_not_known() {
        for line in [
            "", "ls *.rs", "cat $HOME/x", "echo \"$(rm x)\"", "echo `id`", "a > f", "a >> /dev/null", "a < f", "a << EOF", "a &", "a |& b", "a &>f", "(a)", "a; ; b",
            "a &&", "| a", "X=1 a", "if a; then b; fi", "! a", "cat ~root/x", "cat ~", "cat a.~x", "echo {a,b}", "cat 'x", "cat [a]", "cat \\*", "$'x'",
        ] {
            assert_eq!(line_commands(line), None, "{line:?}");
        }
        assert!(uses_long_option(&["--exe=sh"], &["--exec"]) && !uses_long_option(&["--"], &["--exec"]));
    }
}
