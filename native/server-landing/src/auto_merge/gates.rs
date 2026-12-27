//! The fast static gates run on a realign merge (`task-automerge-gates.ts`):
//! seconds here instead of a whole CI round.

use std::path::Path;

use serde_json::Value;

use super::text::{lines, tail};
use super::types::{GateKind, StaticGateVerdict};
use crate::ports::{Answer, InstallOutcome, Output};

/// Only the ones the repository declares.
const SCRIPTS: [&str; 3] = ["lint:design-system", "check:deadcode-prod", "gates:fast"];

/// Killed by the deadline, or gave up waiting for its turn.
const TIMEOUT_EXIT_CODE: i32 = 124;

/// How much of the failed script's own error the reason quotes.
const QUOTED_LINES: usize = 6;
const QUOTED_UNITS: usize = 600;

/// `--changed ","` is an empty list for `check-design-system`: a realign
/// worktree has no upstream to compare with.
fn script_args(script: &str) -> Vec<&str> {
    if script == "lint:design-system" {
        vec![script, "--changed", ","]
    } else {
        vec![script]
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// The gates the repository declares, each with its command.
fn declared_scripts(cwd: &str) -> Vec<(&'static str, String)> {
    let Ok(text) = std::fs::read(Path::new(cwd).join("package.json")) else {
        return Vec::new();
    };
    let Ok(package) = serde_json::from_slice::<Value>(&text) else {
        return Vec::new();
    };
    let command = |script| {
        package
            .get("scripts")
            .and_then(|s| s.get(script))
            .filter(|v| truthy(v))
    };
    SCRIPTS
        .into_iter()
        .filter_map(|script| {
            command(script).map(|v| (script, v.as_str().unwrap_or_default().to_owned()))
        })
        .collect()
}

/// What `bun run` wrote about a script that did not end well.
fn failed_script(line: &str) -> Option<&str> {
    let (name, end) = line.strip_prefix("error: script \"")?.split_once('"')?;
    (end.starts_with(" exited ") || end.starts_with(" was terminated ")).then_some(name)
}

fn plain(text: &str) -> Vec<String> {
    let colour = regex::Regex::new("\x1b\\[[0-9;]*m").expect("a fixed pattern");
    lines(&colour.replace_all(text, ""))
}

/// Which script of a gate failed, and what it said.
struct Failure {
    /// `None`: a `&&` chain went red on a step that is not a named script.
    script: Option<String>,
    said: Option<String>,
}

/// A chain keeps the stdout of the green steps, so its last line says nothing
/// about the red one. `bun run` echoes each command (`$ ...`) and names the
/// script that failed on stderr, innermost first: the error quoted is what
/// stderr holds between that echo and that line.
fn failure(gate: &str, command: &str, run: &Output) -> Failure {
    let errors = plain(&run.stderr);
    let inner = errors
        .iter()
        .enumerate()
        .filter_map(|(at, line)| Some((at, failed_script(line)?)))
        .rfind(|(_, name)| *name != gate);
    let script = inner
        .map(|(_, name)| name.to_owned())
        .or_else(|| (!command.contains("&&")).then(|| gate.to_owned()));
    let end = inner.map_or(errors.len(), |(at, _)| at);
    let start = errors[..end]
        .iter()
        .rposition(|line| line.starts_with("$ "))
        .map_or(0, |at| at + 1);
    let mut said: Vec<String> = errors[start..end]
        .iter()
        .filter(|line| failed_script(line).is_none())
        .cloned()
        .collect();
    // `bun test` ends on its counts, which name nothing.
    if said.iter().any(|line| line.starts_with("(fail)")) {
        said.retain(|line| line.starts_with("(fail)") || line.starts_with("error:"));
    }
    // Stdout only when the failed script is known and left stderr empty.
    if said.is_empty() && script.is_some() {
        said = plain(&run.stdout);
    }
    let said = said.split_off(said.len().saturating_sub(QUOTED_LINES));
    Failure {
        script,
        said: (!said.is_empty()).then(|| tail(&said.join(" | "), QUOTED_UNITS)),
    }
}

fn sentence(gate: &str, code: i32, failure: &Failure) -> String {
    let which = match &failure.script {
        Some(script) if script == gate => String::new(),
        Some(script) => format!(", fallito lo script {script}"), // allow-italian: shown on the card
        None => ", lo script fallito non si riconosce".to_owned(), // allow-italian: shown on the card
    };
    let said = failure.said.as_deref().unwrap_or("nessuna riga di errore"); // allow-italian: shown on the card
    format!("bun run {gate} (exit {code}){which}: {said}")
}

/// Why this red run says nothing about the tree, when it does not.
fn not_the_tree(run: &Output) -> Option<&'static str> {
    if run.code == TIMEOUT_EXIT_CODE {
        return Some(
            "scaduto il tempo o l'attesa dello slot: il cancello non ha misurato l'albero",
        ); // allow-italian: shown on the card
    }
    let lower = format!("{}\n{}", run.stderr, run.stdout).to_ascii_lowercase();
    // allow-italian: what the gate tool itself answers
    (lower.contains("unknown command") || lower.contains("comando sconosciuto"))
        .then_some("lo strumento installato non ha questo comando: non è un rosso dell'albero")
    // allow-italian: shown on the card
}

/// The first gate that is not green. The dependencies are aligned to the merged
/// tree first; when they cannot be, or a gate has no answer, the verdict is
/// `Unmeasured`: never a green, never the branch's fault. A red is run a second
/// time, and only one that repeats on the same script goes back to the agent.
pub fn run_static_gates(
    cwd: &str,
    run_script: &dyn Fn(&str, &[&str]) -> Answer<Output>,
    install: &dyn Fn(&str) -> Answer<InstallOutcome>,
) -> Answer<Option<StaticGateVerdict>> {
    let verdict = |kind, detail: String| Ok(Some(StaticGateVerdict { kind, detail }));
    let scripts = declared_scripts(cwd);
    if scripts.is_empty() {
        return Ok(None);
    }
    let installed = install(cwd).unwrap_or(InstallOutcome {
        timed_out: false,
        ok: Some(0),
        attempted: Some(1),
    });
    if installed.timed_out {
        return verdict(
            GateKind::Unmeasured,
            "l'installazione delle dipendenze nel worktree della fusione è scaduta: nessun cancello ha misurato niente".into(), // allow-italian: shown on the card
        );
    }
    let failed = matches!((installed.ok, installed.attempted), (Some(ok), Some(attempted)) if ok < attempted);
    if failed || !Path::new(cwd).join("node_modules").exists() {
        return verdict(
            GateKind::Unmeasured,
            "le dipendenze della fusione non si sono potute installare nel worktree: nessun cancello ha misurato niente".into(), // allow-italian: shown on the card
        );
    }
    for (gate, command) in scripts {
        let run = run_script(cwd, &script_args(gate))?;
        if run.code == 0 {
            continue;
        }
        let first = failure(gate, &command, &run);
        let line = sentence(gate, run.code, &first);
        if let Some(why) = not_the_tree(&run) {
            return verdict(GateKind::Unmeasured, format!("{line} ({why})"));
        }
        let again = run_script(cwd, &script_args(gate))?;
        let second = failure(gate, &command, &again);
        if again.code == 0 || not_the_tree(&again).is_some() || second.script != first.script {
            return verdict(GateKind::Unmeasured, format!("{line} (il rosso non si è ripetuto a una seconda corsa: non è provato che sia dell'albero)"));
            // allow-italian: shown on the card
        }
        return verdict(GateKind::Red, sentence(gate, again.code, &second));
    }
    Ok(None)
}
