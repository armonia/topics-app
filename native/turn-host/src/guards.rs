//! What the native runtime refuses to run in `bash` before anything starts,
//! in the order `decide` (`permissions.ts`) applies it: the kill guard
//! (`kill-guard.ts`), the folder guard (`folder_guard.rs`) and the live checkout
//! guard (`live_checkout.rs`) at every level but `ask`, then, outside `yolo`, the named destructive commands and
//! the rm guard (`rm_guard.rs`).
//!
//! Messages are byte for byte the server's: the model reads them.

use crate::js_text::js_len;
use regex::Regex;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// Stack of the thread the gate runs on. The parser and the walk recurse once
/// per nesting level, up to `MAX_OPEN` levels: 32 MiB held them in a debug
/// build, and only the pages touched are ever committed.
pub const GATE_STACK: usize = 256 << 20;

const KILLERS: &[&str] = &["pkill", "pgrep", "killall"];
const WRAPPERS: &[&str] = &["sudo", "doas", "env", "xargs", "timeout", "nice", "nohup", "command", "exec", "time", "setsid"];

fn arg_opts(name: &str) -> &'static str {
    match name {
        "pkill" => "FGPUcgtu",
        "pgrep" => "FGPUcdgtu",
        _ => "cjtu",
    }
}

fn tokenize(segment: &str) -> Vec<String> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| crate::js_text::regex(r#""((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)"#));
    re.captures_iter(segment)
        .map(|c| c.get(1).or(c.get(2)).or(c.get(3)).map(|m| m.as_str().to_string()).unwrap_or_default())
        .collect()
}

fn base_name(w: &str) -> &str {
    w.rsplit('/').next().unwrap_or(w)
}

fn check_segment(segment: &str) -> Option<String> {
    static ASSIGN: OnceLock<Regex> = OnceLock::new();
    let assign = ASSIGN.get_or_init(|| crate::js_text::regex(r"^\w+="));
    let words = tokenize(segment);
    let mut i = 0;
    while i < words.len()
        && (assign.is_match(&words[i])
            || WRAPPERS.contains(&base_name(&words[i]))
            || (i > 0 && words[i].starts_with('-') && WRAPPERS.contains(&words[i - 1].as_str())))
    {
        i += 1;
    }
    let name = base_name(words.get(i)?);
    if !KILLERS.contains(&name) {
        return None;
    }
    let with_arg = arg_opts(name);
    let mut pattern_seen = false;
    let mut j = i + 1;
    while j < words.len() {
        let w = &words[j];
        if w == "--" {
            pattern_seen = true;
        } else if w.starts_with('-') && js_len(w) > 1 {
            if pattern_seen {
                return Some(format!("{name}: option {w} after the pattern"));
            }
            // A letter that takes an argument consumes the rest of the cluster, or the next word when it ends it.
            // The server compares a code point index with a UTF-16 length: an astral letter shifts them apart.
            let letters = &w[1..];
            if let Some(k) = letters.chars().position(|c| with_arg.contains(c)) {
                if k + 1 == js_len(letters) {
                    j += 1;
                }
            }
        } else {
            pattern_seen = true;
        }
        j += 1;
    }
    None
}

/// `killGuardReason`: `pkill`, `pgrep` and `killall` with options after the pattern.
pub fn kill_guard_reason(command: &str) -> Option<String> {
    let flat = command.replace("$(", ";").replace('`', ";").replace(')', ";");
    for seg in flat.split(|c| matches!(c, ';' | '&' | '|' | '\n')) {
        if let Some(hit) = check_segment(seg) {
            return Some(format!(
                "Comando bloccato ({hit}): su macOS pkill, pgrep e killall non riordinano le opzioni, quindi tutto ciò che segue il primo pattern diventa un pattern e il filtro sparisce, uccidendo processi altrui. Scrivi prima tutte le opzioni, poi il pattern: pkill -f -P 1 ... non \"pkill pattern -P 1\"."
            ));
        }
    }
    None
}

fn destructive() -> &'static [(Regex, &'static str)] {
    static D: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    D.get_or_init(|| {
        [
            (r"\bgit\s+reset\s+--hard\b", "git reset --hard"),
            (r"\bgit\s+clean\s+-[a-zA-Z]*f", "git clean -f"),
            (r"\bgit\s+push\b[^;&|\n]*(--force\b|-f\b)", "git push forzato"),
            (r"\bgit\s+branch\s+-D\b", "cancellazione forzata di un ramo"),
            (r"\b(mkfs|dd)\s", "scrittura diretta su disco"),
            (r"\bchmod\s+-R\s+777\b", "chmod -R 777"),
            (r"\bgit\s+rm\b[^;&|\n]*\s(-[a-zA-Z]*f[a-zA-Z]*|--force)\b", "git rm forzato"),
            (r">\s*/dev/(sd|disk)", "scrittura su un device"),
        ]
        .into_iter()
        .map(|(re, what)| (crate::js_text::regex(re), what))
        .collect()
    })
}

