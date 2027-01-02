//! `powershell-line.ts`: a PowerShell line rewritten as the `bash` line that
//! does the same, so that the fixed refusals can read it. A value that cannot be
//! known stays unknown, and the guards refuse it where it would be a target. A
//! net against a mistake, not a PowerShell parser.

use base64::Engine;

use crate::guard::js::{self, re};

/// A string run as code inside a string run as code: deeper than this nobody writes by hand.
const MAX_DEPTH: usize = 5;
/// Substitutions inside strings, read on their own: past this the line is not read.
const MAX_NESTED: usize = 256;
const UNKNOWN: &str = "\"$PS\"";

const REMOVE: [&str; 7] = ["remove-item", "ri", "rm", "rmdir", "rd", "del", "erase"];
const CHANGE_DIR: [&str; 6] = ["set-location", "sl", "chdir", "cd", "push-location", "pushd"];
/// Syntax, not a command: what it runs sits in blocks and parentheses, read on their own.
const KEYWORDS: [&str; 17] = ["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "function", "select", "in", "time", "coproc"];
/// Parameters of Remove-Item that take a value which is not a path to remove.
const VALUE_PARAMS: [&str; 7] = ["erroraction", "warningaction", "errorvariable", "include", "exclude", "filter", "stream"];

#[derive(Clone, Default)]
struct PsWord {
    value: String,
    /// Holds a variable: its value is not known.
    unknown: bool,
    quoted: bool,
}

struct PsCommand {
    words: Vec<PsWord>,
    /// Its input is the command before it in the pipe.
    fed: bool,
    /// Written after the call operator `&`.
    called: bool,
}

fn slice(line: &[char], from: usize, to: usize) -> String {
    let to = to.min(line.len());
    line.get(from.min(to)..to).unwrap_or(&[]).iter().collect()
}

fn find(line: &[char], needle: &str, from: usize) -> Option<usize> {
    let needle: Vec<char> = needle.chars().collect();
    (from..line.len().saturating_sub(needle.len() - 1)).find(|&i| line.get(i..i + needle.len()) == Some(needle.as_slice()))
}

/// The end of a quoted string that starts at `at`: its text, and whether it reads a variable.
fn quoted_string(line: &[char], at: usize, nested: &mut Vec<String>) -> (usize, String, bool) {
    let quote = line.get(at).copied().unwrap_or('\'');
    let (mut value, mut unknown) = (String::new(), false);
    let mut i = at + 1;
    while let Some(&c) = line.get(i) {
        let next = line.get(i + 1).copied();
        if c == quote {
            if next != Some(quote) {
                break;
            }
            i += 1;
        } else if quote == '"' && c == '`' {
            i += 1;
            value.extend(line.get(i));
            i += 1;
            continue;
        } else if quote == '"' && c == '$' && next.is_some_and(|n| n.is_ascii_alphanumeric() || matches!(n, '_' | '{' | '(' | '?')) {
            unknown = true;
            if next == Some('(') && nested.len() <= MAX_NESTED {
                nested.push(slice(line, i + 2, find(line, ")", i + 2).map_or(line.len(), |end| end + 1)));
            }
        }
        value.push(c);
        i += 1;
    }
    (i, value, unknown)
}

struct Reader {
    commands: Vec<PsCommand>,
    words: Vec<PsWord>,
    word: Option<PsWord>,
    fed: bool,
    called: bool,
}

impl Reader {
    fn end_word(&mut self) {
        self.words.extend(self.word.take());
    }

    fn end_command(&mut self, pipe: bool) {
        self.end_word();
        if !self.words.is_empty() {
            self.commands.push(PsCommand { words: std::mem::take(&mut self.words), fed: self.fed, called: self.called });
        }
        self.called = false;
        self.fed = pipe;
    }

    fn add(&mut self, value: &str, unknown: bool, quoted: bool) {
        let word = self.word.get_or_insert_with(PsWord::default);
        word.value.push_str(value);
        word.unknown |= unknown;
        word.quoted |= quoted;
    }
}

/// The simple commands of a line, script blocks and subexpressions included, each on its own.
/// `None` when there is more than is read.
fn commands(text: &str, level: usize) -> Option<Vec<PsCommand>> {
    let line: Vec<char> = text.chars().collect();
    let mut reader = Reader { commands: Vec::new(), words: Vec::new(), word: None, fed: false, called: false };
    let mut nested = Vec::new();
    let mut i = 0;
    while let Some(&c) = line.get(i) {
        let next = line.get(i + 1).copied().unwrap_or('\0');
        let mut buffer = [0u8; 4];
        if c == '`' {
            // Before a newline it continues the line, anywhere else it takes the next character as it is.
            if next == '\r' || next == '\n' {
                reader.end_word();
                i += if next == '\r' && line.get(i + 2) == Some(&'\n') { 2 } else { 1 };
            } else {
                if let Some(&n) = line.get(i + 1) {
                    reader.add(n.encode_utf8(&mut buffer), false, false);
                } else {
                    reader.add("", false, false);
                }
                i += 1;
            }
        } else if c == '<' && next == '#' {
            i = find(&line, "#>", i + 2).map_or(line.len(), |end| end + 1);
        } else if c == '#' && reader.word.is_none() {
            i = find(&line, "\n", i).map_or(line.len(), |end| end - 1);
        } else if c == '@' && (next == '\'' || next == '"') {
            // A here-string is data: it ends at its quote and `@` at the start of a line.
            let end = find(&line, &format!("\n{next}@"), i + 2);
            let body = slice(&line, i + 2, end.unwrap_or(line.len()));
            let body = body.strip_prefix("\r\n").or_else(|| body.strip_prefix('\n')).unwrap_or(&body);
            reader.add(body, false, true);
            i = end.map_or(line.len(), |end| end + 2);
        } else if c == '\'' || c == '"' {
            let (end, value, unknown) = quoted_string(&line, i, &mut nested);
            reader.add(&value, unknown, true);
            i = end;
        } else if c == '&' && next != '&' && (i == 0 || line.get(i - 1) != Some(&'>')) {
            reader.end_word();
            reader.called = true;
        } else if c == '|' {
            reader.end_command(next != '|');
            if next == '|' {
                i += 1;
            }
        } else if matches!(c, ';' | '\n' | '{' | '}' | '(' | ')' | '&') {
            // `${name}` is a variable, not a block.
            if c == '{' && reader.word.as_ref().is_some_and(|w| w.value.ends_with('$')) {
                let end = find(&line, "}", i);
                reader.add(&slice(&line, i, end.map_or(line.len(), |end| end + 1)), true, false);
                i = end.unwrap_or(line.len()) + 1;
                continue;
            }
            reader.end_command(false);
            if c == '&' {
                i += 1;
                // The server skips one UTF-16 unit: half of an astral character stays in the next word.
                if line.get(i).is_some_and(|n| n.len_utf16() == 2) {
                    reader.add("\u{fffd}", false, false);
                }
            }
        } else if js::is_space(c) || c == ',' {
            // A list of values: each is judged as one of its own.
            reader.end_word();
        } else {
            reader.add(c.encode_utf8(&mut buffer), c == '$', false);
        }
        i += 1;
    }
    reader.end_command(false);
    if nested.len() > MAX_NESTED || (!nested.is_empty() && level >= MAX_DEPTH * 4) {
        return None;
    }
    let mut found = reader.commands;
    for inner in nested {
        found.extend(commands(&inner, level + 1)?);
    }
    Some(found)
}

fn bare(value: &str) -> String {
    if re!(r"^[A-Za-z0-9_@%+=:,./-]+$").is_match(value) { value.to_string() } else { format!("'{}'", value.replace('\'', r"'\''")) }
}

/// One argument as bash reads it.
fn argument(word: &PsWord) -> String {
    if word.unknown { UNKNOWN.to_string() } else { bare(&word.value) }
}

/// A path: forward slashes, the home written as bash knows it, globs left to expand.
fn path(word: &PsWord) -> String {
    let home = re!(r"(?i)^(~|\$HOME|\$env:USERPROFILE|\$env:HOME)([\\/]|$)").captures(&word.value).and_then(|c| c.get(1)).map(|m| m.end());
    let mut rest = word.value.get(home.unwrap_or(0)..).unwrap_or("").replace('\\', "/");
    if word.unknown && (home.is_none() || rest.contains('$')) {
        return UNKNOWN.to_string();
    }
    // A drive letter is an absolute path, also where this system does not read it as one.
    if home.is_none() && re!(r"^[A-Za-z]:").is_match(&rest) && !rest.starts_with('/') {
        rest = format!("/{rest}");
    }
    let mut escaped = String::new();
    let mut piece = String::new();
    for c in rest.chars().map(Some).chain([None]) {
        match c {
            Some(c) if c != '*' && c != '?' => piece.push(c),
            glob => {
                if !piece.is_empty() {
                    escaped.push_str(&bare(&piece));
                    piece.clear();
                }
                escaped.extend(glob);
            }
        }
    }
    match home {
        Some(_) => format!("\"$HOME\"{escaped}"),
        None if escaped.is_empty() => "''".into(),
        None => escaped,
    }
}

/// `-Name` or `-Name:value`, and the name in lower case.
fn parameter(word: &PsWord) -> Option<(String, Option<String>)> {
    if word.quoted {
        return None;
    }
    let found = re!(r"^-([A-Za-z]+)(?::([^\n\r\u{2028}\u{2029}]*))?$").captures(&word.value)?;
    Some((found.get(1)?.as_str().to_lowercase(), found.get(2).map(|m| m.as_str().to_string())))
}

/// Remove-Item and its aliases, as the rm it amounts to.
fn removal(args: &[PsWord], fed: bool) -> String {
    let (mut recurse, mut force) = (false, false);
    let mut targets = Vec::new();
    let mut i = 0;
    while let Some(word) = args.get(i) {
        i += 1;
        let Some((name, value)) = parameter(word) else {
            targets.push(path(word));
            continue;
        };
        let on = value.as_ref().is_none_or(|v| v.to_lowercase() != "$false");
        // `-rf` is the flags of the native rm, which `rm` is where PowerShell runs outside Windows.
        if name.chars().all(|c| "rfdiv".contains(c)) {
            recurse |= name.contains('r');
            force |= name.contains('f');
        } else if "recurse".starts_with(&name) {
            recurse |= on;
        } else if "force".starts_with(&name) {
            force |= on;
        } else if "whatif".starts_with(&name) && on {
            return String::new();
        } else if VALUE_PARAMS.iter().any(|full| full.starts_with(&name)) && value.is_none() {
            i += 1;
        } else if let Some(value) = value.filter(|v| !v.is_empty() && ("path".starts_with(&name) || "literalpath".starts_with(&name))) {
            targets.push(path(&PsWord { value, ..word.clone() }));
        }
    }
    let flags = format!("{}{}", if recurse { "r" } else { "" }, if force { "f" } else { "" });
    // Piped in, the targets are whatever the command before lists.
    if fed && !flags.is_empty() && targets.is_empty() {
        targets.push(UNKNOWN.to_string());
    }
    let option = (!flags.is_empty()).then(|| format!("-{flags}"));
    std::iter::once("rm".to_string()).chain(option).chain(targets).collect::<Vec<_>>().join(" ")
}

/// The code a command runs from a string.
fn code_argument(name: &str, args: &[PsWord]) -> Option<String> {
    let text = |words: &mut dyn Iterator<Item = &PsWord>| words.map(|w| w.value.as_str()).collect::<Vec<_>>().join(" ");
    if name == "invoke-expression" || name == "iex" {
        return Some(text(&mut args.iter().filter(|w| parameter(w).is_none())));
    }
    if name == "cmd" {
        let at = args.iter().position(|w| w.value.eq_ignore_ascii_case("/c") || w.value.eq_ignore_ascii_case("/k"))?;
        let code = text(&mut args.iter().skip(at + 1));
        return Some(if cfg!(windows) { super::windows::cmd_as_powershell(&code) } else { code });
    }
    if name != "powershell" && name != "pwsh" {
        return None;
    }
    for (i, word) in args.iter().enumerate() {
        let Some((option, _)) = parameter(word) else { continue };
        if "command".starts_with(&option) {
            return Some(text(&mut args.iter().skip(i + 1)));
        }
        if option == "ec" || "encodedcommand".starts_with(&option) {
            return Some(decoded(args.get(i + 1).map_or("", |w| w.value.as_str())));
        }
    }
    None
}

/// `Buffer.from(text, "base64").toString("utf16le")`, which skips what is not base64.
pub(super) fn decoded(text: &str) -> String {
    let mut clean: String = text
        .chars()
        .take_while(|&c| c != '=')
        .filter_map(|c| match c {
            '-' => Some('+'),
            '_' => Some('/'),
            c if c.is_ascii_alphanumeric() || c == '+' || c == '/' => Some(c),
            _ => None,
        })
        .collect();
    if clean.len() % 4 == 1 {
        clean.pop();
    }
    let engine = base64::engine::GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        base64::engine::GeneralPurposeConfig::new().with_decode_padding_mode(base64::engine::DecodePaddingMode::RequireNone).with_decode_allow_trailing_bits(true),
    );
    let bytes = engine.decode(clean).unwrap_or_default();
    let units: Vec<u16> = bytes.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
    String::from_utf16_lossy(&units)
}

