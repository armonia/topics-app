//! The fast static gates run on a realign merge (`task-automerge-gates.ts`):
//! seconds here instead of a whole CI round.

use std::path::Path;

use serde_json::Value;

use super::text::{head, lines};
use super::types::{GateKind, StaticGateVerdict};
use crate::ports::{Answer, InstallOutcome, Output};

/// Only the ones the repository declares.
const SCRIPTS: [&str; 3] = ["lint:design-system", "check:deadcode-prod", "gates:fast"];

/// Killed by the deadline, or gave up waiting for its turn.
const TIMEOUT_EXIT_CODE: i32 = 124;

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

fn declared_scripts(cwd: &str) -> Vec<&'static str> {
    let Ok(text) = std::fs::read(Path::new(cwd).join("package.json")) else { return Vec::new() };
    let Ok(package) = serde_json::from_slice::<Value>(&text) else { return Vec::new() };
    SCRIPTS.into_iter().filter(|script| package.get("scripts").and_then(|s| s.get(script)).is_some_and(truthy)).collect()
}

/// The first gate that is not green. The dependencies are aligned to the merged
/// tree first; when they cannot be, or a gate has no answer, the verdict is
/// `Unmeasured`: never a green, never the branch's fault.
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
    let installed = install(cwd).unwrap_or(InstallOutcome { timed_out: false, ok: Some(0), attempted: Some(1) });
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
    for script in scripts {
        let run = run_script(cwd, &script_args(script))?;
        if run.code == 0 {
            continue;
        }
        let text = format!("{}\n{}", run.stderr, run.stdout);
        let last = lines(&text).pop().unwrap_or_else(|| "no output".into());
        let line = format!("bun run {script} (exit {}): {}", run.code, head(&last, 300));
        if run.code == TIMEOUT_EXIT_CODE {
            return verdict(GateKind::Unmeasured, format!("{line} (scaduto il tempo o l'attesa dello slot: il cancello non ha misurato l'albero)")); // allow-italian: shown on the card
        }
        let lower = text.to_ascii_lowercase();
        // allow-italian: what the gate tool itself answers
        if lower.contains("unknown command") || lower.contains("comando sconosciuto") {
            return verdict(GateKind::Unmeasured, format!("{line} (lo strumento installato non ha questo comando: non è un rosso dell'albero)")); // allow-italian: shown on the card
        }
        return verdict(GateKind::Red, line);
    }
    Ok(None)
}
