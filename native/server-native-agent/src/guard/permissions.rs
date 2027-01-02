//! `permissions.ts`: who can do what, for the native runtime. Not a sandbox: a
//! shell command can always get out of any perimeter. It stops mistakes.
//!
//! The guards themselves are the turn host's files (`native/turn-host`,
//! compiled into this crate by `lib.rs`): one text for the in-process and the
//! detached turn, so a rule ported there holds here too.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use super::js::{self, re};
use super::rm;
use super::{ToolDecision, TurnScope};
use crate::api::AutonomyLevel;
use crate::guards::{writes_a_disk, Approved, Scope, GATE_STACK};
use crate::shell;

/// The level of whoever never chose: not `yolo`.
pub const DEFAULT_AUTONOMY: AutonomyLevel = AutonomyLevel::AutoApply;

const FORCED_PUSH: &str = "git push forzato"; // allow-italian: the refusal the model reads

const READ_ONLY: [&str; 6] = ["read_file", "grep", "glob", "todo_write", "web_fetch", "tool_search"];

fn deny(reason: String) -> ToolDecision {
    ToolDecision::Deny { reason }
}

/// `/tmp/topics-turn-<id>`, one per turn.
pub fn turn_temp_dir(turn_id: &str) -> String {
    js::resolve(&[&js::tmpdir(), &format!("topics-turn-{turn_id}")])
}

/// A topic's level; an unknown value falls on the default.
pub fn level_for(raw: Option<&str>) -> AutonomyLevel {
    match raw {
        Some("ask") => AutonomyLevel::Ask,
        Some("auto-apply") => AutonomyLevel::AutoApply,
        Some("yolo") => AutonomyLevel::Yolo,
        _ => DEFAULT_AUTONOMY,
    }
}

/// Operations that cannot be undone, stopped even in `auto-apply`.
fn destructive(command: &str, leased_push_is_reviewed: bool, forgiven: impl Fn(&regex::Regex) -> bool) -> Option<&'static str> {
    let list: [(&regex::Regex, &'static str); 8] = [
        (re!(r"(?-u:\b)git[%s]+reset[%s]+--hard(?-u:\b)"), "git reset --hard"),
        (re!(r"(?-u:\b)git[%s]+clean[%s]+-[a-zA-Z]*f"), "git clean -f"),
        (re!(r"(?-u:\b)git[%s]+push(?-u:\b)%.*(--force(?-u:\b)|-f(?-u:\b))"), FORCED_PUSH),
        (re!(r"(?-u:\b)git[%s]+branch[%s]+-D(?-u:\b)"), "cancellazione forzata di un ramo"), // allow-italian: the refusal the model reads
        (re!(r"(?-u:\b)(mkfs|dd)[%s]"), "scrittura diretta su disco"), // allow-italian: the refusal the model reads
        (re!(r"(?-u:\b)chmod[%s]+-R[%s]+777(?-u:\b)"), "chmod -R 777"),
        // `git rm` is not rm, but forced it drops uncommitted work.
        (re!(r"(?-u:\b)git[%s]+rm(?-u:\b)[^;&|\n]*[%s](-[a-zA-Z]*f[a-zA-Z]*|--force)(?-u:\b)"), "git rm forzato"), // allow-italian: the refusal the model reads
        (re!(r">[%s]*/dev/(sd|disk)"), "scrittura su un device"), // allow-italian: the refusal the model reads
    ];
    list.iter().filter(|(pattern, what)| !(leased_push_is_reviewed && *what == FORCED_PUSH) && !forgiven(pattern)).find(|(pattern, _)| pattern.is_match(command)).map(|(_, what)| *what)
}

/// The parser recurses once per nesting level: a thread with the gate's stack.
/// `None` when the guard did not come back.
fn on_gate_stack<T: Send>(work: impl FnOnce() -> T + Send) -> Option<T> {
    std::thread::scope(|threads| std::thread::Builder::new().stack_size(GATE_STACK).spawn_scoped(threads, work).ok()?.join().ok())
}

