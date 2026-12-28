//! The pure text and environment helpers of `utils/path-env.ts`,
//! `shared/cut-fence.ts` and `lib/file-tail.ts` that the registry's routes use.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::time::Duration;

use regex::Regex;

use super::persist::output_within;
use crate::ports::commands::Tail;

/// `stripAnsi`: escape sequences, control bytes and the `\r` of a PTY.
pub fn strip_ansi(input: &str) -> String {
    static ANSI: OnceLock<Option<Regex>> = OnceLock::new();
    static CONTROL: OnceLock<Option<Regex>> = OnceLock::new();
    static PREAMBLE: OnceLock<Option<Regex>> = OnceLock::new();
    // `script(1)` of macOS prints a caret-notation EOT followed by backspaces.
    let preamble = PREAMBLE.get_or_init(|| Regex::new(r"\^[A-Z](\x08+)").ok());
    let ansi = ANSI.get_or_init(|| {
        Regex::new(r"[\x1b\x{9b}][\[\]()#;?]*(?:(?:(?:[a-zA-Z0-9]*(?:;[a-zA-Z0-9]*)*)?\x07)|(?:(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-PRZcf-ntqry=><~]))").ok()
    });
    let control = CONTROL.get_or_init(|| Regex::new(r"[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]").ok());
    let mut out = input.to_string();
    if let Some(re) = preamble {
        out = re.replace_all(&out, "$1").into_owned();
    }
    for re in [ansi, control].into_iter().flatten() {
        out = re.replace_all(&out, "").into_owned();
    }
    out.replace("\r\n", "\n").replace('\r', "")
}

/// The home of the account database, not `$HOME`: a sandbox may override it.
pub fn real_home() -> String {
    static HOME: OnceLock<String> = OnceLock::new();
    HOME.get_or_init(|| account_home().filter(|h| !h.is_empty()).or_else(|| std::env::var("HOME").ok()).unwrap_or_default()).clone()
}

#[cfg(unix)]
fn account_home() -> Option<String> {
    let mut buffer = vec![0 as libc::c_char; 16 * 1024];
    // SAFETY: `passwd` is plain data and every pointer outlives the call.
    unsafe {
        let mut entry: libc::passwd = std::mem::zeroed();
        let mut found: *mut libc::passwd = std::ptr::null_mut();
        let failed = libc::getpwuid_r(libc::getuid(), &mut entry, buffer.as_mut_ptr(), buffer.len(), &mut found);
        if failed != 0 || found.is_null() || entry.pw_dir.is_null() {
            return None;
        }
        Some(std::ffi::CStr::from_ptr(entry.pw_dir).to_string_lossy().into_owned())
    }
}

#[cfg(not(unix))]
fn account_home() -> Option<String> {
    std::env::var("USERPROFILE").ok()
}

fn extra_paths(home: &str) -> Vec<String> {
    if cfg!(windows) {
        return [".local\\bin", ".bun\\bin", ".cargo\\bin", "AppData\\Roaming\\npm", "AppData\\Local\\Microsoft\\WinGet\\Links"].iter().map(|d| format!("{home}\\{d}")).collect();
    }
    let mine = [".local/bin", ".bun/bin", ".cargo/bin", ".deno/bin", ".volta/bin", ".npm-global/bin"].iter().map(|d| format!("{home}/{d}"));
    let system = ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/local/sbin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
    mine.chain(system.map(String::from)).collect()
}

/// `loginShellPath`: the PATH of the person's interactive shell, asked once.
fn login_shell_path() -> &'static str {
    static FOUND: OnceLock<String> = OnceLock::new();
    FOUND.get_or_init(|| {
        if cfg!(windows) {
            return String::new();
        }
        let shell = std::env::var("SHELL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "/bin/zsh".into());
        let mut command = Command::new(shell);
        command.args(["-lic", "printf \"__TP__%s__TP__\" \"$PATH\""]);
        let out = output_within(command, Duration::from_secs(5)).unwrap_or_default();
        out.split("__TP__").nth(1).filter(|_| out.matches("__TP__").count() >= 2).map(|p| p.trim().to_string()).unwrap_or_default()
    })
}

/// `augmentPath`: the usual tool folders, the login shell's PATH, then `current`.
pub fn augment_path(current: &str) -> String {
    let separator = if cfg!(windows) { ';' } else { ':' };
    let mut seen = HashSet::new();
    extra_paths(&real_home())
        .into_iter()
        .chain(login_shell_path().split(separator).map(String::from))
        .chain(current.split(separator).map(String::from))
        .filter(|p| !p.is_empty() && seen.insert(p.clone()))
        .collect::<Vec<_>>()
        .join(&separator.to_string())
}

/// `augmentEnv`: `base`, then `extra`, with PATH augmented.
pub fn augment_env(base: impl IntoIterator<Item = (String, String)>, extra: impl IntoIterator<Item = (String, String)>) -> HashMap<String, String> {
    let mut env: HashMap<String, String> = base.into_iter().chain(extra).collect();
    let path = augment_path(env.get("PATH").map_or("", String::as_str));
    env.insert("PATH".into(), path);
    env
}

/// `wrapPty`: run under `script(1)` so that the child sees a terminal.
pub fn wrap_pty(argv: Vec<String>) -> Vec<String> {
    if argv.is_empty() {
        return argv;
    }
    if cfg!(target_os = "macos") {
        return ["script", "-F", "-q", "/dev/null"].iter().map(|s| s.to_string()).chain(argv).collect();
    }
    if cfg!(target_os = "linux") {
        let quoted = argv.iter().map(|a| format!("'{}'", a.replace('\'', "'\\''"))).collect::<Vec<_>>().join(" ");
        return vec!["script".into(), "-qfc".into(), quoted, "/dev/null".into()];
    }
    argv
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
