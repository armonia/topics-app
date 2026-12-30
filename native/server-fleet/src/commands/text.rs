//! The pure text and environment helpers of `utils/path-env.ts`,
//! `shared/cut-fence.ts` and `lib/file-tail.ts` that the registry's routes use.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use regex::Regex;

use crate::ports::commands::Tail;

pub use topics_server_shared::utils::path_env::strip_ansi;

/// The home of the account database, not `$HOME`: a sandbox may override it.
pub fn real_home() -> String {
    topics_server_shared::utils::path_env::real_home().to_string()
}

pub use topics_server_shared::utils::path_env::augment_path;

/// `augmentEnv`: `base`, then `extra`, with PATH augmented.
pub fn augment_env(base: impl IntoIterator<Item = (String, String)>, extra: impl IntoIterator<Item = (String, String)>) -> HashMap<String, String> {
    topics_server_shared::utils::path_env::augment_env(&base.into_iter().collect(), &extra.into_iter().collect()).into_iter().collect()
}

/// `wrapPty`: run under `script(1)` so that the child sees a terminal.
pub fn wrap_pty(argv: Vec<String>) -> Vec<String> {
    topics_server_shared::utils::path_env::wrap_pty(&argv, topics_server_shared::server::low_priority::platform())
}

/// The body of the fence `markdown` leaves open at its end.
fn cut_fence_body(markdown: &str) -> Option<String> {
    static OPEN: OnceLock<Option<Regex>> = OnceLock::new();
    static CLOSE: OnceLock<Option<Regex>> = OnceLock::new();
    let open = OPEN.get_or_init(|| Regex::new(r"^[ \t>]*(`{3,}|~{3,})(.*)$").ok()).as_ref()?;
    let close = CLOSE.get_or_init(|| Regex::new(r"^[ \t>]*(`{3,}|~{3,})[ \t]*$").ok()).as_ref()?;
    let text = markdown.replace("\r\n", "\n").replace('\r', "\n");
    let mut fence: Option<String> = None;
    let mut body: Vec<&str> = Vec::new();
    for line in text.split('\n') {
        match &fence {
            None => {
                // A backtick fence's info string cannot hold a backtick.
                fence = open.captures(line).filter(|c| !(c[1].starts_with('`') && c[2].contains('`'))).map(|c| c[1].to_string());
                if fence.is_some() {
                    body.clear();
                }
            }
            Some(mark) => {
                if close.captures(line).is_some_and(|c| c[1].chars().next() == mark.chars().next() && c[1].len() >= mark.len()) {
                    fence = None;
                } else {
                    body.push(line);
                }
            }
        }
    }
    fence.map(|_| body.join("\n"))
}

/// `isCommandCut`: every line of `command` is a line of a fence left open.
pub fn is_command_cut(command: &str, texts: &[String]) -> bool {
    let lines: Vec<&str> = command.split('\n').map(str::trim).filter(|l| !l.is_empty()).collect();
    if lines.is_empty() {
        return false;
    }
    texts.iter().filter_map(|t| cut_fence_body(t)).any(|body| {
        let mut forms = HashSet::new();
        for line in body.split('\n') {
            let bare = line.trim_start_matches([' ', '\t', '>']).trim();
            forms.insert(line.trim());
            forms.insert(bare);
            if let Some(rest) = bare.strip_prefix("$ ").or_else(|| bare.strip_prefix("% ")) {
                forms.insert(rest.trim());
            }
        }
        lines.iter().all(|l| forms.contains(l))
    })
}

/// The commands the chat offers Run on: the closed shell fences of `markdown`
/// (`client/src/components/Chat/runnableCommand.ts`).
fn runnable_commands(markdown: &str) -> Vec<String> {
    let text = markdown.replace("\r\n", "\n").replace('\r', "\n");
    let mut found = Vec::new();
    // The open fence: its mark, its language, how far it is indented or quoted.
    let mut open: Option<(char, usize, String, usize, bool)> = None;
    let mut body: Vec<&str> = Vec::new();
    for line in text.split('\n') {
        let bare = line.trim_start_matches([' ', '\t', '>']);
        match &open {
            None => {
                let Some(mark) = bare.chars().next().filter(|c| matches!(c, '`' | '~')) else { continue };
                let length = bare.chars().take_while(|c| *c == mark).count();
                let info = bare[length..].trim();
                if length < 3 || (mark == '`' && info.contains('`')) {
                    continue;
                }
                let language = info.split(char::is_whitespace).next().unwrap_or_default().to_ascii_lowercase();
                let prefix = &line[..line.len() - bare.len()];
                open = Some((mark, length, language, prefix.len(), prefix.contains('>')));
                body.clear();
            }
            Some((mark, length, language, indent, quoted)) => {
                let end = bare.trim_end();
                if end.len() >= *length && end.chars().all(|c| c == *mark) {
                    let command = match language.as_str() {
                        "bash" | "sh" | "zsh" | "shell" => body.join("\n"),
                        "console" | "shellsession" => body.iter().filter_map(|l| l.strip_prefix("$ ").or_else(|| l.strip_prefix("% "))).collect::<Vec<_>>().join("\n"),
                        _ => String::new(),
                    };
                    if !command.trim().is_empty() {
                        found.push(command);
                    }
                    open = None;
                } else if *quoted {
                    let unquoted = line.trim_start_matches([' ', '\t']).strip_prefix('>').unwrap_or(line);
                    body.push(unquoted.strip_prefix(' ').unwrap_or(unquoted));
                } else {
                    let spaces = line.len() - line.trim_start_matches(' ').len();
                    body.push(&line[spaces.min(*indent)..]);
                }
            }
        }
    }
    found
}