/// The turn host's rm guard: main's rules, on its own parser.
fn turn_host_refusal(command: &str, scope: Option<&TurnScope>) -> Option<&'static str> {
    on_gate_stack(|| {
        let Some(scope) = scope else { return crate::rm_guard::rm_guard_refusal(command, None) };
        let given = |text: &Option<String>| text.clone().filter(|t| !t.is_empty());
        let (cwd, temp_dir) = (given(&scope.cwd), PathBuf::from(given(&scope.temp_dir).unwrap_or_default()));
        let (production, worktrees) = (given(&scope.live_checkout), given(&scope.worktree_root));
        let created: HashSet<PathBuf> = scope.created_paths.iter().map(PathBuf::from).collect();
        let gate = Scope {
            cwd: cwd.as_deref().map(Path::new),
            created: &created,
            temp_dir: &temp_dir,
            production_root: production.as_deref(),
            worktree_root: worktrees.as_deref(),
            deletable: &scope.deletable_folders,
            leased_push_is_reviewed: scope.leased_push_is_reviewed,
            approved: scope.approved,
        };
        crate::rm_guard::rm_guard_refusal(command, Some(&gate))
    })
    .unwrap_or(Some(crate::rm_guard::REASON_UNPARSED))
}

/// The guard on the port of `unbash`, the server's own parser: it reads broken
/// and very deep input as the server does, closed when it could not read it all.
fn unbash_refusal(command: &str, scope: Option<&TurnScope>) -> Option<&'static str> {
    shell::with_parser_stack(|| {
        let verdict = rm::rm_guard_refusal(command, scope);
        if shell::blown() {
            verdict.or(Some(rm::REASON_UNPARSED))
        } else {
            verdict
        }
    })
    .unwrap_or(Some(rm::REASON_UNPARSED))
}

/// `rmGuardRefusal`: a command passes only when both guards let it through, so
/// neither parser's blind spot makes this server looser than Bun. The turn
/// host's reason comes first: it holds main's newer rules.
///
/// On Windows the turn host's alone decides, as for a native turn: it reads
/// `C:\x` and Git Bash's `/c/x` (`js_path`), the other one POSIX paths only.
pub fn rm_guard_refusal(command: &str, scope: Option<&TurnScope>) -> Option<&'static str> {
    turn_host_refusal(command, scope).or_else(|| if cfg!(windows) { None } else { unbash_refusal(command, scope) })
}

