//! A shell command without the text it only carries (port of
//! `server/lib/command-text.ts`, held to it by the parity test of
//! `native/server-capacity`).
//!
//! The quoted arguments of the programs that read text and the body of a heredoc
//! that only goes to a file or a message are blanked. Text that could run is
//! kept, and a command that cannot be read is returned whole.
//!
//! Also compiled into `server-native-agent` and `server-capacity`, so it uses
//! the standard library only.

const READERS: &[&str] = &["grep", "egrep", "fgrep", "rg", "ag", "git", "gh", "echo", "printf", "sed", "jq", "cat", "tee", "board-card", "pgrep", "pkill", "awk"];
/// What a reader's output may be piped into and still not be run.
const FILTERS: &[&str] = &["head", "tail", "wc", "sort", "uniq", "cut", "tr", "less", "column", "nl"];
const SKIPPED: &[&str] = &["if", "then", "else", "elif", "while", "until", "do", "!", "{", "sudo", "env", "time", "nice", "nohup", "command", "timeout", "xargs"];
const CLOSERS: &[&str] = &["}", "done", "fi"];
const MAX_DEPTH: usize = 32;

type Span = (usize, usize);

#[derive(Default)]
struct Word {
    value: String,
    quoted: Vec<Span>,
}

struct Heredoc {
    cmd: usize,
    tag: String,
    tabs: bool,
    literal: bool,
    body: Option<Span>,
}

struct Cmd {
    words: Vec<Word>,
    writes: Vec<String>,
    docs: usize,
    pipe: usize,
    parent: Option<usize>,
}

struct Unreadable;

struct Scanner<'a> {
    s: &'a [char],
    at: usize,
    cmds: Vec<Cmd>,
    heredocs: Vec<Heredoc>,
    /// Heredocs from this index on still wait for their body.
    pending: usize,
}

