//! `live-checkout-branch-guard.ts` for the server: the hook of a dispatched CLI
//! session. The rules are the one Rust copy of them, the turn host's file.

use std::path::Path;
use std::time::Duration;

use serde_json::{json, Value};

use crate::api::{git, run_git};

#[allow(dead_code)]
#[path = "../../../turn-host/src/live_checkout.rs"]
mod rules;

pub use rules::GuardGit;

/// The tools of Claude Code that write a file they are given the path of.
const FILE_TOOLS: [&str; 4] = ["Write", "Edit", "MultiEdit", "NotebookEdit"];

fn ask_git(dir: &str, args: &[&str]) -> Option<String> {
    let out = run_git(Path::new(dir), args, Vec::new(), Duration::from_secs(5));
    out.ok().then_some(out.stdout)
}

/// The production checkout: the configured one (`TOPICS_LIVE_CHECKOUT`), or the
/// main working tree the server's own source sits in.
pub fn production_checkout_root(configured: Option<&str>, source_dir: &Path) -> Option<String> {
    if let Some(root) = configured.filter(|root| !root.is_empty()) {
        return Some(root.to_owned());
    }
    let out = git(source_dir, &["rev-parse", "--show-toplevel"]);
    out.ok().then(|| out.stdout.trim().to_owned())
}

/// Why `command` must not run in `cwd`. With `only_root`, only the folder at that
/// path is live; `live_root` is the production checkout, held to the stricter rules.
pub fn evaluate_branch_change(command: &str, cwd: &str, only_root: Option<&str>, live_root: Option<&str>, git: GuardGit) -> Option<String> {
    rules::evaluate(command, cwd, only_root, live_root, git)
}

/// Why a native `bash` must not run: it would change the checkout at `production_root`.
pub fn live_checkout_refusal(command: &str, cwd: &str, production_root: &str) -> Option<String> {
    evaluate_branch_change(command, cwd, Some(production_root), None, &ask_git)
}

/// The `PreToolUse` hook of a dispatched CLI session, from the JSON on its stdin:
/// `Some` is the refusal (print it, exit 2). An unreadable request is an error.
pub fn live_checkout_guard_hook(request: &str, process_dir: &str, live_root: Option<&str>) -> Result<Option<String>, String> {
    let request: Value = serde_json::from_str(request).map_err(|error| error.to_string())?;
    let cwd = request["cwd"].as_str().unwrap_or(process_dir);
    let input = &request["tool_input"];
    if request["tool_name"].as_str().is_some_and(|tool| FILE_TOOLS.contains(&tool)) {
        let path = input["file_path"].as_str().or_else(|| input["notebook_path"].as_str());
        return Ok(rules::file_write(path, cwd, live_root.unwrap_or_default()));
    }
    let command = input["command"].as_str().unwrap_or_default();
    Ok(evaluate_branch_change(command, cwd, None, live_root, &ask_git))
}

/// The `--settings` of a dispatched session; `command` runs [`live_checkout_guard_hook`].
pub fn live_checkout_guard_settings(command: &str) -> Value {
    let matcher = std::iter::once("Bash").chain(FILE_TOOLS).collect::<Vec<_>>().join("|");
    json!({ "hooks": { "PreToolUse": [{ "matcher": matcher, "hooks": [{ "type": "command", "command": command }] }] } })
}
