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

/// A disk written from its start is the root erased by another name.
pub fn writes_a_disk(command: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| crate::js_text::regex(r"/dev/r?(disk|sd|hd|vd|nvme|mmcblk)")).is_match(command)
}

/// The command is read as if a person had approved it (AGENT-PERMIT-01): only to
/// know whether their yes may lift the refusal, never to run it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Approved {
    #[default]
    No,
    /// They saw the command and no folder: a relative path has nowhere to start from.
    Command,
    /// They saw the folder too.
    CommandAndFolder,
    /// The part of it `ssh` runs on another machine, whose folders nobody here can look at.
    Remote,
}

/// What a person's one-time permission can do for a refused command.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lift {
    /// Another rule refused it: autonomy has no say.
    OtherRule,
    /// It cannot be undone, and no click changes that: the root, the home, what nobody can read whole.
    Never,
    /// That it cannot be undone is the only reason.
    ByPerson,
}

impl Lift {
    /// What the refusal adds, so that a yes is asked for where it counts.
    pub fn hint(self) -> &'static str {
        match self {
            Lift::OtherRule => "",
            Lift::Never => " Così com'è non lo sblocca nemmeno un sì: ogni percorso va scritto per intero (per git: git -C /percorso), senza variabili, collegamenti o cd, e ogni operazione va chiesta come comando a sé (un ssh da solo, col comando remoto sulla riga).",
            Lift::ByPerson => " Per averlo, fai la domanda con ask_user_question e scrivi questo comando, identico, in approve_command dell'opzione che lo approva (se passi un cwd, lo stesso in approve_command_cwd): dopo il clic passa una volta sola, entro un'ora. Per un ssh aggiungi -o ControlPath=none se la sua configurazione riusa le connessioni.",
        }
    }
}

/// Nothing in it takes a value the person who reads it cannot see, and nothing
/// changes folder on the way: each path says whole where it is.
pub fn reads_whole(command: &str) -> bool {
    static MOVES: OnceLock<Regex> = OnceLock::new();
    !command.contains(['$', '`']) && !MOVES.get_or_init(|| crate::js_text::regex(r"\b(cd|chdir|pushd|popd)\b")).is_match(command)
}

/// A yes forgives a destructive operation by its name; one of git only when the
/// person read the folder too. `git -C /path` is read by its words instead.
pub fn forgives(approved: Approved, pattern: &Regex) -> bool {
    match approved {
        Approved::No => false,
        Approved::CommandAndFolder => true,
        Approved::Command | Approved::Remote => !pattern.as_str().contains("git"),
    }
}

/// Judged on the WHOLE command: the first reason found says nothing of the ones after it.
pub fn lift(command: &str, autonomy: &str, scope: &Scope, folder_said: bool) -> Lift {
    if autonomy != "auto-apply" || bash_refusal(command, "yolo", scope).is_some() {
        return Lift::OtherRule;
    }
    let approved = if folder_said { Approved::CommandAndFolder } else { Approved::Command };
    if folder_said && !scope.cwd.is_some_and(|cwd| crate::rm_targets::folder_is_where_written(&cwd.to_string_lossy())) {
        return Lift::Never;
    }
    match bash_refusal(command, autonomy, &Scope { approved, ..*scope }) {
        None if reads_whole(command) => Lift::ByPerson,
        _ => Lift::Never,
    }
}

/// Why a `bash` call does not run, and whether a person can change that.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    pub said: String,
    pub lift: Lift,
}