/// What THIS turn may remove beyond the generic temp folders, and the server's facts the gate reads (`TurnScope`).
pub struct Scope<'a> {
    /// The `bash` call's own cwd; none leaves a relative target unresolved, so it is refused.
    pub cwd: Option<&'a Path>,
    /// Absolute paths this turn created itself: cleaning its own work is allowed.
    pub created: &'a HashSet<PathBuf>,
    /// `/tmp/topics-turn-<id>`, one per turn.
    pub temp_dir: &'a Path,
    /// The checkout the production server runs from (`PRODUCTION_CHECKOUT_ROOT`).
    pub production_root: Option<&'a str>,
    /// Folder every Topics worktree lives in.
    pub worktree_root: Option<&'a str>,
    /// The `agentDeletableFolders` setting.
    pub deletable: &'a [String],
    /// One push with a lease to the agent's own branch, judged by a reviewer after this gate
    /// (`leasedPushIsReviewed`). The turn host has nobody behind it and leaves it false.
    pub leased_push_is_reviewed: bool,
}

/// The server's half of the scope, read once from the turn spec (`guards`).
#[derive(Default, Clone)]
pub struct ServerScope {
    pub production_root: Option<String>,
    pub worktree_root: Option<String>,
    pub deletable: Vec<String>,
    pub temp_dir: PathBuf,
    /// The server's `native-write-roots.json`, read again at every write.
    pub write_roots_file: Option<String>,
}

impl ServerScope {
    pub fn from_spec(spec: &serde_json::Value) -> Self {
        let g = &spec["guards"];
        let text = |k: &str| g[k].as_str().filter(|s| !s.is_empty()).map(str::to_string);
        let deletable = g["deletableFolders"].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default();
        Self { production_root: text("productionRoot"), worktree_root: text("worktreeRoot"), deletable, temp_dir: turn_temp_dir(), write_roots_file: text("writeRootsFile") }
    }

    /// The verdict on a `bash` call, off the reactor: the gate may ask git about the checkout and follows symlinks on disk.
    pub fn bash(&self, input: &serde_json::Value, autonomy: &str, cwd: PathBuf, created: &HashSet<PathBuf>) -> tokio::task::JoinHandle<Option<String>> {
        let (command, level, owned, server) = (input["command"].as_str().unwrap_or("").to_string(), autonomy.to_string(), created.clone(), self.clone());
        tokio::task::spawn_blocking(move || {
            // The parser recurses once per nesting level: a blocking thread's 2 MiB is not enough for 256 of them.
            let gate = std::thread::Builder::new().stack_size(GATE_STACK).spawn(move || bash_refusal(&command, &level, &server.scope(&cwd, &owned)));
            match gate.map(|g| g.join()) {
                Ok(Ok(verdict)) => verdict,
                _ => Some(format!("Comando bloccato ({}): {AUTONOMY_REFUSAL}", crate::rm_guard::REASON_UNPARSED)),
            }
        })
    }

    /// The verdict on `write_file` and `edit_file`: neither writes in the production checkout.
    pub fn file_write(&self, input: &serde_json::Value, workspace: &Path) -> Option<String> {
        let root = self.production_root.as_deref()?;
        crate::live_checkout::file_write(input["path"].as_str(), &workspace.to_string_lossy(), root)
    }

    pub fn scope<'a>(&'a self, cwd: &'a Path, created: &'a HashSet<PathBuf>) -> Scope<'a> {
        Scope { cwd: Some(cwd), created, temp_dir: &self.temp_dir, production_root: self.production_root.as_deref(), worktree_root: self.worktree_root.as_deref(), deletable: &self.deletable, leased_push_is_reviewed: false }
    }
}

/// `turnTempDir`: `<os tmp>/topics-turn-<id>`, an id of its own per turn.
fn turn_temp_dir() -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    let id = format!("{:x}-{:x}-{:x}", nanos, std::process::id(), N.fetch_add(1, Ordering::Relaxed));
    let tmp = std::env::var("TMPDIR").ok().filter(|t| !t.is_empty()).unwrap_or_else(|| "/tmp".into());
    PathBuf::from(crate::js_path::resolve("/", &format!("{}/topics-turn-{id}", tmp.trim_end_matches('/'))))
}

