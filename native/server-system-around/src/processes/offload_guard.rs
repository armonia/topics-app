//! `lib/offload-guard.ts`: may a bash command of an agent run on this machine.

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use topics_server_core::js;

use super::jsish;
use super::ports::ShellTextPort;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OffloadGuardConfig {
    pub offload_command: String,
    pub strain_per_core: f64,
    pub local_only_repos: Vec<String>,
    pub local_reason_categories: Vec<String>,
    pub agent_launchers: Vec<String>,
}

impl Default for OffloadGuardConfig {
    fn default() -> Self {
        let list = |items: &[&str]| items.iter().map(|s| s.to_string()).collect();
        OffloadGuardConfig {
            offload_command: String::new(),
            strain_per_core: 3.0,
            local_only_repos: Vec::new(),
            local_reason_categories: list(&["service", "platform", "output"]),
            agent_launchers: list(&["codex", "claude", "jcode", "delegate"]),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OffloadGuardInput {
    pub command: String,
    pub cwd: Option<String>,
    pub timeout_ms: Option<f64>,
    pub tool_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "action", rename_all = "lowercase")]
pub enum OffloadVerdict {
    Pass {
        #[serde(skip_serializing_if = "Option::is_none")]
        note: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        hint: Option<String>,
    },
    Block {
        reason: String,
    },
}

fn pass(note: Option<&str>, hint: Option<String>) -> OffloadVerdict {
    OffloadVerdict::Pass { note: note.map(str::to_string), hint }
}

fn pattern(text: &str) -> Regex {
    Regex::new(text).expect("static pattern")
}

const END: &str = r"([\s;&|)`]|$)";
const LONG_RUN_SECONDS: f64 = 120.0;
const MAX_SCRIPT_DEPTH: usize = 3;

static HEAVY: LazyLock<Regex> = LazyLock::new(|| {
    pattern(&format!(
        r"playwright\s+test|(^|[^A-Za-z0-9_-])(vitest|jest){END}|cypress\s+run|(pnpm|npm|yarn|bun)\s+(run\s+)?(test|e2e|build)([:\s;&|)`]|$)|pytest|cargo\s+(test|build)|go\s+test|(^|[^A-Za-z0-9_-])(astro|vite|next|nuxt)\s+build{END}"
    ))
});
static LIGHT: LazyLock<Regex> = LazyLock::new(|| {
    pattern(&format!(
        r"(^|[^A-Za-z0-9_.-])(tsc|tsgo|eslint|knip){END}|(pnpm|npm|yarn|bun)\s+(run\s+)?(typecheck|type-check|lint|knip|check:deadcode|gates)([:\s;&|)`]|$)"
    ))
});

/// `path.basename`.
fn basename(path: &str) -> &str {
    path.trim_end_matches('/').rsplit('/').next().unwrap_or("")
}

fn first_word(command: &str) -> String {
    static PREFIX: LazyLock<Regex> =
        LazyLock::new(|| pattern(r"^\s*(cd\s+[^;&|]+(&&|;)\s*)?(((?-u:\w)+=\S*|timeout\s+[0-9]+)\s+)*"));
    static SPACES: LazyLock<Regex> = LazyLock::new(|| pattern(r"\s+"));
    let rest = PREFIX.replace(command, "");
    basename(SPACES.split(&rest).next().unwrap_or("")).to_string()
}

fn find_hit(text: &str) -> Option<(bool, String)> {
    static LSP: LazyLock<Regex> = LazyLock::new(|| pattern(r"(tsgo|tsc)\s+--lsp"));
    let text = LSP.replace_all(text, "");
    let clean = |m: regex::Match| {
        let s = m.as_str();
        let s = match s.chars().next() {
            Some(c) if !(c.is_ascii_alphanumeric() || c == '_') => &s[c.len_utf8()..],
            _ => s,
        };
        jsish::trim(s).to_string()
    };
    if let Some(m) = HEAVY.find(&text) {
        return Some((true, clean(m)));
    }
    LIGHT.find(&text).map(|m| (false, clean(m)))
}

fn script_refs(text: &str) -> Vec<String> {
    static REF: LazyLock<Regex> = LazyLock::new(|| {
        pattern(r#"(?:(?:^|[\s;&|(])(?:bash|sh|zsh)\s+|^|[;&|]\s*)("?\$(?-u:\w)+"?/)?\.?\.?/?[A-Za-z0-9_./~-]+\.(?:sh|bash)"#)
    });
    static TAIL: LazyLock<Regex> = LazyLock::new(|| pattern(r"[^\s;&|]+$"));
    REF.find_iter(text).filter_map(|m| TAIL.find(m.as_str()).map(|t| t.as_str().replace('"', ""))).collect()
}

fn long_compute_reason(input: &OffloadGuardInput, scripted: &str) -> Option<String> {
    static TIMEOUT: LazyLock<Regex> = LazyLock::new(|| pattern(r"(^|[\s;&|(])timeout\s+(-\S+\s+)*([0-9]+)([sm]?)"));
    static COMPUTE: LazyLock<Regex> =
        LazyLock::new(|| pattern(r"(?m)(^|[\s;])(import|from)\s+(cv2|numpy|torch|scipy|sklearn|onnxruntime|tensorflow|jax)([\s.,;]|$)"));
    let seconds = TIMEOUT
        .captures(&input.command)
        .map_or(0.0, |m| m[3].parse::<f64>().unwrap_or(0.0) * if &m[4] == "m" { 60.0 } else { 1.0 });
    let tool_ms = input.timeout_ms.unwrap_or(0.0);
    if tool_ms > LONG_RUN_SECONDS * 1000.0 {
        return Some(format!("timeout {} s", js::number(jsish::round(tool_ms / 1000.0))));
    }
    if seconds > LONG_RUN_SECONDS {
        return Some(format!("timeout {} s", js::number(seconds)));
    }
    if input.tool_name.as_deref() == Some("run_command") {
        return Some("in background".into());
    }
    COMPUTE.is_match(&format!("{}\n{scripted}", input.command)).then(|| "compute libraries".into())
}

fn local_only_repo(cwd: Option<&str>, config: &OffloadGuardConfig) -> bool {
    cwd.is_some_and(|cwd| cwd.split('/').any(|part| !part.is_empty() && config.local_only_repos.iter().any(|r| r == part)))
}

/// `read_script(path, base_dir)` is the text of a script, `None` when unreadable.
pub fn decide_offload(
    input: &OffloadGuardInput,
    config: &OffloadGuardConfig,
    load_per_core: f64,
    shell: &dyn ShellTextPort,
    read_script: &dyn Fn(&str, &str) -> Option<String>,
) -> OffloadVerdict {
    let offload = config.offload_command.as_str();
    if offload.is_empty() || jsish::trim(&input.command).is_empty() {
        return pass(None, None);
    }
    if config.agent_launchers.contains(&first_word(&input.command)) {
        return pass(None, None);
    }
    let exec_text = |text: &str| shell.shell_exec_text(text).unwrap_or_else(|| text.to_string());
    let executed = exec_text(&input.command);
    let mut found = find_hit(&executed);
    let mut scripted = String::new();
    let base = input.cwd.clone().unwrap_or_else(|| ".".into());
    let mut queue: Vec<String> = script_refs(&executed);
    let mut seen = HashSet::new();
    let mut depth = 0;
    while !queue.is_empty() && depth < MAX_SCRIPT_DEPTH {
        let mut next = Vec::new();
        for reference in queue {
            if !seen.insert(reference.clone()) {
                continue;
            }
            let Some(body) = read_script(&reference, &base) else { continue };
            let head: Vec<&str> = body.split('\n').take(200).collect();
            let text = exec_text(&head.join("\n"));
            scripted.push('\n');
            scripted.push_str(&text);
            if found.is_none() {
                found = find_hit(&text).map(|(heavy, hit)| (heavy, format!("{hit} (in {reference})")));
            }
            next.extend(script_refs(&text));
        }
        queue = next;
        depth += 1;
    }
    if found.is_none() {
        static INTERPRETER: LazyLock<Regex> = LazyLock::new(|| {
            pattern(r"(^|[\s;&|(/])(bun|node|deno|tsx|ts-node|python3?(\.[0-9]+)?|ruby|Rscript|julia)\s+([^-\s]|-\s|-$)")
        });
        if let Some(m) = INTERPRETER.captures(&format!("{executed}\n{scripted}")) {
            if let Some(why) = long_compute_reason(input, &scripted) {
                found = Some((true, format!("long computation: {} ({why})", &m[2])));
            }
        }
    }
    let Some((heavy, hit)) = found else { return pass(None, None) };
    let routed = Regex::new(&format!(r"(^|[\s;&|(/]){}\s+-", regex::escape(offload)));
    if routed.is_ok_and(|r| r.is_match(&input.command)) {
        return pass(Some("already routed"), None);
    }
    let over = load_per_core > config.strain_per_core;
    let ceiling = || OffloadVerdict::Block {
        reason: format!(
            "Machine over its load ceiling ({} per core, ceiling {}): {hit} does not start here, whatever the reason. Run it with `{offload} -- <command>`, or again when the load drops.",
            jsish::to_fixed(load_per_core, 1),
            js::number(config.strain_per_core),
        ),
    };
    if !heavy {
        if over {
            return ceiling();
        }
        static NICE: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?-u:\b)(nice|taskpolicy)(?-u:\b)"));
        if NICE.is_match(&executed) {
            return pass(None, None);
        }
        return pass(None, Some(format!("{hit} is a type-check or lint: it stays here, at low priority. Put `nice -n 10` in front.")));
    }
    let categories: Vec<String> = config.local_reason_categories.iter().map(|c| regex::escape(c)).collect();
    let categories = categories.join("|");
    let why = Regex::new(&format!(
        r#"OFFLOAD_WHY=("({categories}):\s*[^"]{{5,}}"|'({categories}):\s*[^']{{5,}}'|({categories}):\S{{5,}})"#
    ));
    let build = hit.contains("build");
    if input.command.contains("OFFLOAD=local") && why.is_ok_and(|r| r.is_match(&input.command)) {
        static OUTPUT: LazyLock<Regex> = LazyLock::new(|| pattern(r#"OFFLOAD_WHY=["']?output:"#));
        static SUITE: LazyLock<Regex> =
            LazyLock::new(|| pattern(r"\s*(playwright\s+test|(vitest|jest)|(pnpm|npm|yarn|bun)\s+(run\s+)?(test|e2e))"));
        if !OUTPUT.is_match(&input.command) || (build && !SUITE.is_match(&executed)) {
            return if over { ceiling() } else { pass(Some("OFFLOAD=local with a reason"), None) };
        }
    }
    if !build && local_only_repo(input.cwd.as_deref(), config) {
        return if over { ceiling() } else { pass(Some("local-only repo"), None) };
    }
    OffloadVerdict::Block {
        reason: [
            format!("Heavy work runs elsewhere, at any load: {hit}."),
            format!("Run it again as: {offload} -- <command>"),
            format!(
                "If it has to run here, put OFFLOAD=local OFFLOAD_WHY=\"<category>: <reason>\" in front. Categories, and no other: {}.",
                config.local_reason_categories.join(", ")
            ),
        ]
        .join("\n"),
    }
}

/// A parsed JSON object over the defaults; unknown or ill-typed fields are ignored.
pub fn parse_offload_guard_config(raw: &Value) -> OffloadGuardConfig {
    let mut config = OffloadGuardConfig::default();
    let strings = |v: &Value| v.as_array().and_then(|a| a.iter().map(|x| x.as_str().map(str::to_string)).collect::<Option<Vec<_>>>());
    if let Some(command) = raw["offloadCommand"].as_str() {
        config.offload_command = jsish::trim(command).to_string();
    }
    if let Some(strain) = raw["strainPerCore"].as_f64().filter(|s| *s > 0.0) {
        config.strain_per_core = strain;
    }
    if let Some(list) = strings(&raw["localOnlyRepos"]) {
        config.local_only_repos = list;
    }
    if let Some(list) = strings(&raw["localReasonCategories"]) {
        config.local_reason_categories = list;
    }
    if let Some(list) = strings(&raw["agentLaunchers"]) {
        config.agent_launchers = list;
    }
    config
}

#[cfg(test)]
mod tests {
    use super::*;

    struct AsWritten;
    impl ShellTextPort for AsWritten {
        fn shell_exec_text(&self, _: &str) -> Option<String> {
            None
        }
    }

    fn verdict(command: &str, load_per_core: f64) -> OffloadVerdict {
        let input = OffloadGuardInput { command: command.into(), ..Default::default() };
        let config = OffloadGuardConfig { offload_command: "offload".into(), ..Default::default() };
        decide_offload(&input, &config, load_per_core, &AsWritten, &|_, _| None)
    }

    /// @covers HOOKS-02
    #[test]
    fn a_whole_round_of_gates_is_held_like_a_type_check() {
        for command in ["bun run typecheck", "bun run gates:deliver", "bun run gates:fast"] {
            assert!(matches!(verdict(command, 0.5), OffloadVerdict::Pass { hint: Some(_), .. }), "{command}");
            assert!(matches!(verdict(command, 4.0), OffloadVerdict::Block { .. }), "{command}");
        }
        assert_eq!(verdict("bun run check:gates-orfani", 4.0), pass(None, None));
    }
}
