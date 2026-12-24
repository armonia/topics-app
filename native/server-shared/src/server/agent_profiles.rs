//! `server/lib/agent-profiles.ts`: the sub-agent profiles `spawn_agent` can
//! name, read from the frontmatter of the files the Claude CLI loads.

use std::sync::LazyLock;

use regex::Regex;
use unicode_normalization::char::is_combining_mark;
use unicode_normalization::UnicodeNormalization;

use crate::server::data_dir::node_join;
use crate::services::app_settings::{js_space, js_trim};

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct AgentProfile {
    pub name: String,
    pub description: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    /// `user` or `project`.
    pub source: String,
    pub path: String,
    /// `None` when the profile does not restrict its tools.
    pub tools: Option<Vec<String>>,
}

static FRONT: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"\A---\r?\n((?s:.)*?)\r?\n---(?:\r?\n|\z)").ok());
static KEY: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"\A[A-Za-z][0-9A-Za-z_-]*").ok());

/// What follows the frontmatter: the child's system prompt.
pub fn profile_instructions(path: &str) -> Option<String> {
    let text = String::from_utf8_lossy(&std::fs::read(path).ok()?).into_owned();
    let start = FRONT.as_ref()?.find(&text).map_or(0, |m| m.end());
    let body = js_trim(&text[start..]);
    (!body.is_empty()).then(|| body.to_string())
}

/// The longest summary one profile gets in the tool description, in UTF-16 units.
pub const PROFILE_SUMMARY_MAX: usize = 120;

fn line_end(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// `^(['"])(.*)\1$` replaced by what is inside.
fn unquote(v: &str) -> &str {
    for quote in ['"', '\''] {
        if let Some(inner) = v.strip_prefix(quote).and_then(|v| v.strip_suffix(quote)) {
            if !inner.contains(line_end) {
                return inner;
            }
        }
    }
    v
}

/// The `key: value` lines of a leading `---` block; `None` without one.
pub fn parse_front_matter(text: &str) -> Option<Vec<(String, String)>> {
    let block = FRONT.as_ref()?.captures(text)?.get(1)?.as_str();
    let mut out: Vec<(String, String)> = Vec::new();
    for line in block.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let Some(key) = KEY.as_ref()?.find(line) else { continue };
        let Some(rest) = line[key.end()..].trim_start_matches(js_space).strip_prefix(':') else { continue };
        let rest = rest.trim_start_matches(js_space);
        if rest.contains(line_end) {
            continue;
        }
        let value = unquote(js_trim(rest)).to_string();
        match out.iter_mut().find(|(k, _)| k == key.as_str()) {
            Some(entry) => entry.1 = value,
            None => out.push((key.as_str().to_string(), value)),
        }
    }
    Some(out)
}

/// The order of `Array.prototype.sort` on strings: by UTF-16 code units.
pub(crate) fn utf16_order(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// The order of `localeCompare` for names: punctuation, digits, letters; then
/// accents; lowercase before capitals.
pub(crate) fn locale_key(name: &str) -> (Vec<u32>, Vec<char>, Vec<bool>) {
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
    (
        name.nfd().filter(|c| !is_combining_mark(*c)).map(weight).collect(),
        name.nfd().filter(|c| is_combining_mark(*c)).collect(),
        name.chars().map(char::is_uppercase).collect(),
    )
}

fn profiles_in(dir: &str, source: &str) -> Vec<AgentProfile> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut names: Vec<String> =
        entries.filter_map(|e| Some(e.ok()?.file_name().to_string_lossy().into_owned())).filter(|n| n.ends_with(".md")).collect();
    names.sort_by(|a, b| utf16_order(a, b));
    let mut out = Vec::new();
    for file in names {
        let path = node_join(&[dir, &file]);
        let Ok(bytes) = std::fs::read(&path) else { continue };
        let Some(fm) = parse_front_matter(&String::from_utf8_lossy(&bytes)) else { continue };
        let get = |key: &str| fm.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str());
        let set = |key: &str| get(key).filter(|v| !v.is_empty());
        let name = js_trim(set("name").unwrap_or(&file[..file.len() - ".md".len()])).to_string();
        if name.is_empty() {
            continue;
        }
        let tools = set("tools").map(|t| {
            let t = t.strip_prefix('[').unwrap_or(t);
            let t = t.strip_suffix(']').unwrap_or(t);
            t.split(',').map(|x| unquote(js_trim(x)).to_string()).filter(|x| !x.is_empty()).collect()
        });
        out.push(AgentProfile {
            name,
            description: get("description").unwrap_or("").to_string(),
            model: set("model").map(str::to_string),
            effort: set("effort").map(str::to_string),
            source: source.to_string(),
            path,
            tools,
        });
    }
    out
}

/// Every profile visible from `cwd`, one per name, in the order first seen; the
/// project's file wins over the user's.
pub fn read_agent_profiles(home: &str, cwd: Option<&str>) -> Vec<AgentProfile> {
    let mut by_name: Vec<AgentProfile> = Vec::new();
    let mut found = profiles_in(&node_join(&[home, ".claude", "agents"]), "user");
    if let Some(cwd) = cwd.filter(|c| !c.is_empty()) {
        found.extend(profiles_in(&node_join(&[cwd, ".claude", "agents"]), "project"));
    }
    for profile in found {
        match by_name.iter_mut().find(|p| p.name == profile.name) {
            Some(entry) => *entry = profile,
            None => by_name.push(profile),
        }
    }
    by_name
}

/// The first sentence of a description, cut to [`PROFILE_SUMMARY_MAX`].
pub fn profile_summary(description: &str) -> String {
    let flat = description.split(js_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    let mut sentence = flat.as_str();
    // `^(.+?[.!?])(\s|$)`: the first stop, past the first character, at a word end.
    for (at, c) in flat.char_indices().skip(1) {
        if matches!(c, '.' | '!' | '?') && flat[at + 1..].chars().next().is_none_or(|n| n == ' ') {
            sentence = &flat[..=at];
            break;
        }
    }
    let units: Vec<u16> = sentence.encode_utf16().collect();
    if units.len() > PROFILE_SUMMARY_MAX {
        format!("{}…", String::from_utf16_lossy(&units[..PROFILE_SUMMARY_MAX - 1]))
    } else {
        sentence.to_string()
    }
}

/// The description of the `agent_type` parameter.
pub fn agent_type_description(profiles: &[AgentProfile]) -> String {
    let head = "Optional profile to start the sub-agent from: its system prompt, tools, model and effort, read from ~/.claude/agents and the project's .claude/agents.";
    if profiles.is_empty() {
        return format!("{head} None is installed on this machine.");
    }
    let mut sorted: Vec<&AgentProfile> = profiles.iter().collect();
    sorted.sort_by_cached_key(|p| locale_key(&p.name));
    let lines: Vec<String> = sorted
        .iter()
        .map(|p| {
            let summary = profile_summary(&p.description);
            format!("- {}: {}", p.name, if summary.is_empty() { "(no description)" } else { &summary })
        })
        .collect();
    format!("{head} Available:\n{}", lines.join("\n"))
}