const AUTONOMY_REFUSAL: &str = "è un'operazione che non si annulla, e questa conversazione non è in modalità «yolo». Se serve davvero, chiedilo all'utente.";

/// `decide` for a `bash` call past the `ask` gate: the message the model reads, or none.
pub fn bash_refusal(command: &str, autonomy: &str, scope: &Scope) -> Option<String> {
    if cfg!(windows) {
        let plain = crate::windows_shells::plain_names(command);
        if plain != command {
            if let Some(r) = bash_refusal(&plain, autonomy, scope) {
                return Some(r);
            }
        }
    }
    // Not an autonomy matter: a mistyped option order kills processes that are not ours, at every level.
    if let Some(r) = kill_guard_reason(command) {
        return Some(r);
    }
    let home = crate::platform::home_var().map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"));
    let cwd = scope.cwd.unwrap_or(&home);
    if let Some(r) = crate::folder_guard::reason(command, cwd) {
        return Some(r.to_string());
    }
    if let Some(root) = scope.production_root {
        if let Some(r) = crate::live_checkout::refusal(command, cwd, root) {
            return Some(format!("{r} ({root} is the checkout the Topics server runs from.)"));
        }
    }
    if cfg!(windows) {
        if let Some(r) = crate::windows_shells::beyond_repair(command) {
            return Some(r.to_string());
        }
    }
    if autonomy == "yolo" {
        return None;
    }
    // What the guards below cannot read, where nobody is asked.
    if cfg!(windows) && crate::windows_shells::starts_one(command) {
        return Some(crate::windows_shells::REFUSAL.to_string());
    }
    // The named operation first: a forced `git rm` says so rather than the rm guard's generic reason.
    if let Some((_, what)) = destructive().iter().find(|(re, _)| re.is_match(command)) {
        return Some(format!("Comando bloccato ({what}): {AUTONOMY_REFUSAL}"));
    }
    let what = crate::rm_guard::rm_guard_refusal(command, Some(scope))?;
    if what.starts_with("git ") {
        return Some(format!("Comando bloccato ({what}): {AUTONOMY_REFUSAL}"));
    }
    Some(format!("Comando bloccato ({what}): {AUTONOMY_REFUSAL} rm su /tmp e sulle cartelle temporanee, con un percorso scritto per intero, è invece permesso."))
}

/// `watchTurnCreations`, first half, BEFORE the tool runs: the paths the call
/// sets out to create that are not there yet. Overwriting a file or `mkdir -p`
/// on a folder creates nothing.
pub fn absent_creations(tool: &str, input: &serde_json::Value, workspace: &Path, bash_cwd: &Path) -> Vec<PathBuf> {
    let named = match tool {
        "write_file" | "edit_file" => input["path"].as_str().filter(|p| !p.is_empty()).map(|p| PathBuf::from(crate::js_path::resolve(&workspace.to_string_lossy(), p))).into_iter().collect(),
        "bash" => {
            let (command, cwd) = (input["command"].as_str().unwrap_or("").to_string(), bash_cwd.to_string_lossy().into_owned());
            // The parser recurses once per nesting level, as in the gate.
            let walk = std::thread::Builder::new().stack_size(GATE_STACK).spawn(move || paths_created_by(&command, &cwd));
            walk.ok().and_then(|w| w.join().ok()).unwrap_or_default()
        }
        _ => Vec::new(),
    };
    named.into_iter().filter(|p| crate::moved_paths::missing(p)).collect()
}

/// Second half, after a SUCCESSFUL call: the turn owns what is there now.
pub fn record_created(created: &mut HashSet<PathBuf>, absent: Vec<PathBuf>) {
    created.extend(absent.into_iter().filter(|p| !crate::moved_paths::missing(p)));
}

