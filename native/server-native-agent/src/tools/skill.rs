//! The `skill` tool: `loadSkill` of `tools.ts` and `readSlashCommandSource` of
//! `lib/slash-command-source.ts`, with its gate on names and folders.

use std::path::{Path, PathBuf};

use super::js;
use crate::api::ToolResult;

const MAX_SOURCE_UNITS: usize = 256 * 1024;
const MAX_BODY_CHARS: f64 = 60_000.0;

/// Letters, digits, `-`, `_`, `:`; anything else could walk out of the folders.
fn is_valid_name(name: &str) -> bool {
    name.len() <= 128
        && name.starts_with(|c: char| c.is_ascii_alphabetic())
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | ':' | '-'))
}

fn command_dirs(home: &Path, cwd: &Path) -> [PathBuf; 2] {
    [home.join(".claude/commands"), cwd.join(".claude/commands")]
}

fn skill_dirs(home: &Path) -> Vec<PathBuf> {
    let hub = home.join(".agents/skills");
    if hub.exists() {
        return vec![hub];
    }
    vec![home.join(".claude/skills"), home.join("jarvis/skills-marketplace/skills")]
}

fn contained(file: &Path, roots: &[PathBuf]) -> bool {
    let Ok(real) = std::fs::canonicalize(file) else { return false };
    roots.iter().any(|root| std::fs::canonicalize(root).is_ok_and(|root| real.starts_with(root)))
}

/// A skill folder linked out of the hub is still a skill, if the real file is
/// its own `SKILL.md` in a folder of the same name.
fn linked_skill(file: &Path, name: &str) -> bool {
    let Ok(real) = std::fs::canonicalize(file) else { return false };
    real.file_name().is_some_and(|f| f == "SKILL.md") && real.parent().and_then(Path::file_name).is_some_and(|d| d == name)
}

/// The body of the skill named `name`; a command with that name wins and it reads as unknown.
fn skill_body(name: &str, home: &Path, cwd: &Path) -> Option<String> {
    if !is_valid_name(name) {
        return None;
    }
    let commands = command_dirs(home, cwd);
    let skills = skill_dirs(home);
    let candidates = commands
        .iter()
        .map(|dir| (dir.join(format!("{name}.md")), false))
        .chain(skills.iter().map(|dir| (dir.join(name).join("SKILL.md"), true)));
    for (file, is_skill) in candidates {
        let file = topics_server_core::paths::resolve(file);
        if !file.exists() {
            continue;
        }
        let roots: &[PathBuf] = if is_skill { &skills } else { &commands };
        if !contained(&file, roots) && !(is_skill && linked_skill(&file, name)) {
            continue;
        }
        let Ok(bytes) = std::fs::read(&file) else { continue };
        if !is_skill {
            return None;
        }
        let units: Vec<u16> = String::from_utf8_lossy(&bytes).encode_utf16().take(MAX_SOURCE_UNITS).collect();
        return Some(String::from_utf16_lossy(&units));
    }
    None
}

/// `loadSkill`. `shown` is the name as the refusal repeats it.
pub(super) fn load(name: &str, shown: &str, home: Option<&str>, cwd: Option<&str>) -> ToolResult {
    let home = home.map_or_else(super::home_dir, PathBuf::from);
    let cwd = cwd.map_or_else(|| std::env::current_dir().unwrap_or_default(), PathBuf::from);
    match skill_body(name, &home, &cwd) {
        Some(body) => ToolResult::ok(js::truncate(&body, MAX_BODY_CHARS)),
        None => ToolResult::error(format!("skill sconosciuta: {shown}. Usa solo i nomi elencati nel prompt di sistema.")), // allow-italian: text the model reads
    }
}