/// The bash lines of one command.
fn translate(command: &PsCommand, depth: usize) -> Option<Vec<String>> {
    // `$out = git push`: the command is what follows the assignment.
    let mut start = 0;
    while command.words.get(start).is_some_and(|w| w.unknown && !w.quoted)
        && command.words.get(start + 1).is_some_and(|w| re!(r"^[+\-*/]?=$").is_match(&w.value))
    {
        start += 2;
    }
    let Some((head, args)) = command.words.get(start..).and_then(<[PsWord]>::split_first) else { return Some(Vec::new()) };
    // A variable first is an expression; after `&` it is a program nobody can name.
    if head.unknown {
        let words: Vec<String> = std::iter::once(UNKNOWN.to_string()).chain(args.iter().map(argument)).collect();
        return Some(if command.called { vec![words.join(" ")] } else { Vec::new() });
    }
    // `C:\tools\git.exe` is git.
    let lower = head.value.replace('\\', "/").rsplit('/').next().unwrap_or("").to_lowercase();
    let name = lower.strip_suffix(".exe").unwrap_or(&lower);
    if depth < MAX_DEPTH {
        if let Some(code) = code_argument(name, args) {
            return translate_all(&code, depth + 1);
        }
    }
    if REMOVE.contains(&name) {
        return Some(vec![removal(args, command.fed)]);
    }
    if CHANGE_DIR.contains(&name) {
        let target = args.iter().find(|w| parameter(w).is_none());
        return Some(vec![target.map_or_else(|| "cd".to_string(), |t| format!("cd {}", path(t)))]);
    }
    if KEYWORDS.contains(&name) {
        return Some(Vec::new());
    }
    Some(vec![std::iter::once(bare(name)).chain(args.iter().map(argument)).collect::<Vec<_>>().join(" ")])
}

fn translate_all(line: &str, depth: usize) -> Option<Vec<String>> {
    let mut out = Vec::new();
    for command in commands(line, 0)? {
        out.extend(translate(&command, depth)?.into_iter().filter(|l| !l.is_empty()));
    }
    Some(out)
}

/// The whole PowerShell line as one bash script; `None` when it was not read whole.
pub fn powershell_as_shell(line: &str) -> Option<String> {
    Some(translate_all(line, 0)?.join("\n"))
}
