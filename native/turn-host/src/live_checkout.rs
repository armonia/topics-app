//! A native turn must never move HEAD of, nor rewrite the index or the tree of,
//! the checkout the production server runs from. Port of `evaluateBranchChange`
//! (`live-checkout-branch-guard.ts`) with its messages; git answers whether a
//! directory is that checkout, as it does on the server.

use regex::Regex;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

/// `git -C dir args...` with the server's 5 s ceiling; none when git fails.
fn git(dir: &str, args: &[&str]) -> Option<String> {
    let mut child = Command::new("git").arg("-C").arg(dir).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let out = child.wait_with_output().ok()?;
                return status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned());
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| crate::js_text::regex(pattern))
}

fn is_absolute(p: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    re(&RE, r"^([a-zA-Z]:)?[\\/]").is_match(p)
}

fn join(base: &str, rel: &str) -> String {
    if is_absolute(rel) {
        rel.to_string()
    } else {
        format!("{}/{rel}", base.trim_end_matches(['/', '\\']))
    }
}

/// `/^(['"])(.*)\1$/`: its `.` stops at a line terminator, and then the quotes stay.
fn unquote(t: &str) -> String {
    for q in ['\'', '"'] {
        if t.len() >= 2 && t.starts_with(q) && t.ends_with(q) && !t.contains(crate::js_text::is_js_line_terminator) {
            return t[1..t.len() - 1].to_string();
        }
    }
    t.to_string()
}

fn expand_home(p: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let home = crate::platform::home_var().map(|h| h.to_string_lossy().into_owned()).unwrap_or_else(|| "~".into());
    match re(&RE, r"^(~|\$HOME|\$\{HOME\})($|[\\/])").captures(p) {
        Some(c) => format!("{home}{}", &p[c.get(1).unwrap().end()..]),
        None => p.to_string(),
    }
}

/// A folder as the command's shell holds it: on Windows that is Git Bash, and
/// `cd ..` from `/c` leads to its root, not to `C:\\`.
fn in_shell(p: &str) -> String {
    if cfg!(windows) {
        return crate::js_path::to_git_bash(p);
    }
    p.to_string()
}

/// The same folder as git can open it (a drive, a network share); none when only the shell knows where it is.
fn on_disk(p: &str) -> Option<String> {
    let native = crate::js_path::from_bash(p);
    (!cfg!(windows) || !native.starts_with('/') || native.starts_with("//")).then_some(native)
}

fn normalize(p: &str) -> String {
    let mut out: Vec<&str> = Vec::new();
    let unified = p.replace('\\', "/");
    for part in unified.split('/') {
        match part {
            ".." => {
                out.pop();
            }
            "." | "" => {}
            s => out.push(s),
        }
    }
    format!("/{}", out.join("/"))
}

fn moves_head(args: &[String]) -> bool {
    let Some(sub) = args.first() else { return false };
    if sub != "checkout" && sub != "switch" {
        return false;
    }
    let rest = &args[1..];
    let branchy = |a: &str| matches!(a, "-b" | "-B" | "-c" | "-C" | "--orphan" | "--detach");
    if rest.iter().any(|a| a == "--") && !rest.iter().any(|a| branchy(a)) {
        return false;
    }
    let flags: Vec<&String> = rest.iter().filter(|a| a.starts_with('-')).collect();
    if flags.iter().any(|a| matches!(a.as_str(), "-p" | "--patch" | "--ours" | "--theirs" | "--merge")) {
        return false;
    }
    let positional: Vec<&String> = rest.iter().filter(|a| !a.starts_with('-')).collect();
    if flags.iter().any(|a| (a.len() >= 2 && matches!(&a.as_bytes()[..2], b"-b" | b"-B" | b"-c" | b"-C")) || matches!(a.as_str(), "--orphan" | "--detach" | "-d")) {
        return true;
    }
    if positional.is_empty() {
        return false;
    }
    !(sub == "checkout" && positional.len() == 1 && positional[0] == ".")
}

