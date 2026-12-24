//! `permissions.ts`: who can do what, for the native runtime. Not a sandbox: a
//! shell command can always get out of any perimeter. It stops mistakes.

use std::collections::HashSet;

use serde_json::{Map, Value};

use super::js::{self, re};
use super::kill::kill_guard_reason;
use super::push::REASON_PUSH;
use super::rm::{rm_guard_refusal, REASON_UNPARSED};
use super::{ToolDecision, TurnScope};
use crate::api::AutonomyLevel;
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
fn destructive(command: &str, skip_forced_push: bool) -> Option<&'static str> {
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
    list.iter().find(|(pattern, what)| !(skip_forced_push && *what == FORCED_PUSH) && pattern.is_match(command)).map(|(_, what)| *what)
}

/// The rm guard on a thread of its own, closed when it could not read it all.
fn rm_refusal(command: &str, scope: Option<&TurnScope>) -> Option<&'static str> {
    shell::with_parser_stack(|| {
        let verdict = rm_guard_refusal(command, scope);
        if shell::blown() {
            verdict.or(Some(REASON_UNPARSED))
        } else {
            verdict
        }
    })
    .unwrap_or(Some(REASON_UNPARSED))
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
    if tool != "bash" {
        return ToolDecision::Allow;
    }
    // The guards below read POSIX paths only: on Windows they could not tell
    // what a command removes, so no command passes.
    if cfg!(windows) {
        return deny("Refused: the command guards are not available on Windows yet.".into());
    }
    // `String(input.command ?? "")` throws on some objects: nothing runs then.
    let Some(command) = js::string(input.get("command")) else { return deny("invalid bash command".into()) };
    // Not an autonomy matter: these kill or move what is not ours, at every level.
    if let Some(reason) = kill_guard_reason(&command) {
        return deny(reason);
    }
    let cwd = scope.and_then(|s| s.cwd.as_deref()).filter(|c| !c.is_empty());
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
    let skip_forced_push = scope.is_some_and(|s| s.leased_push_is_reviewed);
    if let Some(what) = destructive(&command, skip_forced_push) {
        return deny(format!(
            // allow-italian: the refusal the model reads, byte for byte the Bun one.
            "Comando bloccato ({what}): è un'operazione che non si annulla, e questa \
conversazione non è in modalità «yolo». Se serve davvero, chiedilo all'utente."
        ));
    }
    if let Some(what) = rm_refusal(&command, scope) {
        // allow-italian: the refusal the model reads, byte for byte the Bun one.
        let temp = if what == REASON_PUSH { "" } else { " rm su /tmp e sulle cartelle temporanee, con un percorso scritto per intero, è invece permesso." };
        return deny(format!(
            // allow-italian: the refusal the model reads, byte for byte the Bun one.
            "Comando bloccato ({what}): è un'operazione che non si annulla, e questa \
conversazione non è in modalità «yolo». Se serve davvero, chiedilo all'utente.{temp}"
        ));
    }
    ToolDecision::Allow
}

/// Best-effort paths a successful `bash` call just created: `mkdir` and `git
/// worktree add`. It only widens what an `rm` may remove, never narrows.
pub fn paths_created_by(command: &str, cwd: &str) -> Vec<String> {
    let mut found = Vec::new();
    let absolute = |p: &str| if js::is_absolute(p) { js::resolve(&[p]) } else { js::resolve(&[cwd, p]) };
    let args = |m: &str| -> Vec<String> { re!(r"[%s]+").split(js::trim(m)).map(str::to_string).collect() };
    for m in re!(r"(?-u:\b)mkdir(?-u:\b)([^;&|\n]*)").captures_iter(command) {
        for arg in args(m.get(1).map_or("", |m| m.as_str())) {
            if arg.is_empty() || arg.starts_with('-') {
                continue;
            }
            found.push(absolute(&arg));
        }
    }
    for m in re!(r"(?-u:\b)git[%s]+worktree[%s]+add[%s]+([^;&|\n]*)").captures_iter(command) {
        let path = args(m.get(1).map_or("", |m| m.as_str())).into_iter().find(|a| !a.starts_with('-'));
        if let Some(path) = path.filter(|p| !p.is_empty()) {
            found.push(absolute(&path));
        }
    }
    found
}

/// The turn owns what a SUCCESSFUL call just made: call it after each non-error result.
pub fn record_turn_created_paths(created: &mut HashSet<String>, tool: &str, input: &Map<String, Value>, workspace: &str) {
    let absolute = |p: &str| if js::is_absolute(p) { js::resolve(&[p]) } else { js::resolve(&[workspace, p]) };
    if tool == "write_file" || tool == "edit_file" {
        if let Some(raw) = js::string(input.get("path")).filter(|r| !r.is_empty()) {
            created.insert(absolute(&raw));
        }
    } else if tool == "bash" {
        let cwd = if js::truthy(input.get("cwd")) { js::string(input.get("cwd")) } else { Some(workspace.to_string()) };
        let (Some(cwd), Some(command)) = (cwd, js::string(input.get("command"))) else { return };
        created.extend(paths_created_by(&command, &absolute(&cwd)));
    }
}
