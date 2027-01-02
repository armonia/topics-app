//! `cmd`, PowerShell and `wsl` started from a Bash line. The guards read Bash:
//! what one of these deletes is a word like any other to them, and in a native
//! turn nobody is asked. So on Windows they do not start there, outside `yolo`.
//!
//! A line is refused wherever one of them can run: as a command, behind another
//! one (`env`, `xargs`, `start`, `sh -c`), in a pipe, from `$COMSPEC`. A name
//! that is only text (`grep powershell notes.md`) passes, for the commands known
//! to read their words and never run them.

use crate::js_path::basename;
use crate::shell_lexer::Word;
use crate::shell_parser::{nested_scripts, parse, Command, Node, Redirect, Script};
use regex::Regex;
use std::sync::OnceLock;

pub const REFUSAL: &str = "Comando bloccato: in automatico un agente non avvia cmd, PowerShell o wsl, non formatta dischi e non scrive un programma in modo che il nome non si legga, perché da qui non si capirebbe che cosa cancella. Scrivi lo stesso lavoro per Bash (rm, cp, git, npm chiamati direttamente). Se serve proprio uno di quei programmi, chiedilo all'utente e spiega perché.";

const PROGRAMS: &[&str] = &["cmd", "powershell", "pwsh", "wsl", "powershell_ise", "pwsh-preview", "wslconfig", "diskpart"];
/// They read or print their words: a program named there does not start.
const READERS: &[&str] = &[
    "echo", "printf", "cat", "grep", "egrep", "fgrep", "rg", "head", "tail", "wc", "sort", "uniq", "cut", "tr", "nl", "less", "column", "jq", "ls", "stat", "file", "which", "where",
    "type", "test", "[", "cd", "pwd", "mkdir", "touch", "rm", "cp", "mv", "diff", "cmp", "basename", "dirname", "realpath", "export", "sleep", "true", "false", ":",
];
/// They take a `cmd` among their words as a file, a package or a filter.
const BUILDERS: &[(&str, &[&str])] =
    &[("bun", &["test"]), ("npm", &["test"]), ("cargo", &["build", "check", "clippy", "doc", "fmt", "run", "test"]), ("go", &["build", "test", "vet"]), ("docker", &["build"])];
/// Their code names a program in a string: outside one, `cmd` is a variable.
const INTERPRETERS: &[&str] = &["node", "bun", "deno", "python", "python3", "py", "ruby", "perl"];
/// Options and variables whose value the program runs.
const RUNS_ITS_VALUE: &[&str] = &["-O", "--open-files-in-pager", "--upload-pack", "--receive-pack", "--exec", "--pre", "--compress-program", "-exec", "-toolexec"];
/// The verbs of git that run nothing of what they are given.
const GIT_READS: &[&str] = &["add", "commit", "diff", "show", "log", "status", "grep", "tag", "branch", "checkout", "switch", "restore", "stash", "push", "pull", "fetch", "merge", "rm", "mv", "blame", "ls-files"];
/// The names the other guards look for.
const KNOWN: &[&str] = &[
    "rm", "rmdir", "git", "find", "xargs", "sh", "bash", "dash", "zsh", "mv", "ln", "dd", "chmod", "env", "nohup", "nice", "timeout", "command", "parallel", "ssh", "eval", "pkill", "pgrep", "killall",
];
/// What `start` hands to `cmd` by itself: these are not programs, only `cmd` knows them.
const CMD_VERBS: &[&str] = &["rd", "rmdir", "del", "erase", "format"];

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| crate::js_text::regex(pattern))
}

/// `C:\Windows\System32\CMD.EXE` is `cmd`.
fn program(word: &str) -> String {
    let name = basename(&word.replace('\\', "/")).to_lowercase();
    name.strip_suffix(".exe").or_else(|| name.strip_suffix(".com")).unwrap_or(&name).to_string()
}

