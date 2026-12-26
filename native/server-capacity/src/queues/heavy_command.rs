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
        format!("{word_start}(vitest|jest){end}"),
        format!("cypress{s}+run"),
        format!(r"{pkg}(test|e2e|build|typecheck|type-check|lint|knip|check:deadcode(-prod)?)([:{SPACE};&|)`]|$)"),
        format!(r"(^|[{SPACE};&|(])spec-flow{s}"),
        "pytest".to_string(),
        format!(r"cargo({s}+\+[^{SPACE}]+)?{s}+(tauri{s}+)?(test|nextest|build|check|clippy|run|bench|install)"),
        format!("go{s}+test"),
        format!("{word_start}(astro|vite|next|nuxt){s}+build{end}"),
        format!(r"(^|[^{WORD}.\-])(tsc|tsgo|eslint|knip|ffmpeg){end}"),
        format!(r#"(^|[{SPACE};&|('"])bun{s}+test({s}|$|['"])"#),
        format!(r"chromium\.launch|playwright{s}+(install|codegen)|(^|[{SPACE};&|(])(chromium|chrome|google-chrome)(-browser)?{s}+--headless"),
        format!(r#"(^|[{SPACE};&|('"])(colima|limactl|podman{s}+machine){s}+start"#),
        format!(r#"(^|[^{WORD}\-])next{s}+dev({s}|[;&|)`'"]|$)"#),
    ]
    .iter()
    .map(|p| fixed(p))
    .collect()
});

static LANGUAGE_SERVER: LazyLock<Regex> = LazyLock::new(|| fixed(&format!("(tsgo|tsc)[{SPACE}]+--lsp")));
static SPACES: LazyLock<Regex> = LazyLock::new(|| fixed(&format!("[{SPACE}]+")));

pub fn is_heavy_command(command: &str) -> bool {
    let data_free = command_text::without_quoted_data(command);
    let text = LANGUAGE_SERVER.replace_all(&data_free, "");
    HEAVY.iter().any(|re| re.is_match(&text))
}

pub fn heavy_label(command: &str) -> String {
    // `trim` removes the same characters as `\s`, all turned into spaces here.
    utf16_prefix(SPACES.replace_all(command, " ").trim_matches(' '), 80)
}