/// What THIS turn may remove beyond the generic temp folders, and the server's facts the gate reads (`TurnScope`).
#[derive(Clone, Copy)]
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
    pub approved: Approved,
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
    pub fn bash(&self, input: &serde_json::Value, autonomy: &str, cwd: PathBuf, created: &HashSet<PathBuf>) -> tokio::task::JoinHandle<Option<Refusal>> {
        let folder_said = input["cwd"].as_str().is_some_and(|c| !c.is_empty());
        let (command, level, owned, server) = (input["command"].as_str().unwrap_or("").to_string(), autonomy.to_string(), created.clone(), self.clone());
        tokio::task::spawn_blocking(move || {
            // The parser recurses once per nesting level: a blocking thread's 2 MiB is not enough for 256 of them.
            let gate = std::thread::Builder::new().stack_size(GATE_STACK).spawn(move || {
                let scope = server.scope(&cwd, &owned);
                bash_refusal(&command, &level, &scope).map(|said| Refusal { said, lift: lift(&command, &level, &scope, folder_said) })
            });
            match gate.map(|g| g.join()) {
                Ok(Ok(verdict)) => verdict,
                _ => Some(Refusal { said: format!("Comando bloccato ({}): {AUTONOMY_REFUSAL}", crate::rm_guard::REASON_UNPARSED), lift: Lift::Never }),
            }
        })
    }

    /// The verdict on `write_file` and `edit_file`: neither writes in the production checkout.
    pub fn file_write(&self, input: &serde_json::Value, workspace: &Path) -> Option<String> {
        let root = self.production_root.as_deref()?;
        crate::live_checkout::file_write(input["path"].as_str(), &workspace.to_string_lossy(), root)
    }

    pub fn scope<'a>(&'a self, cwd: &'a Path, created: &'a HashSet<PathBuf>) -> Scope<'a> {
        Scope { cwd: Some(cwd), created, temp_dir: &self.temp_dir, production_root: self.production_root.as_deref(), worktree_root: self.worktree_root.as_deref(), deletable: &self.deletable, leased_push_is_reviewed: false, approved: Approved::No }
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
    let on_disk = writes_a_disk(command);
    if let Some((_, what)) = destructive().iter().find(|(re, _)| (on_disk || !forgives(scope.approved, re)) && re.is_match(command)) {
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

    fn lifts(cmd: &str, folder_said: bool) -> Lift {
        let created = HashSet::new();
        // With a checkout to guard, a git command in a folder that is not there is refused at every level.
        let production_root = cmd.to_lowercase().contains("/prod").then(|| "/prod/topics".to_string());
        let server = ServerScope { temp_dir: PathBuf::from("/tmp/topics-turn-test"), production_root, ..Default::default() };
        let scope = server.scope(Path::new("/work/p"), &created);
        assert!(bash_refusal(cmd, "auto-apply", &scope).is_some(), "not refused to begin with: {cmd}");
        lift(cmd, "auto-apply", &scope, folder_said)
    }

    /// @covers AGENT-PERMIT-01
    #[cfg(unix)]
    #[test]
    fn a_yes_lifts_the_one_thing_it_was_asked_for() {
        for cmd in [
            "rm -rf /opt/data/old",
            "rm -rf '/opt/my data/old' /opt/b",
            "find /opt/shots /opt/clips -name '*.png' -delete",
            "git -C /opt/work reset --hard HEAD~1",
            "git -C /opt/work push --force origin main",
            "git -C /opt/work push origin :old",
            "git -C /opt -C work clean -fdx",
            "git -C /opt/work checkout -- .",
            "git -C /opt/work stash drop",
        ] {
            assert_eq!(lifts(cmd, false), Lift::ByPerson, "{cmd}");
        }
        // Which folder git works in has to be on the panel: on the line, or declared.
        for cmd in ["git reset --hard HEAD~1", "git push --force origin main", "git push origin :old", "git clean -fdx", "git checkout -- .", "git branch -D old", "sudo git push origin :old", "git -c a=b reset --hard"] {
            assert_eq!(lifts(cmd, false), Lift::Never, "{cmd}");
            assert_eq!(lifts(cmd, true), Lift::ByPerson, "{cmd}");
        }
        for cmd in [
            "git -C work push --force", "git -C /opt/../etc/x reset --hard", "rm -rf /opt/x/y; git status", "git -C /opt/work reset --hard; git reset --hard", "git -C /opt/work push -f; git push -f",
            "cd /opt/work && git reset --hard", "cd /opt/work; rm -rf old", "eval 'cd /opt/work'; rm -rf /opt/work/old", "find /opt/work -exec git push origin :old ';'",
        ] {
            assert_eq!(lifts(cmd, false), Lift::Never, "{cmd}");
        }
        assert_eq!(lifts("cd /opt/work; rm -rf old", true), Lift::Never);
        // Where it lands has to be on the panel too.
        assert_eq!(lifts("rm -rf old", false), Lift::Never);
        assert_eq!(lifts("rm -rf old", true), Lift::ByPerson);
    }

    /// The rest of the command is judged too, in whatever order it is written.
    ///
    /// @covers AGENT-PERMIT-01
    #[cfg(unix)]
    #[test]
    fn no_yes_reaches_the_root_the_home_or_what_nobody_can_read() {
        let home = crate::rm_guard::home();
        let above = crate::js_path::dirname(&home);
        let beyond = [
            "rm -rf /".to_string(),
            "rm -rf /*".into(),
            "rm -rf ~".into(),
            "rm -rf ~/*".into(),
            format!("rm -rf {home}"),
            format!("rm -rf {home}/"),
            format!("rm -rf {home}/*"),
            format!("rm -rf {home}/D*"),
            format!("rm -rf {}", home.to_uppercase()),
            format!("rm -rf {above}"),
            format!("find {home} -delete"),
            format!("find {above} -name x -delete"),
            "find / -name core -delete".into(),
            "rm -rf /prod/topics".into(),
            "rm -rf /prod".into(),
            "rm -rf /prod/topics/data".into(),
            "rm -rf $DIR".into(),
            "rm -rf /opt/$NAME".into(),
            "rm -rf /opt/../etc".into(),
            "rm -rf `cat list`".into(),
            "cat list | xargs rm -rf".into(),
            "$CMD -rf /opt/x".into(),
            "find -L /opt/x -delete".into(),
            "echo 'unterminated".into(),
            "dd if=/dev/zero of=/dev/disk0".into(),
            "echo x > /dev/disk0".into(),
        ];
        for cmd in &beyond {
            assert_eq!(lifts(cmd, true), Lift::Never, "{cmd}");
            for first in ["git reset --hard", "git push --force origin x", "rm -rf /opt/data/old", "find /opt/old -delete"] {
                for both in [format!("{first}; {cmd}"), format!("{first} && {cmd}"), format!("{cmd}\n{first}"), format!("{first}; sh -c \"{cmd}\"")] {
                    assert_ne!(lifts(&both, true), Lift::ByPerson, "{both}");
                }
            }
        }
        // A link of the command's own leads there as well.
        assert_eq!(lifts(&format!("ln -s {home} /tmp/otp-link && rm -rf /tmp/otp-link/"), true), Lift::Never);
    }

    /// A link on the way takes the command somewhere the person did not read, also
    /// when it was made after the click.
    ///
    /// @covers AGENT-PERMIT-01
    #[cfg(unix)]
    #[test]
    fn a_yes_holds_only_while_every_folder_is_where_it_is_written() {
        use std::os::unix::fs::symlink;
        // Not a temp folder of the turn's own, which needs no yes.
        let base = PathBuf::from(format!("/var/tmp/otp-links-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("real/inside")).unwrap();
        std::fs::create_dir_all(base.join("other/inside")).unwrap();
        symlink(base.join("other"), base.join("link")).unwrap();
        let at = base.to_string_lossy().into_owned();
        let on = |folder: &str| {
            let folder = format!("{at}/{folder}");
            [format!("rm -rf {folder}/inside"), format!("rm -rf {folder}/"), format!("rm -rf {folder}/*"), format!("find {folder}/inside -delete"), format!("git -C {folder} reset --hard")]
        };
        for cmd in on("real") {
            assert_eq!(lifts(&cmd, false), Lift::ByPerson, "{cmd}");
        }
        for cmd in on("link").into_iter().chain(on("link/inside/..")) {
            assert_eq!(lifts(&cmd, false), Lift::Never, "{cmd}");
        }
        // The link itself is what this one removes.
        assert_eq!(lifts(&format!("rm -rf {at}/link"), false), Lift::ByPerson);

        // After the click the folder becomes a link.
        std::fs::rename(base.join("real"), base.join("moved")).unwrap();
        symlink(base.join("other"), base.join("real")).unwrap();
        for cmd in on("real") {
            assert_eq!(lifts(&cmd, false), Lift::Never, "{cmd}");
        }
        let created = HashSet::new();
        let server = ServerScope::default();
        for (folder, lift_there) in [("other", Lift::ByPerson), ("real", Lift::Never)] {
            let cwd = base.join(folder);
            for cmd in ["git reset --hard", "rm -rf inside"] {
                assert_eq!(lift(cmd, "auto-apply", &server.scope(&cwd, &created), true), lift_there, "{cmd} in {folder}");
            }
        }
        std::fs::remove_dir_all(&base).unwrap();
    }

    /// @covers AGENT-PERMIT-01
    #[cfg(unix)]
    #[test]
    fn a_yes_reaches_whole_paths_on_another_machine_and_nothing_near_its_root() {
        for cmd in [
            "ssh host 'rm -r /srv/a/one /srv/a/two /srv/a/three /srv/a/four'",
            "ssh host rm -r /srv/a/one /srv/a/two /srv/a/three /srv/a/four",
            "ssh -p 22 -o BatchMode=yes -i /keys/id root@10.0.0.1 'rm -rf -- /srv/a/one'",
            "ssh -o ControlPath=none host 'rm -rf /srv/a/one'",
            "ssh host 'git -C /srv/a/one reset --hard'",
            "ssh host 'find /srv/a -name old -delete'",
            "ssh host 'rm -rf /srv/a/*'",
            "ssh host 'rm -rf \"/srv/a/with space\" && ls /srv/a'",
            "ssh host 'rm -rf /home/user/old /tmp/x'",
        ] {
            assert_eq!(lifts(cmd, false), Lift::ByPerson, "{cmd}");
        }
        let never = |there: &str| {
            for cmd in [format!("ssh host '{there}'"), format!("ssh host 'rm -rf /srv/a/one; {there}'"), format!("ssh host '{there}; rm -rf /srv/a/one'"), format!("rm -rf /opt/x/y; ssh host '{there}; rm -rf /srv/a/one'")] {
                assert_eq!(lifts(&cmd, true), Lift::Never, "{cmd}");
            }
        };
        for path in [
            "/", "/*", "/root", "/root/", "/srv", "/srv/*", "/etc", "/home", "/home/*", "/home/user", "/home/user/", "/home/user/*", "/HOME/user", "/Users/someone", "/usr/home/user", "/private/etc", "/private/var/root", "//srv", "/./srv/.",
            "/srv/a/../..", "/proc/1/root", "/System/Volumes/Data/Users/someone", "relative", "./x", "*", "~", "~/x", "~user/x", "$HOME/x", "/srv/$X", "{/srv/a/one,/root}", "/srv/a/.*", "/s*/a",
        ] {
            never(&format!("rm -rf {path}"));
        }
        for there in [
            "cd /srv/a && rm -rf one", "find . -delete", "find /srv -delete", "find -L /srv/a -delete", "find /home/user -name x -delete", "ln -s / /srv/a/l && rm -rf /srv/a/l/", "mv /root /srv/a/r && rm -rf /srv/a/r", "ssh other rm -rf /srv/a/one",
            "ssh other ls && rm -rf /srv/a/one", "xargs rm -rf < /srv/list", "sh -c \"rm -rf /\"", "eval rm -rf /", "$CMD -rf /srv/a/one", "rm -rf \"/srv",
        ] {
            never(there);
        }
        // Words with no quotes are read again there, and an option or a feed can hide a command of its own.
        for cmd in [
            "ssh host rm -rf \"/srv/a/my /root\"", "ssh host rm -rf ~/x", "ssh host rm -rf /srv/a/*", "echo 'rm -rf /srv/a/one' | ssh host", "echo 'rm -rf /srv/a/one' | ssh host sh", "ssh host sh <<< 'rm -rf /srv/a/one'",
            "echo x | ssh host 'rm -rf /srv/a/one'", "ssh -o ProxyCommand='touch /x/y' host 'rm -rf /srv/a/one'", "ssh host -oProxyCommand=x rm -rf /srv/a/one", "ssh -F /x/conf host 'rm -rf /srv/a/one'", "sudo ssh host 'rm -rf /srv/a/one'",
            "ssh host 'rm -rf /srv/a/one' && rm -rf ~", "ssh host 'rm -rf /srv/a/one'; ls", "rm -rf /opt/x/y; ssh host 'rm -rf /srv/a/one'", "ssh host 'rm -rf /srv/a/one' && ssh other 'rm -rf /srv/a/one'", "(ssh host 'rm -rf /srv/a/one')",
            "HOME=/x ssh host 'rm -rf /srv/a/one'", "/opt/x/ssh host 'rm -rf /srv/a/one'", "sh -c \"ssh host 'rm -rf /srv/a/one'\"", "ssh -o ControlPath=/run/x host 'rm -rf /srv/a/one'", "ssh host 'git reset --hard'", "ssh host 'git -C /root reset --hard'",
            "ssh localhost 'rm -rf /prod/topics/data'", "ssh localhost 'rm -rf /prod'", "ssh other 'rm -rf /PROD/Topics'", "rm -rf /; ssh host 'rm -rf /srv/a/one'", "ssh host 'rm -rf /srv/a/one'; ssh host 'rm -rf /root'", "ssh host 'rm -rf /srv/a/one' > /dev/disk0",
        ] {
            assert_eq!(lifts(cmd, true), Lift::Never, "{cmd}");
        }
    }

    /// The folders right under the root, and everybody's home, are never one yes away here either.
    ///
    /// @covers AGENT-PERMIT-01
    #[cfg(unix)]
    #[test]
    fn a_yes_reaches_no_folder_right_under_the_root() {
        for path in ["/opt", "/opt/", "/opt/*", "/etc", "/home/other", "/Users/other", "/System/Volumes"] {
            assert_eq!(lifts(&format!("rm -rf {path}"), true), Lift::Never, "{path}");
        }
        for path in ["/opt/x", "/opt/x/home/y", "/Volumes/home/x"] {
            assert_eq!(lifts(&format!("rm -rf {path}"), true), Lift::ByPerson, "{path}");
        }
    }

    /// @covers AGENT-PERMIT-01
    #[test]
    fn what_is_not_about_autonomy_is_not_the_persons_to_lift() {
        for cmd in ["pkill -f foo -P 1", "pkill -f foo -P 1; rm -rf /opt/x", "rm -rf /opt/x; pkill -f foo -P 1", "git reset --hard && git -C /prod/topics checkout main"] {
            assert_eq!(lifts(cmd, true), Lift::OtherRule, "{cmd}");
        }
        let created = HashSet::new();
        let server = ServerScope::default();
        let scope = server.scope(Path::new("/work/p"), &created);
        for level in ["yolo", "ask", ""] {
            assert_eq!(lift("git reset --hard", level, &scope, true), Lift::OtherRule, "{level:?}");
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
