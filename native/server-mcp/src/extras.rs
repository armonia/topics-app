//! The small pure functions of `shared/` and `server/lib/` that the tools call
//! and that no other crate has ported.

use std::path::Path;

use regex::Regex;
use serde_json::Value;

use crate::js;
use crate::ports::ViewSummary;

/// `MAX_QUESTION_IMAGES` of `shared/ask-images.ts`.
const MAX_QUESTION_IMAGES: usize = 4;

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = |b: u8| (b as char).to_digit(16);
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(a), Some(b)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push((a * 16 + b) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    // Bun's `decodeURIComponent` throws on a malformed escape; here it stays as written.
    String::from_utf8_lossy(&out).into_owned()
}

/// `askImagePath`: a plain path, a `file://` URL or an `/api/media?path=` link.
pub fn ask_image_path(reference: &str) -> String {
    let raw = js::trim(reference);
    if let Some(rest) = raw.strip_prefix("file://") {
        let path = percent_decode(rest);
        let b = path.as_bytes();
        if b.len() > 3 && b[0] == b'/' && b[1].is_ascii_alphabetic() && b[2] == b':' && matches!(b[3], b'/' | b'\\') {
            return path[1..].to_string();
        }
        return path;
    }
    if let Some(at) = raw.find("/api/media?") {
        let query = &raw[at + "/api/media?".len()..];
        if let Some(value) = query.split(['&', '#']).find_map(|p| p.strip_prefix("path=")).filter(|v| !v.is_empty()) {
            return percent_decode(value);
        }
    }
    raw.to_string()
}