fn rewrites_index_or_tree(args: &[String], temp_index: bool, top: &str, at: &str) -> bool {
    let sub = args[0].as_str();
    let rest = &args[1..];
    match sub {
        "read-tree" | "update-index" => !temp_index,
        "checkout-index" => {
            let Some(k) = rest.iter().position(|a| a == "--prefix" || a.starts_with("--prefix=")) else { return true };
            let value = if rest[k] == "--prefix" { rest.get(k + 1).cloned() } else { Some(rest[k]["--prefix=".len()..].to_string()) };
            let Some(value) = value.filter(|v| !v.is_empty() && !v.contains(['$', '`'])) else { return true };
            let Some(value) = on_disk(&expand_home(&value)) else { return true };
            let place = |p: &str| if cfg!(windows) { normalize(p).to_lowercase() } else { resolved(p) };
            let target = place(&join(at, &value));
            let root = place(top);
            target == root || target.starts_with(&format!("{root}/"))
        }
        "rm" => true,
        "stash" => !matches!(rest.first().map(String::as_str), Some("list" | "show")),
        "clean" => {
            static DRY: OnceLock<Regex> = OnceLock::new();
            !rest.iter().any(|a| re(&DRY, r"^-[a-zA-Z]*n[a-zA-Z]*$|^--dry-run$").is_match(a))
        }
        "reset" => {
            let dash = rest.iter().position(|a| a == "--");
            let before = &rest[..dash.unwrap_or(rest.len())];
            if before.iter().any(|a| matches!(a.as_str(), "--hard" | "--soft" | "--keep" | "--merge")) {
                return true;
            }
            dash.is_none() && before.iter().any(|a| !a.starts_with('-') && a != "HEAD" && a != "@")
        }
        _ => false,
    }
}

/// A heredoc body is data for another program, never a command: drop it.
fn strip_heredocs(command: &str) -> String {
    static OPENER: OnceLock<Regex> = OnceLock::new();
    let opener = re(&OPENER, r#"<<(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([\w.-]+))"#);
    let mut kept: Vec<&str> = Vec::new();
    let mut delimiter: Option<String> = None;
    let mut tabs = false;
    for line in command.split('\n') {
        if let Some(d) = &delimiter {
            let candidate = if tabs { line.trim_start_matches('\t') } else { line };
            if candidate.strip_suffix('\r').unwrap_or(candidate) == d {
                delimiter = None;
            }
            continue;
        }
        kept.push(line);
        if let Some(c) = opener.captures(line).filter(|_| !line.contains("<<<")) {
            tabs = &c[1] == "-";
            delimiter = c.get(2).or(c.get(3)).or(c.get(4)).map(|m| m.as_str().to_string());
        }
    }
    kept.join("\n")
}

/// The main working tree at `dir`, when it is `only_root`.
fn live_top(dir: &str, only_root: &str) -> Option<String> {
    let out = git(dir, &["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"])?;
    let lines: Vec<&str> = out.split('\n').map(crate::js_text::trim).collect();
    let (git_dir, common, top) = (lines.first()?, lines.get(1)?, lines.get(2)?);
    if git_dir.is_empty() || common.is_empty() || git_dir != common {
        return None;
    }
    same_dir(top, only_root).then(|| top.to_string())
}

/// The folder as the kernel walks it: every link followed, `..` taken after it,
/// and the part that does not exist yet kept as written. On macOS `/tmp` and
/// `/var` are links into `/private`, and git prints what they point at.
fn resolved(p: &str) -> String {
    let mut real = std::path::PathBuf::new();
    for part in Path::new(p).components() {
        match part {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                real.pop();
            }
            other => {
                real.push(other);
                if let Ok(target) = std::fs::canonicalize(&real) {
                    real = target;
                }
            }
        }
    }
    real.to_string_lossy().into_owned()
}