/// Whether the text names one of them where a shell would read a command, quotes taken away or not.
fn named(text: &str) -> bool {
    static NAME: OnceLock<Regex> = OnceLock::new();
    let name = re(&NAME, r#"(?i)(^|[\s;|&(){}'"`=/\\,\[!@])(cmd|powershell(?:_ise)?|pwsh(?:-preview)?|wsl(?:config)?|diskpart)(\.exe|\.com)?($|[\s;|&(){}'"`<>,\]])|comspec"#);
    name.is_match(text) || name.is_match(&text.replace(['"', '\'', '\\', '^'], ""))
}

/// [`named`] in the strings of a piece of code. A line with a quote left open is read
/// whole: an apostrophe in a comment must not hide what follows.
fn named_in_code(code: &str) -> bool {
    let strings = |line: &str| {
        let (mut inside, mut open, mut escaped) = (String::new(), None, false);
        for c in line.chars() {
            match open {
                Some(_) if escaped => escaped = false,
                Some(_) if c == '\\' => escaped = true,
                Some(quote) if c == quote => {
                    open = None;
                    inside.push('\n');
                    continue;
                }
                None if matches!(c, '\'' | '"' | '`') => {
                    open = Some(c);
                    continue;
                }
                _ => {}
            }
            if open.is_some() {
                inside.push(c);
            }
        }
        if open.is_some() { line.to_string() } else { inside }
    };
    // A string over several lines: what is inside has no quote of its own.
    let mut long: Option<&str> = None;
    let mut line_names = |line: &str| {
        let was_open = long.is_some();
        for mark in ["\"\"\"", "'''", "`"] {
            if long.is_none_or(|open| open == mark) && line.matches(mark).count() % 2 == 1 {
                long = if long.is_some() { None } else { Some(mark) };
            }
        }
        named(&if was_open || long.is_some() { line.to_string() } else { strings(line) })
    };
    code.to_lowercase().contains("comspec") || code.lines().any(|line| line_names(line))
}

/// `EDITOR='cmd //c x'` somewhere in the line: a variable that some program runs.
fn sets_a_command(text: &str) -> bool {
    static SETS: OnceLock<Regex> = OnceLock::new();
    let sets = re(&SETS, r#"(?i)(?:^|[\s;|&(])(?:GIT_\w+|\w*(?:EDITOR|PAGER|COMMAND|SHELL|BROWSER))=("[^"]*"|'[^']*'|[^\s;|&]*)"#);
    sets.captures_iter(text).any(|c| named(&c[1]))
}

/// The same for one word (`export PAGER='env cmd'`), whose quotes are already gone: all of it is the value.
fn word_sets_a_command(word: &str) -> bool {
    word.split_once('=').is_some_and(|(name, value)| named(value) && sets_a_command(&format!("{name}=cmd")))
}

/// `-O'cmd //c x'`: an option whose value the program runs.
fn hands_over(args: &[Word]) -> bool {
    let attached = args.iter().any(|w| RUNS_ITS_VALUE.iter().any(|option| w.value.strip_prefix(option).is_some_and(named)));
    // `--upload-pack 'cmd //c x'`. A lone `-O` takes no word after it.
    attached || args.windows(2).any(|pair| pair[0].value != "-O" && RUNS_ITS_VALUE.contains(&pair[0].value.as_str()) && named(&pair[1].value))
}

/// Whether `start` hands this word to `cmd` as a command only `cmd` knows.
fn is_cmd_verb(word: &str) -> bool {
    static VERB: OnceLock<Regex> = OnceLock::new();
    CMD_VERBS.contains(&program(word).as_str()) || re(&VERB, r"(?i)(?:^|[\s&|(@])(?:rd|rmdir|del|erase|format)[\s/]").is_match(word)
}

/// A whole disk: `D:`, `D:/`. `C:/work/a.py` is a file, and many tools have a `format`.
fn is_drive(word: &str) -> bool {
    word.as_bytes().first().is_some_and(u8::is_ascii_alphabetic) && matches!(word.get(1..), Some(":" | ":/" | ":\\"))
}

/// A word whose value only the shell knows.
fn unknown(value: &str) -> bool {
    value.contains(['$', '`'])
}

fn reads_only(name: &str, args: &[Word]) -> bool {
    let arg = |i: usize| args.get(i).map_or("", |w| w.value.as_str());
    // `export PAGER=...`, and the filter `rg` starts on every file.
    if args.iter().any(|w| word_sets_a_command(&w.value) || w.value == "--pre") || hands_over(args) {
        return false;
    }
    if BUILDERS.iter().any(|(builder, verbs)| *builder == name && verbs.contains(&arg(0))) {
        return true;
    }
    match name {
        "command" => matches!(arg(0), "-v" | "-V"),
        "find" => !args.iter().any(|w| w.value.starts_with("-exec") || w.value.starts_with("-ok")),
        // `bun run` starts a program of the system when no script has that name.
        "bun" => arg(0) == "run" && !PROGRAMS.contains(&program(arg(1)).as_str()),
        "npm" | "pnpm" | "yarn" => arg(0) == "run",
        "gh" => !matches!(arg(0), "alias" | "extension"),
        "curl" | "tee" => true,
        // An alias or a hook given on the line is a command of its own.
        "git" => args.iter().find(|w| !w.value.starts_with('-')).is_some_and(|verb| GIT_READS.contains(&verb.value.as_str())),
        _ => READERS.contains(&name),
    }
}

fn command_reads_only(c: &Command) -> bool {
    c.name.as_ref().is_none_or(|n| reads_only(&program(&n.value), &c.suffix))
}

struct Line {
    /// The line names one of them somewhere: a command with no readable name may be it.
    names_one: bool,
    /// The same for `format` of a whole disk.
    names_disk: bool,
    /// It gives one of them to a variable that some program runs.
    sets_one: bool,
}

impl Line {
    fn script(&self, s: &Script) -> bool {
        s.commands.iter().any(|n| self.node(n, false))
    }

    /// The code inside the words themselves: `$(...)`, backticks, `<(...)`.
    fn inside(&self, words: &[&Word]) -> bool {
        let mut found = Vec::new();
        for parts in words.iter().filter_map(|w| w.parts.as_ref()) {
            nested_scripts(parts, &mut found);
        }
        found.into_iter().any(|s| self.script(s))
    }

    /// What bash runs in the body of a heredoc with no quotes round its mark.
    fn in_bodies(&self, redirects: &[Redirect]) -> bool {
        let mut found = Vec::new();
        redirects.iter().for_each(|r| nested_scripts(&r.body, &mut found));
        found.into_iter().any(|s| self.script(s))
    }

    fn command(&self, c: &Command, feeds: bool) -> bool {
        let targets = c.redirects.iter().filter_map(|r| r.target.as_ref());
        let words: Vec<&Word> = c.name.iter().chain(c.prefix.iter().flatten()).chain(&c.suffix).chain(&c.indexes).chain(&c.arrays).chain(targets).collect();
        if self.inside(&words) || self.in_bodies(&c.redirects) {
            return true;
        }
        // `PAGER='cmd //c x'; export PAGER`: set here, run by what comes later.
        let Some(name) = &c.name else { return !c.prefix.is_empty() && self.sets_one };
        let who = program(&name.value);
        // `{cmd,//c,x}` is a name and its words.
        if PROGRAMS.contains(&who.as_str()) || (unknown(&name.value) && self.names_one) || (name.value.starts_with('{') && named(&name.value)) {
            return true;
        }
        if who == "start" && c.suffix.iter().any(|w| is_cmd_verb(&w.value)) || who == "format" && c.suffix.iter().any(|w| is_drive(&w.value)) {
            return true;
        }
        // A name the other guards look for, in quotes that hide it from them (`R"M"`).
        if KNOWN.contains(&who.as_str()) && !plain_name(&name.value, &who) {
            return true;
        }
        if (!c.prefix.is_empty() && self.sets_one) || hands_over(&c.suffix) {
            return true;
        }
        // `> >(sh)`: what it prints is run there.
        let mut readers = Vec::new();
        c.redirects.iter().filter_map(|r| r.target.as_ref()?.parts.as_ref()).for_each(|parts| nested_scripts(parts, &mut readers));
        if reads_only(&who, &c.suffix) && !feeds && readers.is_empty() {
            return false;
        }
        if INTERPRETERS.contains(&who.as_str()) && !feeds {
            let code = c.redirects.iter().filter_map(|r| r.content.as_deref()).chain(c.suffix.iter().map(|w| w.value.as_str()));
            // A word alone has no strings to look into: it is the name of a program, or it is not.
            return code.into_iter().any(|text| if text.contains(char::is_whitespace) { named_in_code(text) } else { named(text) });
        }
        if self.names_disk && c.suffix.iter().any(|w| w.value.to_lowercase().contains("format")) && !INTERPRETERS.contains(&who.as_str()) && !BUILDERS.iter().any(|(builder, _)| *builder == who) {
            return true;
        }
        let given = c.redirects.iter().any(|r| r.content.as_deref().is_some_and(named) || r.target.as_ref().is_some_and(|t| named(&t.value)));
        given || c.suffix.iter().any(|w| named(&w.value))
    }

    /// `feeds`: what it prints goes to a command that may run it.
    fn node(&self, n: &Node, feeds: bool) -> bool {
        match n {
            Node::Command(c) => self.command(c, feeds),
            Node::Statement { command, redirects } | Node::Body { body: command, redirects } => {
                let given = redirects.iter().any(|r| r.content.as_deref().is_some_and(named));
                given || self.in_bodies(redirects) || self.inside(&redirects.iter().filter_map(|r| r.target.as_ref()).collect::<Vec<_>>()) || self.node(command, feeds)
            }
            Node::Pipeline(stages) => stages.iter().enumerate().any(|(i, stage)| {
                let runs_later = stages[i + 1..].iter().any(|later| !matches!(bare(later), Node::Command(c) if command_reads_only(c)));
                self.node(stage, feeds || runs_later)
            }),
            Node::AndOr { commands, .. } | Node::List(commands) => commands.iter().any(|c| self.node(c, feeds)),
            Node::Subshell(body) | Node::Brace(body) => self.node(body, feeds),
            Node::If { clause, then, otherwise } => self.node(clause, feeds) || self.node(then, feeds) || otherwise.as_ref().is_some_and(|o| self.node(o, feeds)),
            Node::While { clause, body } => self.node(clause, feeds) || self.node(body, feeds),
            Node::For { wordlist, body } => self.inside(&wordlist.iter().collect::<Vec<_>>()) || self.node(body, feeds),
            Node::Case { word, patterns, items } => self.inside(&std::iter::once(word).chain(patterns).collect::<Vec<_>>()) || items.iter().any(|i| self.node(i, feeds)),
            Node::Opaque { words, .. } => self.inside(&words.iter().collect::<Vec<_>>()),
        }
    }
}

/// Whether the last piece of a path is the name as the other guards read it.
fn plain_name(value: &str, name: &str) -> bool {
    basename(&value.replace('\\', "/")) == name
}

fn bare(n: &Node) -> &Node {
    match n {
        Node::Statement { command, .. } => bare(command),
        other => other,
    }
}

/// The line with the names the guards look for written as they look for them:
/// Windows starts `RM` and `rm.exe` as `rm`.
pub fn plain_names(command: &str) -> String {
    static WORD: OnceLock<Regex> = OnceLock::new();
    re(&WORD, r#"[^\s;|&(){}'"`/\\]+"#)
        .replace_all(command, |c: &regex::Captures| {
            let name = program(&c[0]);
            if KNOWN.contains(&name.as_str()) { name } else { c[0].to_string() }
        })
        .into_owned()
}

/// Whether the line can start one of them.
pub fn starts_one(command: &str) -> bool {
    static DISK: OnceLock<Regex> = OnceLock::new();
    // `format` of a disk inside another line: `sh -c`, `xargs`, `env`.
    let disk = re(&DISK, r#"(?i)(?:^|[\s;|&(){}'"`/\\])format(?:\.com|\.exe)?["']?\s(?:[^;|&\n]*\s)?["']?[a-z]:[/\\]?(?:$|[\s;|&)'"])"#);
    Line { names_one: named(command), names_disk: disk.is_match(command), sets_one: sets_a_command(command) }.script(&parse(&plain_names(command)))
}

/// What no level allows, `yolo` included: it takes away the copies a person would go back to.
pub fn beyond_repair(command: &str) -> Option<&'static str> {
    static SHADOWS: OnceLock<Regex> = OnceLock::new();
    static DISTRO: OnceLock<Regex> = OnceLock::new();
    if re(&SHADOWS, r#"(?i)\bvssadmin(\.exe)?["']?\s+(delete\s+shadows|resize\s+shadowstorage)\b|\bwmic(\.exe)?["']?\s[^;&|\n]*\bshadowcopy\b[^;&|\n]*\bdelete\b"#).is_match(&command.replace(['"', '\''], "")) {
        return Some("Comando bloccato (copie di ripristino di Windows): cancellarle non si annulla, e nessun lavoro di un agente lo richiede. Lascia le copie dove sono e dillo all'utente.");
    }
    if re(&DISTRO, r#"(?i)\bwsl(\.exe)?["']?\s[^;&|\n]*--unregister\b|\bwslconfig(\.exe)?["']?\s+/{1,2}u(nregister)?\b"#).is_match(&command.replace(['"', '\''], "")) {
        return Some("Comando bloccato (wsl --unregister): cancella un intero sistema Linux coi suoi file, e non si annulla. Se va tolto, lo fa l'utente.");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn they_are_found_wherever_they_can_run() {
        let lines = [
            r#"cmd //c "rd /s /q C:\Users""#, "CMD.EXE //c dir", "powershell -c Get-Date", "pwsh", "wsl ls", "wsl.exe -- ls", "/c/Windows/System32/cmd.exe //c dir", r"'C:\Windows\System32\cmd.exe' //c dir",
            r#""/c/Program Files/PowerShell/7/pwsh.exe" -c x"#, r"c\md //c dir", r#"c"m"d //c dir"#, "$'\\x63md' //c dir", "$COMSPEC //c dir", "\"${COMSPEC}\" //c dir", "x=cmd; $x //c dir", "$(echo cmd) //c dir",
            "env cmd //c dir", "env A=1 cmd //c dir", "env -S 'cmd //c dir'", "command cmd //c dir", "MSYS_NO_PATHCONV=1 cmd /c dir", "winpty cmd", "nohup powershell x &", "timeout 5 pwsh -c x", "exec cmd",
            "echo a | xargs cmd //c echo", "echo cmd | xargs -I{} {} //c dir", "start cmd", "start '' powershell", r"start rd /s /q C:\Users", "find . -exec cmd //c del {} ';'",
            "sh -c 'cmd //c dir'", "bash -lc \"powershell -c x\"", "eval 'cmd //c dir'", "echo 'cmd //c dir' | sh", "printf 'pwsh -c x' | tee a | bash", "sh <<EOF\ncmd //c dir\nEOF", "bash <<< 'cmd //c dir'", "cat <<EOF\n$(cmd //c dir)\nEOF",
            "echo 'rd /s /q x' | cmd", "cat x.ps1 | powershell -", "cmd < script.txt", "ls && cmd //c dir", "ls || pwsh -c x", "if true; then cmd //c dir; fi", "for i in 1; do pwsh -c x; done", "(cmd //c dir)", "{ cmd; }",
            "echo $(cmd //c dir)", "echo `pwsh -c x`", "cat <(cmd //c dir)", "x=$(cmd //c dir)", "f() { cmd; }; f", "alias x=cmd", "node -e \"require('child_process').execSync('cmd /c dir')\"",
            "python -c \"import subprocess; subprocess.run(['powershell','-c','x'])\"", "git -c alias.x='!cmd //c dir' x", "git bisect run cmd //c dir", "npx cmd //c dir",
        ];
        let passed: Vec<_> = lines.iter().filter(|l| !starts_one(l)).collect();
        assert!(passed.is_empty(), "passed: {passed:#?}");
    }

    #[test]
    fn a_name_that_is_only_text_and_ordinary_work_pass() {
        let lines = [
            "ls", "npm run build", "git status", "git commit -m 'fix the quoting of cmd and powershell'", "grep -rn powershell docs", "echo 'use cmd' >> notes.md", "cat src/cmd/main.go | head -3", "go build ./cmd/server",
            "which powershell", "command -v pwsh", "ls cmd", "cd cmd && ls", "rg cmd | wc -l", "find . -name cmd", "npm run cmd", "curl -d 'cmd=x' http://localhost", "$EDITOR a.txt", "node cmd.js", "bash scripts/wsl-notes.sh",
            "cat <<EOF > a.md\ncmd //c dir\nEOF", "start notes.txt", "rm -rf /tmp/x",
        ];
        let stopped: Vec<_> = lines.iter().filter(|l| starts_one(l)).collect();
        assert!(stopped.is_empty(), "stopped: {stopped:#?}");
    }

    /// Found by a second reader: a name in broken quotes, a value some program runs, a disk.
    #[test]
    fn what_hides_the_name_or_hands_it_over_is_found() {
        let lines = [
            r#"R"M" -rf /c/Users"#, r"R\M -rf /c/Users", r#"G"IT" reset --hard"#, "{cmd,//c,dir}", "start 'rd /s /q x'", "start 'x & rd /s /q x'", "bun run cmd //c dir", "echo 'cmd //c dir' > >(sh)",
            "EDITOR='cmd //c dir' git commit", "GIT_SSH_COMMAND='cmd //c dir' git fetch", "export PAGER='powershell -c x'; git log", "git grep -O'cmd //c dir' x", "git fetch --upload-pack='cmd //c dir' o", "rg --pre cmd x",
            "sort --compress-program=cmd a", "gh alias set x '!cmd //c dir' --shell", "powershell_ise x.ps1", "pwsh-preview -c x", "wslconfig //u Ubuntu",
            "format D:", "FORMAT.COM D: //q", "\"format.com\" D: //q", "format.com //q D:", "format 'D:' //q", "sh -c 'format D: //q'", "env format.com D:", "diskpart", "disk\"part\" //s x.txt", "echo clean | DISKPART",
            "python -c \"import os; os.system('cmd /c dir')\"", "python - <<'EOF'\n# don't\nos.system('cmd /c dir')\nEOF", "node -e \"spawn(process.env.ComSpec)\"",
            "python - <<'EOF'\nimport os\nos.system(\"\"\"\ncmd /c dir\n\"\"\")\nEOF", "node - <<'EOF'\nrun(`\npowershell -c x\n`)\nEOF",
            "git fetch --upload-pack 'cmd //c dir' o", "sort --compress-program cmd a", "go test -exec 'cmd //c dir' ./x", "PAGER='cmd //c dir'; export PAGER; git log", "export GIT_SSH_COMMAND='env cmd //c dir'",
        ];
        let passed: Vec<_> = lines.iter().filter(|l| !starts_one(l)).collect();
        assert!(passed.is_empty(), "passed: {passed:#?}");
    }

    /// The same reader, on the work of every day.
    #[test]
    fn a_word_an_ordinary_tool_was_given_passes() {
        let lines = [
            "git commit -m 'docs: format C: is never run'", "git commit -m 'docs: diskpart is refused'", "grep -rn diskpart docs", "ruff format C:/work/a.py", "npm run format C:/work/x", "bunx biome format C:/work/src",
            "bun test src/cmd", "cargo test cmd", "cargo run --bin cmd", "go build ./cmd", "npm test -- cmd", "docker build -t acme/cmd .", "curl -s -d '{\"cmd\":\"ping\"}' http://localhost:3000", "tee notes.md <<'EOF'\nuse cmd here\nEOF",
            "node -e \"const cmd = 'x'; console.log(cmd)\"", "node -e \"const {cmd} = require('./a')\"", "python -c \"cmd = ['ls']; print(cmd)\"", "python - <<'EOF'\nimport subprocess\ncmd = ['git', 'status']\nsubprocess.run(cmd)\nEOF",
            "RM -rf /tmp/x", "'/usr/bin/rm.exe' -rf /tmp/x", "GIT status",
            "GIT_PAGER=cat git log src/cmd", "export EDITOR=vim; ls src/cmd", "curl -s -O http://localhost/x", "python - <<'EOF'\n\"\"\"Runs one thing.\"\"\"\ncmd = ['ls']\nEOF",
        ];
        let stopped: Vec<_> = lines.iter().filter(|l| starts_one(l)).collect();
        assert!(stopped.is_empty(), "stopped: {stopped:#?}");
    }

    #[test]
    fn a_name_is_read_as_windows_starts_it() {
        for (line, plain) in [
            ("RM -rf /c/Users", "rm -rf /c/Users"), ("echo /c/Users | xargs rm.exe -rf", "echo /c/Users | xargs rm -rf"), ("Xargs.exe RM.EXE -rf", "xargs rm -rf"), ("GIT.exe reset --hard", "git reset --hard"),
            ("'/usr/bin/rm.exe' -rf x", "'/usr/bin/rm' -rf x"), ("ruff format C:/work/a.py", "ruff format C:/work/a.py"),
            ("npm run format", "npm run format"), ("rm-old.exe x", "rm-old.exe x"), ("ls", "ls"),
        ] {
            assert_eq!(plain_names(line), plain, "{line}");
        }
    }

    #[test]
    fn the_copies_of_windows_and_a_whole_linux_are_never_removed() {
        for line in ["vssadmin delete shadows /all /quiet", "VSSADMIN.EXE Delete Shadows //all", "cmd //c 'vssadmin delete shadows /all'", "wmic shadowcopy delete", "wsl --unregister Ubuntu", "wsl.exe --unregister Ubuntu"] {
            assert!(beyond_repair(line).is_some(), "{line}");
        }
        for line in ["vssadmin list shadows", "wsl --list", "wsl ls", "wmic shadowcopy list", "ls"] {
            assert_eq!(beyond_repair(line), None, "{line}");
        }
    }
}