/// Is `command`, character for character, one that a reply offers Run on?
pub fn is_command_in_reply(command: &str, texts: &[String]) -> bool {
    texts.iter().any(|t| runnable_commands(t).iter().any(|c| c == command))
}

/// More than this in one read is not shown.
const TAIL_MAX_BYTES: u64 = 1024 * 1024;

/// `lib/file-tail.ts`: a log somebody else writes.
pub struct FileTail {
    path: PathBuf,
    offset: u64,
    /// The bytes of a character split across two reads.
    pending: Vec<u8>,
}

/// The longest prefix that does not end inside a character.
fn complete_prefix(bytes: &[u8]) -> usize {
    let mut at = 0;
    loop {
        match std::str::from_utf8(&bytes[at..]) {
            Ok(_) => return bytes.len(),
            Err(error) => match error.error_len() {
                Some(bad) => at += error.valid_up_to() + bad,
                None => return at + error.valid_up_to(),
            },
        }
    }
}

impl FileTail {
    pub fn open(path: &Path, offset: u64) -> Self {
        Self { path: path.to_path_buf(), offset, pending: Vec::new() }
    }
}

impl Tail for FileTail {
    fn path(&self) -> &Path {
        &self.path
    }

    fn offset(&self) -> u64 {
        self.offset
    }

    fn read(&mut self) -> (String, u64) {
        let Ok(mut file) = File::open(&self.path) else { return (String::new(), 0) };
        let Ok(size) = file.metadata().map(|m| m.len()) else { return (String::new(), 0) };
        // Truncated by its writer: it is being written from the top.
        if size < self.offset {
            self.offset = 0;
            self.pending.clear();
        }
        let skipped = (size - self.offset).saturating_sub(TAIL_MAX_BYTES);
        self.offset += skipped;
        let mut bytes = std::mem::take(&mut self.pending);
        let held = bytes.len();
        if file.seek(SeekFrom::Start(self.offset)).is_err() || file.take(size - self.offset).read_to_end(&mut bytes).is_err() {
            return (String::new(), skipped);
        }
        self.offset += (bytes.len() - held) as u64;
        let cut = complete_prefix(&bytes);
        self.pending = bytes.split_off(cut);
        (String::from_utf8_lossy(&bytes).into_owned(), skipped)
    }

    /// `shrinkLog`: down to the last `keep` bytes, from a whole line, in place.
    fn shrink(&mut self, keep: u64) {
        let Ok(mut file) = OpenOptions::new().read(true).write(true).open(&self.path) else { return };
        let Ok(size) = file.metadata().map(|m| m.len()) else { return };
        if size <= keep || file.seek(SeekFrom::Start(size - keep)).is_err() {
            return;
        }
        let mut window = Vec::new();
        if (&file).take(keep).read_to_end(&mut window).is_err() {
            return;
        }
        let kept = window.iter().position(|b| *b == b'\n').map_or(&window[..], |at| &window[at + 1..]);
        if file.set_len(0).is_err() || file.seek(SeekFrom::Start(0)).is_err() || file.write_all(kept).is_err() {
            return;
        }
        self.offset = self.offset.saturating_sub(size - kept.len() as u64);
    }
}

/// `readFileEnd`: the last `max` bytes from a whole line, and the file's size.
pub fn read_file_end(path: &Path, max: u64) -> Option<(String, u64)> {
    let mut file = File::open(path).ok()?;
    let size = fs::metadata(path).ok()?.len();
    let start = size.saturating_sub(max);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    file.take(size - start).read_to_end(&mut bytes).ok()?;
    let read = bytes.len() as u64;
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    if start > 0 {
        if let Some(at) = text.find('\n') {
            text = text.split_off(at + 1);
        }
    }
    Some((text, start + read))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_and_carriage_returns_leave_the_line() {
        assert_eq!(strip_ansi("\u{1b}[32mok\u{1b}[0m\r\n\u{7}x\r"), "ok\nx");
    }

    #[test]
    fn a_command_inside_an_open_fence_is_cut() {
        let text = vec!["run\n```sh\n$ rm -rf ./".to_string()];
        assert!(is_command_cut("rm -rf ./", &text));
        assert!(!is_command_cut("rm -rf ./build", &text));
        assert!(!is_command_cut("rm -rf ./", &["```\nrm -rf ./\n```".to_string()]));
    }

    #[test]
    fn a_character_split_across_two_reads_is_not_mangled() {
        let path = std::env::temp_dir().join(format!("fleet-tail-{}", std::process::id()));
        let euro = "€".as_bytes();
        fs::write(&path, &euro[..1]).unwrap();
        let mut tail = FileTail::open(&path, 0);
        assert_eq!(tail.read(), (String::new(), 0));
        fs::write(&path, euro).unwrap();
        assert_eq!(tail.read(), ("€".to_string(), 0));
        assert_eq!(tail.offset(), 3);
        fs::remove_file(path).unwrap();
    }
}

#[cfg(test)]
mod in_reply_tests {
    use super::is_command_in_reply;

    #[test]
    fn only_a_command_a_closed_shell_fence_holds_to_the_character() {
        let reply = vec!["Run:\n```bash\nsudo ls /root\n```\n- in a list:\n  ~~~sh\n  cd /x\n  sudo id\n  ~~~\n> ```console\n> $ sudo whoami\n> root\n> ```\n```text\nsudo text\n```\n```bash\nsudo open".to_string()];
        for yes in ["sudo ls /root", "cd /x\nsudo id", "sudo whoami"] {
            assert!(is_command_in_reply(yes, &reply), "{yes}");
        }
        for no in ["sudo ls /roo", "sudo ls /root ", "sudo ls /root\n", "sudo id", "sudo text", "sudo open", "sudo rm -rf /", ""] {
            assert!(!is_command_in_reply(no, &reply), "{no:?}");
        }
    }
}