/// Git's spelling of a top level against the server's. On Windows git prints
/// `C:/a/b` while the server and `canonicalize` say `C:\a\b` or `\\?\C:\a\b`, and
/// the file system ignores case: compared as is, the guard never matched there.
fn same_dir(top: &str, root: &str) -> bool {
    let root = root.trim_end_matches(['/', '\\']);
    if cfg!(windows) {
        let fold = |p: &str| p.strip_prefix(r"\\?\").unwrap_or(p).replace('\\', "/").trim_end_matches('/').to_lowercase();
        return fold(top) == fold(root);
    }
    resolved(top) == resolved(root)
}

const MOVES_HEAD: &str = "Refused: this is a live checkout, and a board agent never changes its branch. Work in your own worktree (the working directory you were started in) and commit there.";

/// `liveCheckoutRefusal`: why `command`, run in `cwd`, must not run against the checkout at `root`.
pub fn refusal(command: &str, cwd: &Path, root: &str) -> Option<String> {
    static TOKENS: OnceLock<Regex> = OnceLock::new();
    static SEGMENTS: OnceLock<Regex> = OnceLock::new();
    static GIT_IN: OnceLock<Regex> = OnceLock::new();
    let mut dir = in_shell(&cwd.to_string_lossy());
    let mut exported = false;
    let stripped = strip_heredocs(command);
    for segment in re(&SEGMENTS, r"&&|\|\||;|\||\n").split(&stripped) {
        let tokens: Vec<String> = re(&TOKENS, r#""[^"]*"|'[^']*'|\S+"#).find_iter(crate::js_text::trim(segment)).map(|m| unquote(m.as_str())).collect();
        if tokens.first().map(String::as_str) == Some("cd") {
            if let Some(t) = tokens.get(1).filter(|t| !t.is_empty()) {
                dir = join(&dir, &in_shell(&expand_home(t)));
                continue;
            }
        }
        // `/^GIT_INDEX_FILE=./`: a value that starts with a line terminator does not count.
        let index_var = |t: &String| t.strip_prefix("GIT_INDEX_FILE=").and_then(|v| v.chars().next()).is_some_and(|c| !crate::js_text::is_js_line_terminator(c));
        if tokens.first().map(String::as_str) == Some("export") && tokens.iter().any(index_var) {
            exported = true;
        }
        let Some(at) = tokens.iter().position(|t| t == "git" || re(&GIT_IN, r"^.*[(`]git$").is_match(t)) else { continue };
        let temp_index = exported || tokens[..at].iter().any(index_var);
        let mut at_dir = on_disk(&dir);
        let mut i = at + 1;
        while i < tokens.len() && tokens[i].starts_with('-') {
            if tokens[i] == "-C" && tokens.get(i + 1).is_some() {
                let to = expand_home(&tokens[i + 1]);
                // From a root it does not matter where the shell stands; the rest git resolves itself.
                at_dir = if is_absolute(&to) { on_disk(&to) } else { at_dir.map(|d| join(&d, &to)) };
                i += 2;
            } else if tokens[i] == "-c" {
                i += 2;
            } else {
                i += 1;
            }
        }
        let args: Vec<String> = tokens.get(i..).unwrap_or(&[]).to_vec();
        let moves = moves_head(&args);
        let rewrites = !moves && args.first().is_some_and(|a| ["read-tree", "update-index", "checkout-index", "rm", "stash", "clean", "reset"].contains(&a.as_str()));
        if !moves && !rewrites {
            continue;
        }
        let Some(at_dir) = at_dir else {
            return Some(format!("Refused: `git {}` would run in a folder that cannot be resolved from here, and a live checkout must not be touched by mistake. Name the folder from its drive (`C:/work/repo`).", args[0]));
        };
        let Some(top) = live_top(&at_dir, root) else { continue };
        if moves {
            return Some(MOVES_HEAD.to_string());
        }
        if rewrites_index_or_tree(&args, temp_index, &top, &at_dir) {
            return Some(format!(
                "Refused: `git {}` here would rewrite the index or the tree of a live checkout (the one the production server runs from). To read a file at a commit use `git show <sha>:<file>`; to inspect a merge use `git merge-tree --write-tree` and `git archive <tree> | tar -x -C <dir>`, which never touch the index; for a scratch index run `GIT_INDEX_FILE=$(mktemp) git read-tree ...`; or do the work in your own worktree. Plain `git reset` and `git reset -- <path>` stay allowed (they rebuild the index from HEAD).",
                args[0]
            ));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo(name: &str) -> String {
        let dir = std::env::temp_dir().join(format!("turn-host-live-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = std::fs::canonicalize(&dir).unwrap().to_string_lossy().into_owned();
        for args in [vec!["init", "-q"], vec!["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "i"]] {
            assert!(Command::new("git").arg("-C").arg(&path).args(args).status().unwrap().success());
        }
        path
    }

    #[test]
    fn only_the_server_checkout_is_guarded() {
        let live = repo("a");
        let other = repo("b");
        let cwd = Path::new(&live);
        assert_eq!(refusal("git checkout -b x", cwd, &live).as_deref(), Some(MOVES_HEAD));
        assert!(refusal("git read-tree --empty", cwd, &live).unwrap().starts_with("Refused: `git read-tree`"));
        assert!(refusal("GIT_INDEX_FILE=/tmp/i git read-tree x", cwd, &live).is_none());
        assert!(refusal("git status; git reset -- a; git checkout -- f", cwd, &live).is_none());
        assert!(refusal(&format!("cd {other} && git checkout -b x"), cwd, &live).is_none());
        assert!(refusal("git checkout -b x", Path::new(&other), &live).is_none());
        assert!(refusal("cat <<EOF\ngit checkout -b x\nEOF", cwd, &live).is_none());
        for d in [live, other] {
            std::fs::remove_dir_all(d).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_checkout_is_guarded_through_a_link() {
        let live = repo("linked-live");
        let link = format!("{live}-link");
        let _ = std::fs::remove_file(&link);
        std::os::unix::fs::symlink(&live, &link).unwrap();
        for (cwd, root) in [(&link, &link), (&live, &link), (&link, &live)] {
            assert_eq!(refusal("git checkout -b x", Path::new(cwd), root).as_deref(), Some(MOVES_HEAD), "{cwd} {root}");
        }
        for prefix in [format!("{link}/out/"), format!("{live}/out/")] {
            let command = format!("git checkout-index -a --prefix={prefix}");
            assert!(refusal(&command, Path::new(&link), &link).is_some(), "{command}");
        }
        assert!(refusal("git checkout-index -a --prefix=/elsewhere/", Path::new(&link), &link).is_none());
        std::fs::remove_file(link).unwrap();
        std::fs::remove_dir_all(live).unwrap();
    }

    /// Git Bash spells the drive and the temp folder its own way: judged as
    /// written, git found no such folder and the branch moved.
    #[cfg(windows)]
    #[test]
    fn the_checkout_is_guarded_however_git_bash_spells_it() {
        let live = repo("gb-live");
        let other = repo("gb-other");
        let (from, name) = (Path::new(&other), Path::new(&live).file_name().unwrap().to_string_lossy().into_owned());
        let bash = crate::js_path::to_git_bash(&live);
        let other_bash = crate::js_path::to_git_bash(&other);
        for folder in [bash.clone(), bash.replacen("/c/", "/C/", 1), format!("/tmp/{name}"), format!("{other_bash}/../{name}"), format!("../{name}")] {
            assert_eq!(refusal(&format!("cd {folder} && git checkout -b x"), from, &live).as_deref(), Some(MOVES_HEAD), "cd {folder}");
            assert_eq!(refusal(&format!("git -C {folder} switch -c x"), from, &live).as_deref(), Some(MOVES_HEAD), "-C {folder}");
        }
        assert!(refusal(&format!("git checkout-index -a --prefix={bash}/"), Path::new(&live), &live).is_some());
        // Another repository stays free, and what only the shell can place is refused.
        assert!(refusal(&format!("cd {other_bash} && git checkout -b x"), Path::new(&live), &live).is_none());
        assert!(refusal("cd /usr/src && git checkout -b x", from, &live).unwrap().contains("cannot be resolved"));
        assert!(refusal("cd /usr/src && git status", from, &live).is_none());
        for d in [live, other] {
            std::fs::remove_dir_all(d).unwrap();
        }
    }
}