/// May this tool run with these arguments? A refusal carries a reason the agent
/// reads, so it can take another road instead of trying the same again.
pub fn decide(tool: &str, input: &Map<String, Value>, level: AutonomyLevel, scope: Option<&TurnScope>) -> ToolDecision {
    if READ_ONLY.contains(&tool) {
        return ToolDecision::Allow;
    }
    if level == AutonomyLevel::Ask {
        return deny(
            // allow-italian: the refusal the model reads, byte for byte the Bun one.
            "Questa conversazione è in modalità «chiedi prima»: puoi leggere e cercare, \
ma non modificare né eseguire. Descrivi cosa faresti e lascia decidere all'utente."
                .into(),
        );
    }
    // Nor a matter of autonomy: the file tools never write in the production checkout.
    if matches!(tool, "write_file" | "edit_file") {
        if let Some(root) = scope.and_then(|s| s.live_checkout.as_deref()) {
            let cwd = scope.and_then(|s| s.cwd.as_deref()).unwrap_or_default();
            if let Some(reason) = crate::live_checkout::file_write(input.get("path").and_then(Value::as_str), cwd, root) {
                return deny(reason);
            }
        }
    }
    if tool != "bash" {
        return ToolDecision::Allow;
    }
    // `String(input.command ?? "")` throws on some objects: nothing runs then.
    let Some(command) = js::string(input.get("command")) else { return deny("invalid bash command".into()) };
    // Not an autonomy matter: these kill, open or move what is not ours, at every level.
    if let Some(reason) = kill_guard_reason(&command) {
        return deny(reason);
    }
    if cfg!(windows) {
        if let Some(reason) = crate::windows_shells::beyond_repair(&command) {
            return deny(reason.into());
        }
    }
    let cwd = scope.and_then(|s| s.cwd.as_deref()).filter(|c| !c.is_empty());
    let folder = cwd.map_or_else(js::home, str::to_string);
    if let Some(reason) = crate::folder_guard::reason(&command, Path::new(&folder)) {
        return deny(reason.into());
    }
    let live = scope.and_then(|s| s.live_checkout.as_deref().filter(|c| !c.is_empty()).map(|root| (s, root)));
    if let (Some((scope, root)), Some(cwd)) = (live, cwd) {
        let reason = match &scope.live_guard {
            Some(guard) => guard.refusal(&command, cwd, root),
            // Without the guard wired, no git command can be shown safe.
            None => command.contains("git").then(|| "Refused: the live checkout guard is not available.".to_string()),
        };
        if let Some(reason) = reason {
            return deny(format!("{reason} ({root} is the checkout the Topics server runs from.)"));
        }
    }
    if level == AutonomyLevel::Yolo {
        return ToolDecision::Allow;
    }
    // The named operation first: a forced `git rm` says so rather than the rm guard's reason.
    let on_disk = writes_a_disk(&command);
    let forgiven = |pattern: &regex::Regex| !on_disk && scope.is_some_and(|s| crate::guards::forgives(s.approved, pattern));
    if let Some(what) = destructive(&command, scope.is_some_and(|s| s.leased_push_is_reviewed), forgiven) {
        return deny(format!(
            // allow-italian: the refusal the model reads, byte for byte the Bun one.
            "Comando bloccato ({what}): è un'operazione che non si annulla, e questa \
conversazione non è in modalità «yolo». Se serve davvero, chiedilo all'utente."
        ));
    }
    if let Some(what) = rm_guard_refusal(&command, scope) {
        // allow-italian: the refusal the model reads, byte for byte the Bun one.
        let hint = if what.starts_with("git ") { "" } else { " rm su /tmp e sulle cartelle temporanee, con un percorso scritto per intero, è invece permesso." };
        return deny(format!(
            // allow-italian: the refusal the model reads, byte for byte the Bun one.
            "Comando bloccato ({what}): è un'operazione che non si annulla, e questa \
conversazione non è in modalità «yolo». Se serve davvero, chiedilo all'utente.{hint}"
        ));
    }
    ToolDecision::Allow
}

/// `killGuardReason`: `pkill`, `pgrep` and `killall` with options after the pattern.
pub fn kill_guard_reason(command: &str) -> Option<String> {
    crate::guards::kill_guard_reason(command)
}

/// `pathsCreatedBy`: the paths a `bash` call sets out to create (`mkdir`,
/// `git worktree add`), absolute, read from the parsed command.
pub fn paths_created_by(command: &str, cwd: &str) -> Vec<String> {
    let made = on_gate_stack(|| crate::guards::paths_created_by(command, cwd)).unwrap_or_default();
    made.into_iter().map(|p| p.to_string_lossy().into_owned()).collect()
}

/// `watchTurnCreations`, first half, BEFORE the tool runs: what the call sets
/// out to create that is not there yet. Overwriting a file or `mkdir -p` on a
/// folder creates nothing.
pub fn watch_turn_creations(tool: &str, input: &Map<String, Value>, workspace: &str) -> Vec<String> {
    let absolute = |p: &str| if js::is_absolute(p) { js::resolve(&[p]) } else { js::resolve(&[workspace, p]) };
    let named = if tool == "write_file" || tool == "edit_file" {
        js::string(input.get("path")).filter(|raw| !raw.is_empty()).map(|raw| absolute(&raw)).into_iter().collect()
    } else if tool == "bash" {
        let cwd = if js::truthy(input.get("cwd")) { js::string(input.get("cwd")) } else { Some(workspace.to_string()) };
        match (cwd, js::string(input.get("command"))) {
            (Some(cwd), Some(command)) => paths_created_by(&command, &absolute(&cwd)),
            _ => Vec::new(),
        }
    } else {
        Vec::new()
    };
    named.into_iter().filter(|p| crate::moved_paths::missing(Path::new(p))).collect()
}

/// Second half, after a SUCCESSFUL call: the turn owns what is there now.
pub fn record_turn_created_paths(created: &mut HashSet<String>, absent: Vec<String>) {
    created.extend(absent.into_iter().filter(|p| !crate::moved_paths::missing(Path::new(p))));
}