pub fn clean_image_ref(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).map(js::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

pub fn clean_image_refs(value: Option<&Value>) -> Vec<String> {
    let Some(list) = value.and_then(Value::as_array) else { return Vec::new() };
    list.iter().filter_map(|v| clean_image_ref(Some(v))).take(MAX_QUESTION_IMAGES).collect()
}

/// Every picture of a set of questions, question images first, no repeats.
pub fn question_image_refs(questions: &Value) -> Vec<String> {
    let mut seen: Vec<String> = Vec::new();
    let mut add = |r: Option<&str>| {
        if let Some(r) = r.filter(|r| !r.is_empty()) {
            if !seen.iter().any(|s| s == r) {
                seen.push(r.to_string());
            }
        }
    };
    for q in questions.as_array().into_iter().flatten() {
        for r in q.get("images").and_then(Value::as_array).into_iter().flatten() {
            add(r.as_str());
        }
        for o in q.get("options").and_then(Value::as_array).into_iter().flatten() {
            add(o.get("image").and_then(Value::as_str));
        }
    }
    seen
}

/// `talksAboutPictures`. The lookarounds of the JavaScript pattern are checked by hand.
pub fn talks_about_pictures(texts: &[Value]) -> bool {
    let Ok(word) = Regex::new(r"(?i)(?:foto|fotografi[ae]|schermat[ae]|screenshots?|scatt[oi]|immagin[ei]|photos?|pictures?|images?)") else { return false }; // allow-italian: the words being matched
    let Ok(ignored) = Regex::new(r"```[\s\S]*?```|`[^`]*`|\bhttps?://\S+") else { return false };
    let glued = |c: char, also: &str| c.is_alphanumeric() || c == '_' || also.contains(c);
    texts.iter().filter_map(Value::as_str).any(|text| {
        let text = ignored.replace_all(text, " ").into_owned();
        // Every start position, as a backtracking engine would try them.
        let mut from = 0;
        while let Some(found) = word.find_at(&text, from) {
            let before = text[..found.start()].chars().next_back();
            if !before.is_some_and(|c| glued(c, "./-")) {
                // Longest and shortest forms of an optional plural both count.
                let ends = [found.end(), found.end().saturating_sub(1)];
                let free = ends.iter().any(|&end| {
                    let whole = Regex::new(&format!("(?i)^(?:{})$", word.as_str().trim_start_matches("(?i)"))).ok();
                    if !whole.is_some_and(|w| w.is_match(&text[found.start()..end])) {
                        return false;
                    }
                    let mut after = text[end..].chars();
                    match after.next() {
                        None => true,
                        Some(c) if glued(c, "/-") => false,
                        Some('.') => !after.next().is_some_and(|c| c.is_ascii_alphanumeric() || c == '_'),
                        Some(_) => true,
                    }
                });
                if free {
                    return true;
                }
            }
            from = found.start() + text[found.start()..].chars().next().map_or(1, char::len_utf8);
        }
        false
    })
}

/// `viewSummary` of `shared/views.ts`.
pub fn view_summary(spec: &Value) -> Option<ViewSummary> {
    let (kind, list, unit) = match spec.get("view").and_then(Value::as_str) {
        Some("compare") => ("compare", "options", "options"),
        Some("table") => ("table", "rows", "rows"),
        _ => ("timeline", "steps", "steps"),
    };
    let count = spec.get(list)?.as_array()?.len() as u64;
    Some(ViewSummary { kind: kind.to_string(), count, unit: unit.to_string() })
}

/// `VIEW_ID_RE`.
pub fn is_view_id(id: &str) -> bool {
    id.len() == 16 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// `reachableFromNetwork` of `shared/background-work.ts`.
pub fn reachable_from_network(host: &str) -> bool {
    let host = host.strip_prefix('[').unwrap_or(host);
    let host = host.strip_suffix(']').unwrap_or(host);
    let mapped = host.strip_prefix("::ffff:").unwrap_or(host);
    let b = host.as_bytes();
    let link_local = b.len() > 4 && b[..2].eq_ignore_ascii_case(b"fe") && matches!(b[2].to_ascii_lowercase(), b'8' | b'9' | b'a' | b'b') && b[3].is_ascii_hexdigit() && b[4] == b':';
    !(host == "::1" || host == "localhost" || mapped.starts_with("127.") || link_local)
}

/// `listenUrl`: the loopback when it listens everywhere.
pub fn listen_url(host: &str, port: u32) -> String {
    let host = if matches!(host, "0.0.0.0" | "*" | "[::]" | "::") { "127.0.0.1" } else { host };
    format!("http://{host}:{port}/")
}

/// `archivedSentence(comments)` of `shared/card-merge-note.ts`.
pub fn archived_sentence(comments: Option<&Value>) -> String {
    let pattern = Regex::new(r"^Fusa nella card ([0-9a-f-]{8}), «([\s\S]*)»\.$").ok(); // allow-italian: the note the server writes
    let into = comments.and_then(Value::as_array).into_iter().flatten().rev().find_map(|c| {
        if c.get("kind").and_then(Value::as_str) != Some("review-note") {
            return None;
        }
        let content = c.get("content").and_then(Value::as_str).unwrap_or("");
        pattern.as_ref()?.captures(content).map(|m| (m[1].to_string(), m[2].to_string()))
    });
    match into {
        Some((id, title)) => format!("archived, merged into card {id} «{title}»"),
        None => "archived".into(),
    }
}

const PROFILE_SUMMARY_MAX: usize = 120;

/// The `key: value` lines of a leading `---` block.
fn front_matter(text: &str) -> Option<Vec<(String, String)>> {
    let block = Regex::new(r"^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)").ok()?.captures(text)?.get(1)?.as_str().to_string();
    let line = Regex::new(r"^([A-Za-z][\w-]*)\s*:\s*(.*)$").ok()?;
    let quoted = |v: &str| {
        let v = js::trim(v);
        let bare = v.strip_prefix('"').and_then(|v| v.strip_suffix('"')).or_else(|| v.strip_prefix('\'').and_then(|v| v.strip_suffix('\'')));
        bare.unwrap_or(v).to_string()
    };
    Some(block.lines().filter_map(|l| line.captures(l).map(|m| (m[1].to_string(), quoted(&m[2])))).collect())
}

fn profiles_in(dir: &Path, out: &mut std::collections::BTreeMap<String, String>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut names: Vec<String> = entries.filter_map(|e| e.ok()?.file_name().into_string().ok()).filter(|n| n.ends_with(".md")).collect();
    names.sort();
    for file in names {
        let Ok(text) = std::fs::read(dir.join(&file)).map(|b| String::from_utf8_lossy(&b).into_owned()) else { continue };
        let Some(fm) = front_matter(&text) else { continue };
        let get = |k: &str| fm.iter().rev().find(|(key, _)| key == k).map(|(_, v)| v.clone()).unwrap_or_default();
        let name = Some(get("name")).filter(|n| !n.is_empty()).unwrap_or_else(|| file.trim_end_matches(".md").to_string());
        let name = js::trim(&name).to_string();
        if !name.is_empty() {
            out.insert(name, get("description"));
        }
    }
}

fn summary(description: &str) -> String {
    let flat = description.split_whitespace().collect::<Vec<_>>().join(" ");
    let sentence = Regex::new(r"^(.+?[.!?])(\s|$)").ok().and_then(|r| r.captures(&flat).map(|m| m[1].to_string())).unwrap_or(flat);
    if sentence.encode_utf16().count() > PROFILE_SUMMARY_MAX {
        let cut: String = sentence.chars().take(PROFILE_SUMMARY_MAX - 1).collect();
        format!("{cut}…")
    } else {
        sentence
    }
}

/// `agentTypeDescription(readAgentProfiles({ home, cwd }))` of `server/lib/agent-profiles.ts`.
pub fn agent_type_description(home: &Path, cwd: Option<&Path>) -> String {
    let mut profiles = std::collections::BTreeMap::new();
    profiles_in(&home.join(".claude").join("agents"), &mut profiles);
    if let Some(cwd) = cwd {
        profiles_in(&cwd.join(".claude").join("agents"), &mut profiles);
    }
    let head = "Optional profile to start the sub-agent from: its system prompt, tools, model and effort, read from ~/.claude/agents and the project's .claude/agents.";
    if profiles.is_empty() {
        return format!("{head} None is installed on this machine.");
    }
    // Case-insensitive first, as `localeCompare` orders names.
    let mut list: Vec<(&String, &String)> = profiles.iter().collect();
    list.sort_by_key(|(name, _)| (name.to_lowercase(), (*name).clone()));
    let lines: Vec<String> = list
        .iter()
        .map(|(name, description)| {
            let s = summary(description);
            format!("- {name}: {}", if s.is_empty() { "(no description)".into() } else { s })
        })
        .collect();
    format!("{head} Available:\n{}", lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn pictures_are_told_from_paths() {
        let talks = |t: &str| talks_about_pictures(&[json!(t)]);
        assert!(talks("Which photo is best?"));
        assert!(talks("le foto."));
        assert!(!talks("see img/photo.png"));
        assert!(!talks("`photo` of the code"));
        assert!(!talks("http://x.test/photos here"));
        assert!(!talks("photoshop only"));
    }

    #[test]
    fn a_reference_becomes_its_file() {
        assert_eq!(ask_image_path("file:///tmp/a%20b.png"), "/tmp/a b.png");
        assert_eq!(ask_image_path("http://x/api/media?t=1&path=%2Ftmp%2Fa.png#x"), "/tmp/a.png");
        assert_eq!(ask_image_path(" /plain.png "), "/plain.png");
    }

    #[test]
    fn the_loopback_is_not_the_network() {
        for host in ["127.0.0.1", "::1", "[fe80:1::1]", "::ffff:127.0.0.1", "localhost"] {
            assert!(!reachable_from_network(host), "{host}");
        }
        assert!(reachable_from_network("0.0.0.0"));
        assert_eq!(listen_url("*", 80), "http://127.0.0.1:80/");
    }
}
