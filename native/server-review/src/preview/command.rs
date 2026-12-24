//! How the preview server of a card is started from its worktree.
//!
//! `preview:worktree` is the contract of a project that knows how to show itself
//! from a fresh worktree; the other scripts are the heuristic for any frontend.

use std::path::Path;

use serde_json::Value;
use topics_server_core::paths;

use super::text::{is_js_space, js_trim};
use super::types::PreviewCommand;
use crate::ports::preview::ProjectTools;

pub const PREVIEW_SCRIPT_CANDIDATES: [&str; 4] = ["preview:worktree", "preview", "dev", "start"];
/// A `preview:worktree` script builds by itself, so its wait is wide.
pub const PREVIEW_CONTRACT_READY_MS: i64 = 300_000;
/// The first mirror of the worktree on the node comes before the build.
pub const PREVIEW_ON_NODE_READY_MS: i64 = 600_000;
/// Printed by a contract script with its page: the file it writes stays on the node.
pub const DEEP_LINK_MARKER: &str = "TOPICS_PREVIEW_DEEP_LINK=";

/// `TOPICS_PREVIEW_CMD` and `TOPICS_PREVIEW_PATH` win, then the first candidate
/// script of `package.json`. `None`: nothing to start.
pub fn resolve_preview_command(worktree: &str, env: &dyn Fn(&str) -> Option<String>, tools: &impl ProjectTools) -> Option<PreviewCommand> {
    let local = resolve_local(worktree, env, tools)?;
    Some(on_node(local, worktree, env, tools))
}

fn filled(env: &dyn Fn(&str) -> Option<String>, name: &str) -> Option<String> {
    env(name).map(|v| js_trim(&v).to_owned()).filter(|v| !v.is_empty())
}

fn quote(argument: &str) -> String {
    format!("'{}'", argument.replace('\'', r"'\''"))
}

fn line(argv: &[String]) -> String {
    argv.iter().map(|a| quote(a)).collect::<Vec<_>>().join(" ")
}

/// The server runs on the node: `devremote` mirrors the worktree there and
/// tunnels the port back, so probe, identity gate and photo do not change. When
/// no remote answers it exits 69 and the command falls back to this machine.
/// Off with `TOPICS_PREVIEW_LOCAL=1`, with an explicit command, or without devremote.
fn on_node(local: PreviewCommand, worktree: &str, env: &dyn Fn(&str) -> Option<String>, tools: &impl ProjectTools) -> PreviewCommand {
    if env("TOPICS_PREVIEW_LOCAL").as_deref() == Some("1") || filled(env, "TOPICS_PREVIEW_CMD").is_some() {
        return local;
    }
    let Some(runner) = tools.which("devremote").filter(|r| !r.is_empty()) else { return local };
    // The copy on the node never carries node_modules: install there every time.
    let steps = format!("{} && {}", line(&tools.install_argv(worktree)), line(&local.cmd));
    let remote = format!("export PATH=$HOME/.bun/bin:$PATH PORT={{port}}; {steps}");
    let link_file = local.deep_link_file.as_deref().map_or_else(|| "/dev/null".to_owned(), quote);
    let fallback = if local.prepare.is_empty() {
        line(&local.cmd)
    } else {
        let all: Vec<String> = local.prepare.iter().chain([&local.cmd]).map(|argv| line(argv)).collect();
        line(&["bash".into(), "-c".into(), all.join(" && ")])
    };
    let script = format!(
        concat!(
            "{runner} --target node --port {{port}} --no-install -- {remote} 2>&1 | ",
            r#"while IFS= read -r l; do printf '%s\n' "$l"; case "$l" in {marker}*) printf '%s' "${{l#{marker}}}" > {link_file} ;; esac; done; "#,
            r#"rc=${{PIPESTATUS[0]}}; if [ "$rc" = 69 ]; then echo "$(date '+%F %T') RICADUTA anteprima sul Mac: nessun nodo $PWD" >> "$HOME/.cache/devremote/devremote.log"; "#,
            r#"{fallback}; else exit "$rc"; fi"#,
        ),
        runner = quote(&runner),
        remote = quote(&remote),
        marker = DEEP_LINK_MARKER,
        link_file = link_file,
        fallback = fallback,
    );
    PreviewCommand {
        cmd: vec!["bash".into(), "-c".into(), script],
        prepare: Vec::new(),
        ready_timeout_ms: Some(local.ready_timeout_ms.unwrap_or(0).max(PREVIEW_ON_NODE_READY_MS)),
        ..local
    }
}

/// `Object.keys(value ?? {}).length > 0`.
fn has_keys(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Object(map)) => !map.is_empty(),
        Some(Value::Array(items)) => !items.is_empty(),
        Some(Value::String(text)) => !text.is_empty(),
        _ => false,
    }
}

fn resolve_local(worktree: &str, env: &dyn Fn(&str) -> Option<String>, tools: &impl ProjectTools) -> Option<PreviewCommand> {
    let deep_link_path = filled(env, "TOPICS_PREVIEW_PATH").unwrap_or_else(|| "/".into());
    if let Some(command) = filled(env, "TOPICS_PREVIEW_CMD") {
        let cmd = command.split(is_js_space).filter(|part| !part.is_empty()).map(str::to_owned).collect();
        return Some(PreviewCommand { cmd, deep_link_path, ..PreviewCommand::default() });
    }
    let dir = Path::new(worktree);
    let text = std::fs::read(paths::join(dir, "package.json")).ok()?;
    let package: Value = serde_json::from_str(&String::from_utf8_lossy(&text)).ok()?;
    let scripts = package.get("scripts");
    let script = PREVIEW_SCRIPT_CANDIDATES
        .into_iter()
        .find(|name| scripts.and_then(|s| s.get(*name)).and_then(Value::as_str).is_some_and(|body| !js_trim(body).is_empty()))?;
    // A worktree is born without node_modules. A package with no dependencies has
    // nothing to install, and a frozen install without a lockfile fails.
    let declares = has_keys(package.get("dependencies")) || has_keys(package.get("devDependencies"));
    let mut prepare = Vec::new();
    if declares && !paths::join(dir, "node_modules").exists() && !tools.package_manager_missing(worktree) {
        prepare.push(tools.install_argv(worktree));
    }
    let contract = script == "preview:worktree";
    Some(PreviewCommand {
        cmd: tools.run_script_argv(worktree, script),
        deep_link_path,
        prepare,
        ready_timeout_ms: contract.then_some(PREVIEW_CONTRACT_READY_MS),
        deep_link_file: contract.then(|| paths::text(&paths::join(&std::env::temp_dir(), "topics-preview-{port}.deeplink"))),
        ..PreviewCommand::default()
    })
}