/// `pathsCreatedBy`: the paths a `bash` call sets out to create (`mkdir`, `git worktree add`), absolute.
pub fn paths_created_by(command: &str, cwd: &str) -> Vec<PathBuf> {
    crate::rm_guard::created_by_command(command, cwd).into_iter().map(PathBuf::from).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn refuse(cmd: &str) -> Option<String> {
        let created = HashSet::new();
        let server = ServerScope { temp_dir: PathBuf::from("/tmp/topics-turn-test"), ..Default::default() };
        bash_refusal(cmd, "auto-apply", &server.scope(Path::new("/work/p"), &created))
    }

    /// @covers CHAT-NTOOL-08
    #[test]
    fn pkill_with_an_option_after_the_pattern_is_refused() {
        assert!(kill_guard_reason("pkill -f foo -P 1").unwrap().contains("option -P after the pattern"));
        assert!(kill_guard_reason("pkill -f -P 1 foo").is_none());
        assert!(kill_guard_reason("ls").is_none());
    }

    #[test]
    fn rm_outside_temp_is_refused_and_inside_it_is_not() {
        assert!(refuse("rm -rf /home/x/project").unwrap().contains("Comando bloccato (rm ricorsivo o forzato)"));
        // On Windows `/tmp` is Git Bash's name for the user's temp folder.
        assert!(refuse("rm -rf /tmp/topics-contract-not-there").is_none());
        assert!(refuse("rm -rf /tmp/../etc").is_some());
        assert!(refuse("rm -rf /").unwrap().contains("rm sulla radice o sulla home"));
        assert!(refuse("echo rm -rf").is_none());
        assert!(refuse("rm file.txt").is_none());
        assert!(refuse("cd /opt && rm -rf x").is_some());
        assert!(refuse("cd /tmp && rm -rf x").is_none());
        assert!(refuse("sudo rm -rf /opt/x").is_some());
        assert!(refuse("bash -c 'rm -rf /opt/x'").is_some());
        assert!(refuse("echo 'unterminated").unwrap().contains("comando che non si riesce ad analizzare"));
    }

    #[test]
    fn a_path_the_turn_wrote_may_be_removed() {
        let mut created = HashSet::new();
        created.insert(PathBuf::from("/work/p/out"));
        let server = ServerScope::default();
        let scope = server.scope(Path::new("/work/p"), &created);
        assert!(bash_refusal("rm -rf out", "auto-apply", &scope).is_none());
        assert!(bash_refusal("rm -rf other", "auto-apply", &scope).is_some());
    }

    #[test]
    fn destructive_git_is_refused_except_in_yolo() {
        let created = HashSet::new();
        let server = ServerScope::default();
        let scope = server.scope(Path::new("/w"), &created);
        assert!(bash_refusal("git reset --hard HEAD~1", "auto-apply", &scope).unwrap().contains("git reset --hard"));
        assert!(bash_refusal("git reset --hard", "yolo", &scope).is_none());
        assert!(bash_refusal("rm -rf /", "yolo", &scope).is_none());
    }

    /// The server's permission reviewer may judge a leased push to the agent's own branch
    /// (`server/lib/leased-push.ts`). Nobody judges it here, so it stays refused.
    #[test]
    fn a_push_with_a_lease_is_refused_here_too() {
        for option in ["--force", "--force-with-lease", "--force --force-with-lease", "-f"] {
            assert!(refuse(&format!("git push {option} origin HEAD")).unwrap().contains("git push forzato"), "{option}");
        }
        assert!(refuse("git push origin HEAD").is_none());
        for args in ["push origin +HEAD:main", "push origin :old", "push --mirror", "push --delete origin old", "-C /x push -f", "push \\\n --force"] {
            for line in [format!("git {args}"), format!("sudo git {args}"), format!("sh -c 'git {args}'"), format!("echo $(git {args})")] {
                assert!(refuse(&line).unwrap().contains("Comando bloccato (git push"), "{line}");
            }
        }
        for args in ["push -u origin HEAD", "push --follow-tags", "push -n origin a:b", "-C /x push origin x", "log --format=:x"] {
            assert!(refuse(&format!("git {args}")).is_none(), "{args}");
        }
    }

    #[test]
    fn mkdir_and_worktree_add_are_owned() {
        assert_eq!(paths_created_by("mkdir -p a b && git worktree add ../wt -b x", "/w/p"), vec![PathBuf::from("/w/p/a"), PathBuf::from("/w/p/b"), PathBuf::from("/w/wt")]);
    }

    /// @covers PERMPOL-12
    /// Nobody is asked in a native turn: on Windows what hands its work to another shell does not start.
    #[test]
    fn another_shell_of_windows_starts_only_in_yolo() {
        let created = HashSet::new();
        let server = ServerScope::default();
        let scope = server.scope(Path::new("/w"), &created);
        for line in [r#"cmd //c "rd /s /q C:\Users""#, "CMD.exe //c dir", "powershell -c Get-Date", "pwsh -c Get-Date", "wsl ls", "env cmd //c dir", "echo dir | cmd", "$COMSPEC //c dir", "sh -c 'cmd //c dir'"] {
            let said = bash_refusal(line, "auto-apply", &scope);
            assert_eq!(said.as_deref() == Some(crate::windows_shells::REFUSAL), cfg!(windows), "{line}: {said:?}");
            assert_eq!(bash_refusal(line, "yolo", &scope), None, "yolo: {line}");
        }
        for line in ["RM -rf /c/Users", "echo /c/Users | xargs rm.exe -rf", "GIT.exe reset --hard", "format.com D: //q", "diskpart //s x.txt"] {
            assert_eq!(bash_refusal(line, "auto-apply", &scope).is_some(), cfg!(windows), "{line}");
            assert_eq!(bash_refusal(line, "yolo", &scope), None, "yolo: {line}");
        }
        // Five the second reader got through, and five of every day it found stopped.
        for line in [r#"R"M" -rf /c/Users"#, "\"format.com\" D: //q", "start 'rd /s /q C:/Users'", "EDITOR='cmd //c dir' git commit", "git fetch --upload-pack='cmd //c dir' o"] {
            assert_eq!(bash_refusal(line, "auto-apply", &scope).is_some(), cfg!(windows), "{line}");
        }
        for line in ["ruff format C:/work/a.py", "cargo test cmd", "go build ./cmd", "git commit -m 'docs: diskpart is refused'", "node -e \"const cmd = 'x'; console.log(cmd)\""] {
            assert_eq!(bash_refusal(line, "auto-apply", &scope), None, "{line}");
        }
        // PowerShell on a Mac or on Linux is a program like any other, as before.
        assert_eq!(bash_refusal("pwsh -c Get-Date", "auto-apply", &scope).is_none(), cfg!(not(windows)));
        for line in ["vssadmin delete shadows /all", "wsl --unregister Ubuntu"] {
            assert_eq!(bash_refusal(line, "yolo", &scope).is_some(), cfg!(windows), "{line}");
        }
    }

    /// On the disk, and outside every temp folder: what a turn made is its own, and nothing else is.
    #[test]
    fn a_folder_the_turn_made_can_be_removed() {
        let ws = std::env::current_dir().unwrap().join(format!("guards-made-{}", std::process::id()));
        std::fs::create_dir_all(ws.join("kept")).unwrap();
        let server = ServerScope::default();
        let mut created = HashSet::new();
        let input = serde_json::json!({ "command": "mkdir -p made/inner" });
        let absent = absent_creations("bash", &input, &ws, &ws);
        std::fs::create_dir_all(ws.join("made").join("inner")).unwrap();
        record_created(&mut created, absent);
        let native = format!("rm -rf '{}'", ws.join("made").join("inner").to_string_lossy());
        let may = |line: &str| bash_refusal(line, "auto-apply", &server.scope(&ws, &created)).is_none();
        let (inner, full, other) = (may("rm -rf made/inner"), may(&native), may("rm -rf kept"));
        std::fs::remove_dir_all(&ws).unwrap();
        assert!(inner, "its own folder, named from where it is");
        assert!(full, "its own folder, by its whole path: {native}");
        // A checkout that is itself in a temp folder may lose anything.
        assert!(!other || crate::rm_targets::temp_root(&ws.to_string_lossy()), "a folder that was there before");
    }

    #[cfg(windows)]
    #[test]
    fn the_temp_folder_is_the_same_under_both_its_names() {
        let ws = std::env::temp_dir().parent().unwrap().join("turn-host-ws-not-there");
        let created = HashSet::new();
        let server = ServerScope::from_spec(&serde_json::json!({}));
        let scope = server.scope(&ws, &created);
        let may = |target: &str| bash_refusal(&format!("rm -rf {target}"), "auto-apply", &scope).is_none();
        // By its real name: the variable can hold the short one (`RUNNER~1`), and a `~` in a word is refused.
        let temp = crate::js_path::to_git_bash(&crate::js_path::realpath(&std::env::temp_dir().to_string_lossy()).unwrap());
        assert!(may("/tmp/topics-contract-not-there"));
        assert!(may(&format!("{}/topics-contract-not-there", temp.trim_end_matches('/'))));
        for target in ["/tmp", "/tmp/", temp.as_str(), "/c", "/c/Users", "/tmp/../c/Users", "/usr/bin"] {
            assert!(!may(target), "{target}");
        }
    }
}
