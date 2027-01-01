//! `inline-scripts.ts` and `shell-inline-code.ts`: the code a line carries as
//! text (`sh -c`, `env -S`, `node -e`, `eval '…'`), written out so that the
//! fixed refusals read what will really run. It over-reads on purpose: an extra
//! argument judged costs nothing.

use crate::guard::js::{self, re};
use crate::shell::{self, parse, s, u, ArithKind, Command, List, Node, NodeKind, Part, Redirect, Script, Statement, TestKind, Word};

const SHELLS: [&str; 8] = ["sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh"];
/// The shells `eval`'d text is written out for.
const INLINE_SHELLS: [&str; 5] = ["sh", "bash", "zsh", "dash", "ksh"];
const CODE_RUNNERS: [&str; 3] = ["node", "bun", "osascript"];
const MAX_DEPTH: usize = 5;

/// The simple commands of a parsed line. `deep` also reads the substitutions
/// inside words: `shell-inline-code.ts` does, `inline-scripts.ts` walks the tree
/// of commands only.
struct Walk<'f> {
    deep: bool,
    found: &'f mut dyn FnMut(&Command),
}

impl Walk<'_> {
    fn script(&mut self, script: &Script) {
        self.statements(&script.commands);
    }

    fn statements(&mut self, statements: &[Statement]) {
        for statement in statements {
            self.statement(statement);
        }
    }

    fn statement(&mut self, statement: &Statement) {
        self.node(&statement.command);
        self.redirects(&statement.redirects);
    }

    fn list(&mut self, list: &List) {
        self.statements(&list.commands);
    }

    fn node(&mut self, node: &Node) {
        let Some(_frame) = shell::enter() else { return };
        match &node.kind {
            NodeKind::Command(command) => {
                (self.found)(command);
                command.name.iter().for_each(|w| self.word(w));
                for assignment in &command.prefix {
                    assignment.value.iter().for_each(|w| self.word(w));
                    // An index is read by both: `unbash` keeps its word as a plain property.
                    let index = assignment.index_word.iter().flat_map(|w| w.parts().unwrap_or(&[]));
                    index.for_each(|p| self.part(p));
                    assignment.array.iter().flatten().for_each(|w| self.word(w));
                }
                command.suffix.iter().for_each(|w| self.word(w));
                self.redirects(&command.redirects);
            }
            NodeKind::Pipeline { commands, .. } | NodeKind::AndOr { commands, .. } => commands.iter().for_each(|c| self.node(c)),
            NodeKind::If { clause, then, other } => {
                self.list(clause);
                self.list(then);
                other.iter().for_each(|o| self.node(o));
            }
            NodeKind::For { wordlist, body, .. } | NodeKind::Select { wordlist, body, .. } => {
                wordlist.iter().for_each(|w| self.word(w));
                self.list(body);
            }
            NodeKind::ArithmeticFor { body, .. } => self.list(body),
            NodeKind::While { clause, body, .. } => {
                self.list(clause);
                self.list(body);
            }
            NodeKind::Function { body, redirects, .. } | NodeKind::Coproc { body, redirects, .. } => {
                self.node(body);
                self.redirects(redirects);
            }
            NodeKind::Subshell { body } | NodeKind::BraceGroup { body } | NodeKind::CompoundList(body) => self.list(body),
            NodeKind::Case { word, items } => {
                self.word(word);
                for item in items {
                    item.pattern.iter().for_each(|w| self.word(w));
                    self.list(&item.body);
                }
            }
            NodeKind::TestCommand { expression } => {
                for node in &expression.nodes {
                    match &node.kind {
                        TestKind::Unary { operand, .. } => self.word(operand),
                        TestKind::Binary { left, right, .. } => {
                            self.word(left);
                            self.word(right);
                        }
                        TestKind::Logical { .. } | TestKind::Not { .. } | TestKind::Group { .. } => {}
                    }
                }
            }
            NodeKind::ArithmeticCommand { .. } => {}
            NodeKind::Statement(statement) => self.statement(statement),
        }
    }

    fn redirects(&mut self, redirects: &[Redirect]) {
        for redirect in redirects {
            redirect.target.iter().for_each(|w| self.word(w));
            let body = redirect.heredoc.borrow().body.clone();
            body.iter().for_each(|w| self.word(w));
        }
    }

    fn word(&mut self, word: &Word) {
        if self.deep {
            word.parts().unwrap_or(&[]).iter().for_each(|p| self.part(p));
        }
    }

    fn part(&mut self, part: &Part) {
        let Some(_frame) = shell::enter() else { return };
        match part {
            Part::Command(sub) | Part::Process(sub) => sub.script().into_iter().for_each(|s| self.script(s)),
            Part::DoubleQuoted { parts, .. } | Part::Locale { parts, .. } => parts.iter().for_each(|p| self.part(p)),
            Part::Brace { parts, .. } | Part::ExtGlob { parts, .. } => parts.iter().flat_map(|p| p.iter()).for_each(|p| self.part(p)),
            Part::Param(p) => {
                p.index_parts.iter().flat_map(|parts| parts.iter()).for_each(|part| self.part(part));
                p.operand.iter().for_each(|w| self.word(w));
                if let Some((offset, length)) = &p.slice {
                    std::iter::once(offset).chain(length).for_each(|w| self.word(w));
                }
                if let Some((pattern, with)) = &p.replace {
                    self.word(pattern);
                    self.word(with);
                }
            }
            Part::Arithmetic { expression: Some(tree), .. } => {
                for node in &tree.nodes {
                    match &node.kind {
                        ArithKind::Command { sub } => sub.script().into_iter().for_each(|s| self.script(s)),
                        ArithKind::Word { parts, .. } => parts.iter().flat_map(|p| p.iter()).for_each(|p| self.part(p)),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
}

fn walk(line: &str, deep: bool, found: &mut dyn FnMut(&Command)) {
    let script = parse(&u(line));
    Walk { deep, found }.script(&script);
}

fn words_of(command: &Command) -> impl Iterator<Item = &Word> {
    command.name.iter().chain(&command.suffix)
}

/// The argv of every simple command of a line; words keep their unquoted value.
fn commands_of(line: &str) -> Vec<Vec<String>> {
    let mut found = Vec::new();
    walk(line, false, &mut |command| {
        if command.name.is_some() {
            found.push(words_of(command).map(|w| s(&w.value())).collect());
        }
    });
    found
}

/// [`commands_of`], substitutions inside words included.
pub(super) fn argvs_of(line: &str) -> Vec<Vec<String>> {
    let mut found = Vec::new();
    walk(line, true, &mut |command| {
        if command.name.is_some() {
            found.push(words_of(command).map(|w| s(&w.value())).collect());
        }
    });
    found
}

/// The string literals of a piece of JavaScript or AppleScript, one by one and as one line.
fn literals_of(code: &str) -> Vec<String> {
    let chars: Vec<char> = code.chars().collect();
    let mut found = Vec::new();
    let mut at = 0;
    while let Some(&quote) = chars.get(at) {
        at += 1;
        if !matches!(quote, '"' | '\'' | '`') {
            continue;
        }
        let mut end = at;
        while let Some(&c) = chars.get(end).filter(|&&c| c != quote) {
            // A backslash with nothing after it leaves the string open.
            end += if c == '\\' { 2 } else { 1 };
        }
        if chars.get(end) != Some(&quote) {
            continue;
        }
        let body: String = chars.get(at..end).unwrap_or(&[]).iter().collect();
        found.push(re!(r#"\\(["'`\\])"#).replace_all(&body, "$1").into_owned());
        at = end + 1;
    }
    if found.len() > 1 {
        let joined = found.join(" ");
        found.push(joined);
    }
    found
}

/// The lines given inline to the programs named in an argv, not yet expanded.
fn direct_scripts(argv: &[String]) -> Vec<String> {
    let mut lines = Vec::new();
    for (at, arg) in argv.iter().enumerate() {
        let program = js::basename(arg);
        let rest = argv.get(at + 1..).unwrap_or(&[]);
        if SHELLS.contains(&program) {
            // `-c`, also bundled with other letters (`-lc`). Options may sit between it and the script.
            if let Some(flag) = rest.iter().position(|a| re!(r"^-[A-Za-z]*c[A-Za-z]*$").is_match(a)) {
                lines.extend(rest.iter().skip(flag + 1).filter(|a| !a.starts_with(['-', '+'])).cloned());
            }
        } else if program == "env" {
            for (i, a) in rest.iter().enumerate() {
                let Some(split) = re!(r"(?s)^(?:-[0iv]*S|--split-string=?)(.*)$").captures(a) else { continue };
                let attached = split.get(1).map_or("", |m| m.as_str());
                let (first, from) = if attached.is_empty() { (rest.get(i + 1).map_or("", String::as_str), i + 2) } else { (attached, i + 1) };
                let words: Vec<&str> = std::iter::once(first).chain(rest.iter().skip(from).map(String::as_str)).collect();
                lines.push(words.join(" "));
            }
        } else if CODE_RUNNERS.contains(&program) {
            for (i, a) in rest.iter().enumerate() {
                if matches!(a.as_str(), "-e" | "-p" | "-pe" | "--eval" | "--print") {
                    lines.extend(literals_of(rest.get(i + 1).map_or("", String::as_str)));
                } else if a.starts_with("--eval=") || a.starts_with("--print=") {
                    lines.extend(literals_of(a.split_once('=').map_or("", |(_, code)| code)));
                }
            }
        }
    }
    lines
}

/// A command read back with only the quotes it needs, so that a quoted option is read as the option it is.
pub fn plain_line(words: &[String]) -> String {
    let bare = |word: &String| {
        if re!(r"^[A-Za-z0-9_@%+=:,./~-]+$").is_match(word) { word.clone() } else { format!("'{}'", word.replace('\'', r"'\''")) }
    };
    words.iter().map(bare).collect::<Vec<_>>().join(" ")
}

fn expand(argv: &[String], depth: usize, out: &mut Vec<String>) {
    if depth >= MAX_DEPTH || shell::blown() {
        return;
    }
    for line in direct_scripts(argv) {
        shell::charge(line.len());
        let commands = commands_of(&line);
        out.push(line);
        for words in commands {
            out.push(plain_line(&words));
            expand(&words, depth + 1, out);
        }
    }
}

/// Every inline script of an argv, also the ones carried by another inline script.
pub fn inline_scripts(argv: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    expand(argv, 0, &mut out);
    out
}

/// A command line and every script it carries inline.
fn lines_of(line: &str) -> Vec<String> {
    let mut out = vec![line.to_string()];
    for words in commands_of(line) {
        out.push(plain_line(&words));
        expand(&words, 0, &mut out);
    }
    out
}

/// The word that is code after a shell's name, past its options (`-e -o pipefail -c --`), or `None` when it runs a file.
fn inline_code_index(args: &[String]) -> Option<usize> {
    let mut inline = false;
    let mut at = 0;
    while let Some(word) = args.get(at) {
        if word == "--" || word == "-" {
            at += 1;
            break;
        }
        if !re!(r"^[-+].").is_match(word) {
            break;
        }
        if word.starts_with("--") {
            if word == "--rcfile" || word == "--init-file" {
                at += 1;
            }
        } else {
            inline = inline || re!(r"^-[a-zA-Z]*c").is_match(word);
            if word.ends_with(['o', 'O']) {
                at += 1;
            }
        }
        at += 1;
    }
    (inline && at < args.len()).then_some(at)
}

/// The words of a command that are code for a shell, as written and as the shell reads them.
fn code_words(command: &Command) -> Vec<(String, String)> {
    let words: Vec<(String, String)> = words_of(command).map(|w| (s(&w.text), s(&w.value()))).collect();
    // Also behind `env`, `sudo`, `xargs`: the first word that is a shell.
    let Some(at) = words.iter().position(|(_, value)| INLINE_SHELLS.contains(&js::basename(value)) || value == "eval") else { return Vec::new() };
    let eval = words.get(at).is_some_and(|(_, value)| value == "eval");
    let args: Vec<(String, String)> = words.into_iter().skip(at + 1).collect();
    let code: Vec<(String, String)> = if eval {
        args
    } else {
        let values: Vec<String> = args.iter().map(|(_, value)| value.clone()).collect();
        let from = inline_code_index(&values).unwrap_or(args.len());
        args.into_iter().skip(from).take(1).collect()
    };
    // A bare word holds one name and no arguments: written out it would only match itself all over the line.
    code.into_iter().filter(|(text, value)| text != value).collect()
}

/// The line with that code written out, or the line itself when it holds none.
fn written_out(line: &str) -> String {
    let mut read = line.to_string();
    for _ in 0..MAX_DEPTH {
        let mut words = Vec::new();
        walk(&read, true, &mut |command| words.extend(code_words(command)));
        if words.is_empty() || shell::blown() {
            break;
        }
        for (text, value) in words {
            // Each replacement copies the line: a line that grows without end is not read.
            shell::charge(read.len());
            if shell::blown() {
                return read;
            }
            read = read.replace(&text, &format!("\n{value}\n"));
        }
    }
    read
}

/// Runs a reading of a line on the parser's stack; `None` when it was not read whole.
pub(super) fn read_whole<T: Send>(work: impl FnOnce() -> T + Send) -> Option<T> {
    shell::with_parser_stack(|| {
        let out = work();
        (!shell::blown()).then_some(out)
    })
    .flatten()
}

/// `linesToJudge`.
pub fn lines_to_judge(line: &str) -> Option<Vec<String>> {
    read_whole(|| lines_of(line))
}

/// `withInlineCode`.
pub fn with_inline_code(line: &str) -> Option<String> {
    read_whole(|| written_out(line))
}

/// `scheduled-command` lines: the argv as one line, the scripts it carries inline and what it reads on stdin.
pub(super) fn shell_lines(argv: &[String], stdin: Option<&str>) -> Option<Vec<String>> {
    let mut lines = read_whole(|| {
        let mut lines = vec![plain_line(argv)];
        lines.extend(inline_scripts(argv));
        lines
    })?;
    lines.extend(stdin.filter(|text| !js::trim(text).is_empty()).map(str::to_string));
    Some(lines)
}
