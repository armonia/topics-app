//! A shell line must not name Topics' protected folder: by its path, with a
//! `..`, from inside a `cd`, or through a link with another name. Port of
//! `folder-guard.ts`, word for word: the contract asks both the same lines.

use crate::protected_path::{reaches_topics_folder, Glob, TOPICS_FOLDER};
use regex::Regex;
use std::path::Path;
use std::sync::OnceLock;

const REASON: &str = "Comando bloccato: nomina una cartella protetta di Topics, che gli agenti non aprono. Per lasciarla fuori da una ricerca aggiungi --exclude-dir=.topics-secrets.";
const MAX_DEPTH: usize = 3;

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| crate::js_text::regex(pattern))
}

/// Options whose value is a pattern to leave out or to compare, not a path to open.
fn takes_pattern(option: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    re(&RE, r"^(--(exclude|ignore)[\w-]*|--i?glob|-g|-i?path|-i?name|-i?wholename)$").is_match(option)
}

fn join_raw(dir: &str, path: &str) -> String {
    if Path::new(path).is_absolute() {
        path.to_string()
    } else {
        format!("{dir}/{path}")
    }
}

fn expand_home(path: &str) -> String {
    for prefix in ["~", "$HOME", "${HOME}"] {
        if let Some(rest) = path.strip_prefix(prefix).filter(|r| r.is_empty() || r.starts_with('/')) {
            let home = crate::platform::home_var().map(|h| h.to_string_lossy().into_owned()).unwrap_or_default();
            return format!("{home}{rest}");
        }
    }
    path.to_string()
}

/// `.topics-*` and `.{a,b}` open the folder as well as its name does.
fn literal(path: &str) -> String {
    path.split('/')
        .map(|part| if part.starts_with('.') && part.contains(['*', '?', '[', '{']) && Glob::new(part).is_match(TOPICS_FOLDER) { TOPICS_FOLDER } else { part })
        .collect::<Vec<_>>()
        .join("/")
}

/// A heredoc's body is data for another program: its lines are not commands.
fn without_heredocs(command: &str) -> String {
    static OPENER: OnceLock<Regex> = OnceLock::new();
    let opener = re(&OPENER, r#"<<-?\s*['"\\]?([\w.-]+)"#);
    let mut kept: Vec<&str> = Vec::new();
    let mut end: Option<String> = None;
    for line in command.split('\n') {
        if let Some(e) = &end {
            if crate::js_text::trim(line) == e {
                end = None;
            }
            continue;
        }
        kept.push(line);
        if !line.contains("<<<") {
            end = opener.captures(line).map(|c| c[1].to_string());
        }
    }
    kept.join("\n")
}

/// `-fx`: the option with its value attached, without the option.
fn attached_value(word: &str) -> &str {
    let mut chars = word.char_indices();
    let dash = chars.next().is_some_and(|(_, c)| c == '-');
    let letter = chars.next().is_some_and(|(_, c)| c.is_ascii_alphanumeric() || c == '_');
    match chars.next() {
        Some((at, '~' | '/' | '.' | '$')) if dash && letter => &word[at..],
        _ => word,
    }
}

fn names_folder(command: &str, dirs: &mut Vec<String>, depth: usize) -> bool {
    static SPLIT: OnceLock<Regex> = OnceLock::new();
    static WORD: OnceLock<Regex> = OnceLock::new();
    static SHELL: OnceLock<Regex> = OnceLock::new();
    let split = re(&SPLIT, r"&&|\|\||;|\||\n");
    let word_re = re(&WORD, r#""[^"]*"|'[^']*'|\S+"#);
    let shell = re(&SHELL, r"^-\w*c$");
    for segment in split.split(command) {
        let words: Vec<String> = word_re.find_iter(segment).map(|m| m.as_str().replace(['"', '\''], "")).collect();
        for (i, word) in words.iter().enumerate() {
            let before = if i > 0 { words[i - 1].as_str() } else { "" };
            let code = word.contains("$(") || word.contains('`') || shell.is_match(before) || before == "eval";
            if depth < MAX_DEPTH && word.contains(crate::js_text::is_js_space) && code {
                if names_folder(word, dirs, depth + 1) {
                    return true;
                }
                continue;
            }
            if takes_pattern(before) || takes_pattern(word.split('=').next().unwrap_or("")) {
                continue;
            }
            // The word, its parts (`--file=x`, `$(cat x)`, `<x`, `x:/y`) and an option with its value attached (`-fx`).
            let mut parts: Vec<&str> = vec![word, attached_value(word)];
            parts.extend(word.split(['=', '(', ')', '<', '>', '`', '@', ':', ',']));
            for part in parts {
                let path = literal(&expand_home(part));
                if !path.is_empty() && dirs.iter().any(|dir| reaches_topics_folder(Path::new(&join_raw(dir, &path)))) {
                    return true;
                }
            }
            // Every folder the line has been in stays one a later word may start from: a subshell comes back.
            if before.trim_start_matches(['(', '{']) == "cd" {
                let to = join_raw(&dirs[dirs.len() - 1], &expand_home(word.trim_end_matches([')', '}'])));
                dirs.push(to);
            }
        }
    }
    false
}

/// `folderGuardReason`: why this line must not run in `cwd`, or none.
pub fn reason(command: &str, cwd: &Path) -> Option<&'static str> {
    let mut dirs = vec![cwd.to_string_lossy().into_owned()];
    (reaches_topics_folder(cwd) || names_folder(&without_heredocs(command), &mut dirs, 0)).then_some(REASON)
}
