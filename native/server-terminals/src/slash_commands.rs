//! The commands and skills on disk (`server/lib/slash-command-source.ts`).

use std::collections::HashSet;
use std::path::Path;

use serde_json::{json, Value};

use crate::environment::{join, read_json, settings_files, truncate};

/// The hub the CLIs share, or the two folders of a machine without it.
fn skill_dirs(home: &str) -> Vec<String> {
    let hub = join(home, &[".agents", "skills"]);
    if Path::new(&hub).exists() {
        return vec![hub];
    }
    vec![join(home, &[".claude", "skills"]), join(home, &["jarvis", "skills-marketplace", "skills"])]
}

/// `skillOverrides: { name: "off" }` of the three settings files, later ones winning.
fn disabled(home: &str, cwd: &str) -> Option<HashSet<String>> {
    let mut off = HashSet::new();
    for (path, _) in settings_files(home, cwd) {
        let Some(settings) = read_json(Path::new(&path)).ok()? else { continue };
        match &settings["skillOverrides"] {
            Value::Object(overrides) => {
                for (name, value) in overrides {
                    if value == "off" {
                        off.insert(name.clone());
                    } else {
                        off.remove(name);
                    }
                }
            }
            // `Object.assign` of an array or a string: not worth imitating.
            Value::Array(_) | Value::String(_) => return None,
            _ => {}
        }
    }
    Some(off)
}

/// `readdirSync`, in the order the system gives. A missing folder is empty.
fn names(dir: &str) -> Option<Vec<String>> {
    let Ok(read) = std::fs::read_dir(dir) else { return Some(Vec::new()) };
    read.map(|entry| entry.ok()?.file_name().into_string().ok()).collect()
}

/// `\s` of JavaScript.
fn space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

fn line_end(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// `/^description:\s*(.+)$/m`, then trimmed and one quote off each end.
fn description(head: &str) -> Option<String> {
    let starts = std::iter::once(0).chain(head.char_indices().filter(|(_, c)| line_end(*c)).map(|(i, c)| i + c.len_utf8()));
    for start in starts {
        let Some(rest) = head[start..].strip_prefix("description:") else { continue };
        let value = rest.trim_start_matches(space);
        if value.is_empty() {
            // The pattern backtracks onto the spaces themselves, which trim to nothing.
            if rest.chars().any(|c| !line_end(c)) {
                return Some(String::new());
            }
            continue;
        }
        let line = value.split(line_end).next().unwrap_or("").trim_matches(space);
        let line = line.strip_prefix(['"', '\'']).unwrap_or(line);
        return Some(line.strip_suffix(['"', '\'']).unwrap_or(line).to_string());
    }
    None
}

/// The `description` field of one command: `null` when the file says none.
fn described(file: &str) -> Option<Value> {
    let Ok(bytes) = std::fs::read(file) else { return Some(Value::Null) };
    let text = String::from_utf8_lossy(&bytes);
    let head: Vec<u16> = text.encode_utf16().take(4096).collect();
    match description(&String::from_utf16_lossy(&head)) {
        Some(found) => Some(json!(truncate(&found)?)),
        None => Some(Value::Null),
    }
}

/// Commands before skills, the first of a name wins, at most `limit`.
pub(crate) fn list(home: &str, cwd: &str, limit: usize) -> Option<Vec<Value>> {
    let mut found: Vec<(String, &str, String)> = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |name: &str, kind: &'static str, file: String| {
        if !name.is_empty() && seen.insert(name.to_string()) {
            found.push((name.to_string(), kind, file));
        }
    };
    for dir in [join(home, &[".claude", "commands"]), join(cwd, &[".claude", "commands"])] {
        for file in names(&dir)? {
            if let Some(name) = file.strip_suffix(".md") {
                add(name, "command", join(&dir, &[&file]));
            }
        }
    }
    let off = disabled(home, cwd)?;
    for dir in skill_dirs(home) {
        for skill in names(&dir)? {
            let file = join(&dir, &[&skill, "SKILL.md"]);
            if Path::new(&file).exists() && !off.contains(&skill) {
                add(&skill, "skill", file);
            }
        }
    }
    found
        .into_iter()
        .take(limit)
        .map(|(name, kind, file)| {
            let description = described(&file)?;
            Some(json!({ "name": name, "kind": kind, "file": file, "description": description }))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::description;

    #[test]
    fn the_description_of_a_front_matter() {
        assert_eq!(description("---\nname: x\ndescription: 'A b'\r\n"), Some("A b".into()));
        assert_eq!(description("description:\n  on the next line\n"), Some("on the next line".into()));
        assert_eq!(description("description:  "), Some(String::new()));
        assert_eq!(description("description:\n"), None);
        assert_eq!(description(" description: indented"), None);
    }
}
