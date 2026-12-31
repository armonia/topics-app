//! The small pure functions of `shared/` and `server/lib/` that the tools call
//! and that no other crate has ported.

use std::path::Path;

use regex::Regex;
use serde_json::Value;
use topics_server_shared::shared::background_work::{self, ListenAddress};
use topics_server_shared::shared::{ask_images, views};

use crate::js;
use crate::ports::ViewSummary;

/// `askImagePath`: a plain path, a `file://` URL or an `/api/media?path=` link.
pub fn ask_image_path(reference: &str) -> String {
    // Bun's `decodeURIComponent` throws on a malformed escape; here it stays as written.
    ask_images::ask_image_path(reference).unwrap_or_else(|_| js::trim(reference).to_string())
}

pub fn clean_image_ref(value: Option<&Value>) -> Option<String> {
    value.and_then(ask_images::clean_image_ref)
}

pub fn clean_image_refs(value: Option<&Value>) -> Vec<String> {
    value.map(ask_images::clean_image_refs).unwrap_or_default()
}

/// Every picture of a set of questions, question images first, no repeats.
pub fn question_image_refs(questions: &Value) -> Vec<String> {
    ask_images::question_image_refs(questions.as_array().map_or(&[], Vec::as_slice))
}

/// `talksAboutPictures`. The lookarounds of the JavaScript pattern are checked by hand.
pub fn talks_about_pictures(texts: &[Value]) -> bool {
    ask_images::talks_about_pictures(texts)
}

/// `viewSummary` of `shared/views.ts`.
pub fn view_summary(spec: &Value) -> Option<ViewSummary> {
    let summary = views::view_summary(spec);
    let count = summary["count"].as_u64()?;
    let text = |key: &str| summary[key].as_str().unwrap_or_default().to_string();
    Some(ViewSummary { kind: text("kind"), count, unit: text("unit") })
}

/// `VIEW_ID_RE`.
pub use topics_server_shared::shared::views::is_view_id;

/// `reachableFromNetwork` of `shared/background-work.ts`.
pub fn reachable_from_network(host: &str) -> bool {
    background_work::reachable_from_network(&ListenAddress { host: host.to_string(), port: 0.0 })
}

/// `listenUrl`: the loopback when it listens everywhere.
pub fn listen_url(host: &str, port: u32) -> String {
    background_work::listen_url(&ListenAddress { host: host.to_string(), port: f64::from(port) })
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

use topics_server_shared::server::agent_profiles::PROFILE_SUMMARY_MAX;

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