impl Scanner<'_> {
    fn peek(&self, ahead: usize) -> Option<char> {
        self.s.get(self.at + ahead).copied()
    }

    fn open(&mut self, parent: Option<usize>) -> usize {
        let pipe = self.cmds.len();
        self.cmds.push(Cmd { words: Vec::new(), writes: Vec::new(), docs: 0, pipe, parent });
        pipe
    }

    /// The next command: an empty one is used again.
    fn next(&mut self, cmd: usize, parent: Option<usize>) -> usize {
        if self.cmds[cmd].words.is_empty() && self.cmds[cmd].docs == 0 { cmd } else { self.open(parent) }
    }

    /// Reads commands up to `close` (`)`, a backtick, or `None` for the end).
    fn script(&mut self, close: Option<char>, parent: Option<usize>, depth: usize) -> Result<(), Unreadable> {
        if depth > MAX_DEPTH {
            return Err(Unreadable);
        }
        let mut cmd = self.open(parent);
        let mut parens = 0_i64;
        let mut closed_group = false;
        while let Some(c) = self.peek(0) {
            let d = self.peek(1);
            if Some(c) == close && !(c == ')' && parens > 0) {
                self.at += 1;
                return Ok(());
            }
            match c {
                ' ' | '\t' | '\r' => self.at += 1,
                '#' => while self.peek(0).is_some_and(|c| c != '\n') {
                    self.at += 1;
                },
                '\n' => {
                    self.at += 1;
                    self.bodies()?;
                    cmd = self.next(cmd, parent);
                    closed_group = false;
                }
                '|' if d == Some('|') => {
                    self.at += 2;
                    cmd = self.next(cmd, parent);
                    closed_group = false;
                }
                '|' => {
                    // A group piped somewhere: which of its commands feed the pipe is not followed.
                    let first = self.cmds[cmd].words.first().map(|w| w.value.as_str());
                    if closed_group || first.is_some_and(|w| CLOSERS.contains(&w)) {
                        return Err(Unreadable);
                    }
                    let pipe = self.cmds[cmd].pipe;
                    self.at += if d == Some('&') { 2 } else { 1 };
                    cmd = self.next(cmd, parent);
                    self.cmds[cmd].pipe = pipe;
                }
                ';' => {
                    self.at += 1;
                    cmd = self.next(cmd, parent);
                    closed_group = false;
                }
                '&' if d != Some('>') => {
                    self.at += 1;
                    cmd = self.next(cmd, parent);
                    closed_group = false;
                }
                '(' => {
                    self.at += 1;
                    parens += 1;
                    cmd = self.next(cmd, parent);
                }
                ')' => {
                    self.at += 1;
                    parens -= 1;
                    cmd = self.next(cmd, parent);
                    closed_group = true;
                }
                '<' | '>' | '&' if c == '&' || d != Some('(') => self.redirect(cmd, depth)?,
                _ => {
                    closed_group = false;
                    let word = self.word(cmd, depth)?;
                    self.cmds[cmd].words.push(word);
                }
            }
        }
        if close.is_some() { Err(Unreadable) } else { Ok(()) }
    }

    fn redirect(&mut self, cmd: usize, depth: usize) -> Result<(), Unreadable> {
        let mut op = String::new();
        while let Some(c) = self.peek(0) {
            if !"<>&|".contains(c) || (!op.is_empty() && self.peek(1) == Some('(')) {
                break;
            }
            op.push(c);
            self.at += 1;
        }
        let tabs = op == "<<" && self.peek(0) == Some('-');
        if tabs {
            self.at += 1;
        }
        while matches!(self.peek(0), Some(' ' | '\t')) {
            self.at += 1;
        }
        let from = self.at;
        let word = self.word(cmd, depth)?;
        if op == "<<" {
            let end = self.at.min(self.s.len());
            let literal = self.s[from..end].iter().any(|c| matches!(c, '\'' | '"' | '\\'));
            self.cmds[cmd].docs += 1;
            self.heredocs.push(Heredoc { cmd, tag: word.value, tabs, literal, body: None });
        } else if op == "<<<" || op == "<" {
            self.cmds[cmd].words.push(word);
        } else if op.contains('>') {
            // `2>&1` and `>&-` name no file.
            let digits = word.value.strip_suffix('-').unwrap_or(&word.value);
            if !digits.chars().all(|c| c.is_ascii_digit()) {
                self.cmds[cmd].writes.push(word.value);
            }
        }
        Ok(())
    }

    fn bodies(&mut self) -> Result<(), Unreadable> {
        while self.pending < self.heredocs.len() {
            let start = self.at;
            loop {
                if self.at >= self.s.len() {
                    return Err(Unreadable);
                }
                let line = self.at;
                while self.peek(0).is_some_and(|c| c != '\n') {
                    self.at += 1;
                }
                let text: String = self.s[line..self.at].iter().collect();
                self.at += 1;
                let doc = &mut self.heredocs[self.pending];
                if doc.tag == if doc.tabs { text.trim_start_matches('\t') } else { text.as_str() } {
                    doc.body = Some((start, line));
                    break;
                }
            }
            self.pending += 1;
        }
        Ok(())
    }

    /// One shell word: its value without quotes, and where its quoted text is.
    fn word(&mut self, cmd: usize, depth: usize) -> Result<Word, Unreadable> {
        let mut word = Word::default();
        // `$` stands for the `$'…'` form.
        let mut quote: Option<char> = None;
        let mut from = 0;
        while let Some(c) = self.peek(0) {
            let d = self.peek(1);
            if matches!(quote, Some('\'' | '$')) {
                if c == '\'' {
                    if self.at > from {
                        word.quoted.push((from, self.at));
                    }
                    quote = None;
                    self.at += 1;
                } else if c == '\\' && quote == Some('$') {
                    word.value.extend(d);
                    self.at += 2;
                } else {
                    word.value.push(c);
                    self.at += 1;
                }
                continue;
            }
            if c == '\\' {
                if d != Some('\n') {
                    word.value.extend(d);
                }
                self.at += 2;
                continue;
            }
            let sub = d == Some('(') && (c == '$' || (quote.is_none() && (c == '<' || c == '>')));
            if sub || c == '`' {
                if quote.is_some() && self.at > from {
                    word.quoted.push((from, self.at));
                }
                self.at += if sub { 2 } else { 1 };
                self.script(Some(if sub { ')' } else { '`' }), Some(cmd), depth + 1)?;
                from = self.at;
                continue;
            }
            if quote.is_some() {
                if c == '"' {
                    if self.at > from {
                        word.quoted.push((from, self.at));
                    }
                    quote = None;
                } else {
                    word.value.push(c);
                }
                self.at += 1;
                continue;
            }
            if " \t\r\n;&|()<>".contains(c) {
                break;
            }
            if c == '\'' || c == '"' {
                quote = Some(c);
                self.at += 1;
                from = self.at;
            } else if c == '$' && d == Some('\'') {
                quote = Some('$');
                self.at += 2;
                from = self.at;
            } else {
                word.value.push(c);
                self.at += 1;
            }
        }
        if quote.is_some() { Err(Unreadable) } else { Ok(word) }
    }
}

fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn is_assignment(value: &str) -> bool {
    let Some((name, _)) = value.split_once('=') else { return false };
    let name = name.strip_suffix('+').unwrap_or(name);
    name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// An option of a wrapper, or the duration of `timeout` and `nice`.
fn is_wrapper_argument(value: &str) -> bool {
    if value.starts_with('-') {
        return true;
    }
    let number = value.strip_suffix(['s', 'm', 'h', 'd']).unwrap_or(value);
    let digits = |part: &str| !part.is_empty() && part.chars().all(|c| c.is_ascii_digit());
    match number.split_once('.') {
        Some((whole, rest)) => digits(whole) && digits(rest),
        None => digits(number),
    }
}

/// Where the program's name is among the words: past assignments, keywords and wrappers.
fn program_at(words: &[Word]) -> Option<usize> {
    let mut wrapped = false;
    for (i, word) in words.iter().enumerate() {
        let value = word.value.as_str();
        if is_assignment(value) {
            continue;
        }
        if SKIPPED.contains(&value) {
            wrapped = true;
            continue;
        }
        if !(wrapped && is_wrapper_argument(value)) {
            return Some(i);
        }
    }
    None
}

/// `git` words that hand one of their arguments to a shell.
fn git_runs(word: &Word) -> bool {
    let v = word.value.as_str();
    v.starts_with("-x") || v.starts_with("--exec=") || v.starts_with("alias.") || matches!(v, "--exec" | "run" | "foreach" | "filter-branch")
}

/// An `awk` program that hands text to a shell (`system`, `getline`, a pipe).
fn awk_runs(word: &Word) -> bool {
    ["system", "getline", "| \"", "|\"", "|&"].iter().any(|mark| word.value.contains(mark))
}

fn blank_spans(chars: &[char]) -> Result<Vec<Span>, Unreadable> {
    let mut scanner = Scanner { s: chars, at: 0, cmds: Vec::new(), heredocs: Vec::new(), pending: 0 };
    scanner.script(None, None, 0)?;
    if scanner.pending < scanner.heredocs.len() {
        return Err(Unreadable);
    }
    let Scanner { cmds, heredocs, .. } = scanner;
    let at: Vec<Option<usize>> = cmds.iter().map(|c| program_at(&c.words)).collect();
    let name: Vec<&str> = cmds.iter().zip(&at).map(|(c, at)| at.map_or("", |i| file_name(&c.words[i].value))).collect();
    if name.contains(&"case") {
        return Err(Unreadable);
    }
    let reads: Vec<bool> = cmds.iter().zip(&name).map(|(c, n)| READERS.contains(n) && !(*n == "git" && c.words.iter().any(git_runs)) && !(*n == "awk" && c.words.iter().any(awk_runs))).collect();

    // The files a command writes and something that can run them then names.
    let used_later = |i: usize| {
        let mut files: Vec<&str> = cmds[i].writes.iter().map(String::as_str).collect();
        if name[i] == "tee" {
            let after = at[i].map_or(0, |a| a + 1);
            files.extend(cmds[i].words[after..].iter().map(|w| w.value.as_str()).filter(|v| !v.starts_with('-')));
        }
        files.retain(|f| !f.starts_with("/dev/"));
        let files: Vec<&str> = files.into_iter().map(file_name).filter(|f| !f.is_empty()).collect();
        let names = |w: &Word| w.value.split([' ', '\t', '\n', ';', '&', '|', '(', ')', '=']).any(|t| files.contains(&file_name(t)));
        !files.is_empty() && cmds.iter().zip(&reads).any(|(c, reads)| !reads && c.words.iter().any(names))
    };
    let mut inert: Vec<bool> = Vec::with_capacity(cmds.len());
    for (i, cmd) in cmds.iter().enumerate() {
        // A parent comes before its substitutions; one that runs nothing with them keeps them data.
        let held = cmd.parent.is_none_or(|p| inert[p] || name[p].is_empty() || name[p] == "for");
        let piped = (i + 1..cmds.len()).all(|j| cmds[j].pipe != cmd.pipe || reads[j] || FILTERS.contains(&name[j]));
        inert.push(held && reads[i] && piped && !used_later(i));
    }

    let mut spans = Vec::new();
    for (i, cmd) in cmds.iter().enumerate().filter(|(i, _)| inert[*i]) {
        let after = at[i].map_or(0, |a| a + 1);
        spans.extend(cmd.words[after..].iter().flat_map(|w| w.quoted.iter().copied()));
    }
    for doc in heredocs.iter().filter(|doc| inert[doc.cmd]) {
        let Some((from, to)) = doc.body else { continue };
        let body: String = chars[from..to].iter().collect();
        if doc.literal || !(body.contains("$(") || body.contains('`')) {
            spans.push((from, to));
        }
    }
    Ok(spans)
}

pub fn without_quoted_data(command: &str) -> String {
    let chars: Vec<char> = command.chars().collect();
    let Ok(spans) = blank_spans(&chars) else { return command.to_string() };
    let mut gone = vec![false; chars.len()];
    for (from, to) in spans {
        gone[from..to.min(chars.len())].fill(true);
    }
    chars.iter().zip(gone).filter(|(_, gone)| !gone).map(|(c, _)| *c).collect()
}

/// Where a program is launched from, the same text as `server/lib/heavy-command.ts`.
/// `\s` is left to the caller, which may spell out JavaScript's class.
pub struct LaunchPatterns {
    /// A tool that is the program of a command.
    pub launched: [String; 3],
    /// A reply to a person: it never waits in the line.
    pub sends_a_reply: String,
    /// `simctl boot`, or `bootstatus -b` which boots too.
    pub boots_simulator: String,
}

/// The device a boot command names, or `*` when it cannot be read from the
/// text (a variable, `all`). Only asked about a command that does boot one.
pub fn booted_device(command: &str) -> String {
    let named = command.match_indices("simctl").find_map(|(at, word)| {
        let after = &command[at + word.len()..];
        let verb = after.trim_start().strip_prefix("boot").filter(|_| after.starts_with(char::is_whitespace))?;
        let verb = verb.strip_prefix("status").unwrap_or(verb);
        let rest = verb.trim_start();
        if rest.len() == verb.len() {
            return None;
        }
        if let Some(quote) = rest.chars().next().filter(|c| matches!(c, '"' | '\'')) {
            return rest[1..].split_once(quote).map(|(name, _)| name);
        }
        rest.split(|c: char| c.is_whitespace() || ";&|()<>'\"`".contains(c)).next().filter(|name| !name.is_empty())
    });
    match named {
        Some(name) if !name.is_empty() && name != "all" && !name.contains(['$', '`']) => name.to_string(),
        _ => "*".to_string(),
    }
}

pub fn launch_patterns() -> LaunchPatterns {
    let arg = r#"[^\s;&|()'"]+"#;
    let value = format!(r#"({arg}|"[^"]*"|'[^']*')"#);
    let opt = r#"-[^\s;&|()'"]*"#;
    let assign = r#"[A-Za-z_][A-Za-z0-9_]*\+?=("[^"]*"|'[^']*'|[^\s;&|()'"]*)"#;
    let ssh = format!(r"ssh(\s+(-[bcDEeFIiJLlmOopQRSWw]\s*{value}|{opt}))*\s+{arg}");
    // What may stand between the start of a command and its program: assignments, keywords, wrappers and runners.
    let prefix = [
        assign.to_string(),
        r"(then|do|else|elif|if|while|until|!)".to_string(),
        format!(r"(sudo|env|time|nice|nohup|timeout|xargs|exec|stdbuf|ionice|caffeinate|setsid|parallel|unbuffer|with-network-secrets)(\s+(-[ugI]\s+{arg}|{opt}|[0-9][0-9.]*[smhd]?|\{{\}}))*"),
        r"command(\s+-p)?".to_string(),
        format!(r"(npx|bunx|pnpm|yarn|npm|bun)(\s+((--cwd|--filter|--package|-C|-p|-F|workspace)\s+{arg}|{opt}|exec|dlx|x|run))*"),
        format!(r"(python[0-9.]*\s+-m|node(\s+{opt})*)"),
        format!(r"(uv|poetry|pipenv|pdm|rye|hatch)\s+run(\s+{opt})*"),
        format!(r"(docker|podman)\s+(run|exec)(\s+((-v|-w|-e|-p|-u|--name|--entrypoint)\s+{value}|{opt}))*\s+{arg}"),
        ssh.clone(),
    ]
    .join("|");
    // A quoted text that something runs: `bash -c`, `ssh host`, `offload`, `execSync(`.
    let quote_run = format!(r#"((-[A-Za-z]*c|(^|[\s;&|(])(eval|offload|echo)|{ssh})\s+["']|(Sync|exec|system|spawn|popen|run|call|check_output)\(\s*\[?\s*["'])"#);
    let start = format!(r#"((^|[\n;&|{{}}`])\s*["']?|\(\s*|(-exec(dir)?|\sin\s+{arg}\))\s+|{quote_run}\s*)"#);
    let at = format!(r"{start}(({prefix})\s+)*");
    let path = r#"([^\s;&|()<>'"`=]*/)?"#;
    let end = r#"([\s;&|)<>`'"]|$)"#;
    let tools = "(vitest|jest|pytest|tsc|tsgo|eslint|knip|ffmpeg)";
    LaunchPatterns {
        launched: [
            format!("{at}{path}{tools}{end}"),
            // Found by `$(which …)` and given arguments, it is the program too.
            format!(r#"{at}\$\((which|command\s+-v)\s+{tools}\)["']?\s+"#),
            format!(r"{at}{path}spec-flow\s"),
        ],
        sends_a_reply: format!(r"{at}{path}jc\s+(s|send|send-to){end}"),
        boots_simulator: format!(r"{at}({path}xcrun\s+((--sdk|--toolchain)\s+{arg}\s+|{opt}\s+)*)?{path}simctl\s+(boot{end}|bootstatus\s[^;&|\n]*\s-b{end})"),
    }
}
