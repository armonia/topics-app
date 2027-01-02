//! Which shell commands weigh on the machine (`server/lib/heavy-command.ts`).

use std::sync::LazyLock;

use regex::Regex;

use crate::js_compat::{fixed, utf16_prefix, SPACE, WORD};

// The turn host's file: one Rust text for the rule.
#[path = "../../../turn-host/src/command_text.rs"]
mod command_text;

static HEAVY: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    let s = format!("[{SPACE}]");
    let end = format!(r"([{SPACE};&|)`]|$)");
    let pkg = format!(r"(pnpm|npm|yarn|bun){s}+(run{s}+)?");
    let word_start = format!(r"(^|[^{WORD}\-])");
    [
        format!("playwright{s}+test"),
        format!("cypress{s}+run"),
        format!(r"{pkg}(test|e2e|build|typecheck|type-check|lint|knip|check:deadcode(-prod)?)([:{SPACE};&|)`]|$)"),
        format!(r"cargo({s}+\+[^{SPACE}]+)?{s}+(tauri{s}+)?(test|nextest|build|check|clippy|run|bench|install)"),
        format!("go{s}+test"),
        format!("{word_start}(astro|vite|next|nuxt){s}+build{end}"),
        format!(r#"(^|[{SPACE};&|('"])bun{s}+test({s}|$|['"])"#),
        format!(r"chromium\.launch|playwright{s}+(install|codegen)|(^|[{SPACE};&|(])(chromium|chrome|google-chrome)(-browser)?{s}+--headless"),
        format!(r#"(^|[{SPACE};&|('"])(colima|limactl|podman{s}+machine){s}+start"#),
        format!(r#"(^|[^{WORD}\-])next{s}+dev({s}|[;&|)`'"]|$)"#),
    ]
    .iter()
    .map(|p| fixed(p))
    .collect()
});

/// The turn host's text of the launch patterns, with JavaScript's `\s` spelled out.
fn spelled(pattern: &str) -> Regex {
    fixed(&pattern.replace(r"\s", &format!("[{SPACE}]")))
}

static LAUNCHED: LazyLock<Vec<Regex>> = LazyLock::new(|| command_text::launch_patterns().launched.iter().map(|p| spelled(p)).collect());
static SENDS_A_REPLY: LazyLock<Regex> = LazyLock::new(|| spelled(&command_text::launch_patterns().sends_a_reply));
static BOOTS_SIMULATOR: LazyLock<Regex> = LazyLock::new(|| spelled(&command_text::launch_patterns().boots_simulator));
static LANGUAGE_SERVER: LazyLock<Regex> = LazyLock::new(|| fixed(&format!("(tsgo|tsc)[{SPACE}]+--lsp")));
static SPACES: LazyLock<Regex> = LazyLock::new(|| fixed(&format!("[{SPACE}]+")));

pub fn is_heavy_command(command: &str) -> bool {
    let data_free = command_text::without_quoted_data(command);
    let text = LANGUAGE_SERVER.replace_all(&data_free, "");
    !SENDS_A_REPLY.is_match(&text) && HEAVY.iter().chain(LAUNCHED.iter()).chain([&*BOOTS_SIMULATOR]).any(|re| re.is_match(&text))
}

/// The device a command boots, `None` when it boots no simulator.
pub fn simulator_boot_target(command: &str) -> Option<String> {
    BOOTS_SIMULATOR.is_match(&command_text::without_quoted_data(command)).then(|| command_text::booted_device(command))
}

pub fn heavy_label(command: &str) -> String {
    // `trim` removes the same characters as `\s`, all turned into spaces here.
    let flat = SPACES.replace_all(command, " ");
    let flat = flat.trim_matches(' ');
    // A simulator boot names its device first, where the broker reads it.
    match simulator_boot_target(command) {
        Some(device) => utf16_prefix(&format!("simctl boot \"{device}\": {flat}"), 80),
        None => utf16_prefix(flat, 80),
    }
}
