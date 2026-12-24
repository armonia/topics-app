//! The `grep` and `glob` arms of `executeTool`.

use serde_json::{Map, Value};
use topics_server_core::paths;

use super::bash::{run_command, Owner};
use super::deps::SearchRoot;
use super::glob_files::{glob_answer, glob_files, GlobOptions};
use super::{js, safe_path, ToolDeps};
use crate::api::{ToolContext, ToolResult};

const MAX_OUTPUT_CHARS: f64 = 30_000.0;
const GREP_TIMEOUT_MS: u64 = 30_000;
const NO_MATCH: &str = "nessuna corrispondenza"; // allow-italian: text the model reads

fn named_root(input: &Map<String, Value>, ctx: &ToolContext) -> Result<std::path::PathBuf, String> {
    if js::truthy(input.get("path")) {
        safe_path(&ctx.workspace, &js::string(input.get("path")))
    } else {
        Ok(paths::resolve(&ctx.workspace))
    }
}

pub(super) async fn grep(deps: &ToolDeps, input: &Map<String, Value>, ctx: &ToolContext) -> Result<ToolResult, String> {
    let workspace = paths::resolve(&ctx.workspace);
    // Links followed, then checked: the server reads, not the agent.
    let (root, home) = match deps.guards.resolve_search_root(&workspace, &named_root(input, ctx)?) {
        SearchRoot::Ok { root, home } => (root, home),
        SearchRoot::Refused { reason, .. } => return Ok(ToolResult::error(reason)),
    };
    let mut argv: Vec<String> = ["/usr/bin/grep", "-rn", "--color=never"].map(String::from).to_vec();
    if js::truthy(input.get("glob")) {
        argv.push(format!("--include={}", js::string(input.get("glob"))));
    }
    for name in paths::protected_dir_excludes(&root, std::path::Path::new(&home)) {
        argv.push(format!("--exclude-dir={name}"));
    }
    // `-e`: a leading `-` is a pattern, not an option.
    argv.extend(["-e".into(), js::string(input.get("pattern")), paths::text(&root)]);
    let owner = Owner { session_key: None, command: None, kill_note: None };
    // As in the TypeScript, the turn's Stop does not reach a search: its own deadline bounds it.
    let ran = run_command(deps, argv, &workspace, GREP_TIMEOUT_MS, None, owner, None).await;
    let out = js::trim(&ran.out);
    // grep exits 1 when nothing matches: an answer, not an error.
    Ok(ToolResult::ok(if out.is_empty() { NO_MATCH.into() } else { js::truncate(out, MAX_OUTPUT_CHARS) }))
}

pub(super) async fn glob(deps: &ToolDeps, input: &Map<String, Value>, ctx: &ToolContext) -> Result<ToolResult, String> {
    let root = named_root(input, ctx)?;
    let pattern = js::string_or_empty(input.get("pattern"));
    let within = ctx.workspace.clone();
    let guards = deps.guards.clone();
    let signal = ctx.signal.clone();
    // A walk of a large tree is blocking work.
    let found = tokio::task::spawn_blocking(move || {
        let options = GlobOptions { within: Some(within.into()), signal, ..GlobOptions::default() };
        glob_files(guards.as_ref(), &root, &pattern, &options)
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(match found {
        Ok(found) => ToolResult::ok(js::truncate(&glob_answer(&found), MAX_OUTPUT_CHARS)),
        Err(reason) => ToolResult::error(reason),
    })
}
