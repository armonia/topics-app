//! What the "/" menu of a chat lists besides Topics' own commands
//! (`server/lib/slash-command-menu.ts`).

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Value};

use crate::command_routing::{js_trim, utf16_head};
use crate::ports::{truthy, EngineList, SlashHost};

/// The CLI's own and bundled names (`shared/claude-cli-commands.json`).
static CLI_OWN: LazyLock<HashSet<String>> = LazyLock::new(|| {
    let table: Value = serde_json::from_str(include_str!("../../../shared/claude-cli-commands.json")).unwrap_or_default();
    table["headless"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect()
});

static FRONT_MATTER: LazyLock<Option<Regex>> = LazyLock::new(|| {
    let space = r"[\t\n\x0B\x0C\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]";
    Regex::new(&format!(r"(?i)\A---(?s:.)*?\n{space}*description:{space}*([^\n\r\x{{2028}}\x{{2029}}]+?){space}*(?:\n|\z)")).ok()
});

/// The first description line of a command or skill file, as the menu shows it.
pub fn describe_slash_file(file: &Path) -> String {
    let Ok(bytes) = std::fs::read(file) else { return String::new() };
    let text = String::from_utf8_lossy(&bytes);
    if let Some(found) = FRONT_MATTER.as_ref().and_then(|re| re.captures(&text)).and_then(|c| c.get(1)) {
        let mut value = found.as_str();
        value = value.strip_prefix(['"', '\'']).unwrap_or(value);
        value = value.strip_suffix(['"', '\'']).unwrap_or(value);
        return utf16_head(value, 100).to_string();
    }
    text.split('\n')
        .map(js_trim)
        .find(|line| !line.is_empty() && *line != "---" && !line.starts_with('#'))
        .map(|line| utf16_head(line, 100).to_string())
        .unwrap_or_default()
}

#[derive(Debug, Clone, Default)]
pub struct SlashMenuQuery {
    /// The engine the topic declares, or `None` without a topic.
    pub provider: Option<String>,
    pub session_key: Option<String>,
    pub project_path: Option<String>,
    /// The folder the project's commands are read from.
    pub cwd: String,
    pub home: String,
}

fn entry(name: &str, description: &str, kind: &str, group: &str) -> Value {
    json!({ "name": name, "description": description, "kind": kind, "group": group })
}

/// Root collation of `localeCompare`: punctuation, digits, letters; then accents; capitals last.
fn name_key(name: &str) -> (Vec<u32>, Vec<bool>) {
    const PUNCT: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    const LETTER: u32 = 0x0100_0000;
    let weight = |c: char| {
        if c.is_ascii_alphabetic() {
            LETTER + u32::from(c.to_ascii_lowercase())
        } else if c.is_ascii_digit() {
            0x1000 + u32::from(c)
        } else if let Some(at) = PUNCT.find(c) {
            0x100 + at as u32
        } else if c.is_whitespace() {
            u32::from(c) & 0xff
        } else {
            LETTER + u32::from(c.to_lowercase().next().unwrap_or(c))
        }
    };
    (name.chars().map(weight).collect(), name.chars().map(char::is_uppercase).collect())
}

fn sort_by_name(mut list: Vec<Value>) -> Vec<Value> {
    list.sort_by_cached_key(|e| name_key(e["name"].as_str().unwrap_or_default()));
    list
}

pub fn slash_menu_entries(q: &SlashMenuQuery, host: &impl SlashHost) -> Vec<Value> {
    let disk = || -> Vec<Value> {
        host.command_files(&q.home, &q.cwd)
            .into_iter()
            .map(|f| entry(&f.name, &describe_slash_file(Path::new(&f.file)), &f.kind, "skills"))
            .collect()
    };
    // No topic (a draft before its first send): the folders.
    let Some(provider) = q.provider.as_deref().filter(|p| !p.is_empty()) else { return sort_by_name(disk()) };

    if provider == "topics" {
        return host.native_skills(&q.home, &q.cwd).into_iter().map(|(name, description)| entry(&name, utf16_head(&description, 100), "skill", "skills")).collect();
    }

    let found: Option<EngineList> = host.engine_commands(q.session_key.as_deref(), provider, q.project_path.as_deref());
    let borrowed_elsewhere = found.as_ref().is_some_and(|f| f.from == "engine");
    let said = found.map(|f| f.commands);

    let name_of = |c: &Value| c["name"].as_str().unwrap_or_default().to_string();
    let description_of = |c: &Value| utf16_head(c["description"].as_str().unwrap_or_default(), 100).to_string();
    let from_engine = |c: &Value, group: &str| {
        let mut out = entry(&name_of(c), &description_of(c), if group == "engine" { "command" } else { "skill" }, group);
        if let Some(hint) = c.get("argumentHint").filter(|h| truthy(h)) {
            out["argumentHint"] = hint.clone();
        }
        out
    };

    if provider == "claude-code" {
        let mut skills = disk();
        let Some(said) = said else { return sort_by_name(skills) };
        // `builtin` is known once `commands_changed` has spoken; before, the measured list.
        let marks_own = said.iter().any(|c| c.get("builtin").is_some());
        let is_own = |c: &Value| if marks_own { c["builtin"] == Value::Bool(true) } else { CLI_OWN.contains(&name_of(c)) };
        let engine: Vec<Value> = said.iter().filter(|c| is_own(c)).map(|c| from_engine(c, "engine")).collect();
        let on_disk: HashSet<String> = skills.iter().map(name_of).collect();
        let off = host.disabled_skills(&q.home, &q.cwd);
        // A list borrowed from another project gives only the CLI's own names.
        let extra: Vec<Value> = if borrowed_elsewhere {
            Vec::new()
        } else {
            said.iter()
                .filter(|c| !is_own(c) && !on_disk.contains(&name_of(c)) && !off.contains(&name_of(c)))
                .map(|c| from_engine(c, "skills"))
                .collect()
        };
        // A disk entry without a description takes the CLI's.
        let described: HashMap<String, &Value> = said.iter().map(|c| (name_of(c), c)).collect();
        for skill in &mut skills {
            if skill["description"] == "" {
                let text = described.get(&name_of(skill)).map(|c| description_of(c)).unwrap_or_default();
                skill["description"] = text.into();
            }
        }
        skills.extend(extra);
        let mut out = sort_by_name(engine);
        out.extend(sort_by_name(skills));
        return out;
    }

    // An ACP agent's announced commands, only this chat's or this project's.
    match said {
        Some(said) if !borrowed_elsewhere => sort_by_name(said.iter().map(|c| from_engine(c, "engine")).collect()),
        _ => Vec::new(),
    }
}
