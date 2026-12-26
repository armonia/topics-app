//! `shared/tab-link.ts`: the one grammar of the permalinks to the tabs,
//! `/tab/<kind>/<key...>`. A segment is either a safe token or `~` plus
//! unpadded base64url, so it never holds a `.` or a `/`. `buildTabLink` is
//! called by the client alone.

use url::form_urlencoded;

use serde::{Deserialize, Serialize};

use crate::ports::TaskSlug;
use crate::shared::views_util::{decode_uri_component, js_trim};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TabTarget {
    /// `chat`, `terminal`, `browser`, `project`, `file`, `diff`, `panel`, `task`.
    pub kind: String,
    /// The primary key of the subject.
    pub key: String,
    /// The project that hosts the tab: required by `file` and `diff`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_path: Option<String>,
    /// The task that owns a browser pane.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
}

/// The singleton panels a link can address.
pub const TAB_PANELS: [&str; 4] = ["board", "dashboard", "automations", "profile"];
pub const TAB_PATH_PREFIX: &str = "/tab/";

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn to_base64_url(value: &str) -> String {
    let mut out = String::new();
    for chunk in value.as_bytes().chunks(3) {
        let bits = chunk.iter().enumerate().fold(0u32, |acc, (i, b)| acc | u32::from(*b) << (16 - 8 * i));
        for i in 0..=chunk.len() {
            out.push(char::from(ALPHABET[(bits >> (18 - 6 * i) & 63) as usize]));
        }
    }
    out
}

/// `atob` (forgiving base64) of the padded url form, then `TextDecoder`.
fn from_base64_url(value: &str) -> Option<String> {
    let mut padded: String = value.replace('-', "+").replace('_', "/");
    let units = crate::shared::views_util::utf16_len(&padded);
    padded.push_str(&"=".repeat((4 - units % 4) % 4));
    let mut data: Vec<u8> = padded.bytes().filter(|b| !matches!(b, b'\t' | b'\n' | 0x0c | b'\r' | b' ')).collect();
    if data.len().is_multiple_of(4) {
        for _ in 0..2 {
            if data.last() == Some(&b'=') {
                data.pop();
            }
        }
    }
    if data.len() % 4 == 1 {
        return None;
    }
    let (mut bits, mut held, mut bytes) = (0u32, 0, Vec::new());
    for b in data {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        bits = (bits << 6 | u32::from(v)) & 0xfff_ffff;
        held += 6;
        if held >= 8 {
            held -= 8;
            bytes.push((bits >> held) as u8);
        }
    }
    let text = String::from_utf8_lossy(&bytes);
    Some(text.strip_prefix('\u{feff}').unwrap_or(&text).to_string())
}

/// A path segment that never holds `.` or `/`.
pub fn encode_tab_segment(value: &str) -> String {
    if !value.is_empty() && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
        return value.to_string();
    }
    format!("~{}", to_base64_url(value))
}

/// The inverse; `None` on corrupt base64.
pub fn decode_tab_segment(segment: &str) -> Option<String> {
    if segment.is_empty() {
        return None;
    }
    if let Some(encoded) = segment.strip_prefix('~') {
        return from_base64_url(encoded);
    }
    Some(decode_uri_component(segment).unwrap_or_else(|_| segment.to_string()))
}

fn is_tab_panel(value: &str) -> bool {
    TAB_PANELS.contains(&value)
}

fn non_empty(v: &Option<String>) -> Option<&str> {
    v.as_deref().filter(|s| !s.is_empty())
}

/// The path of the permalink, query included; `None` for an incoherent target.
pub fn build_tab_path(target: &TabTarget) -> Option<String> {
    if target.key.is_empty() {
        return None;
    }
    let key = encode_tab_segment(&target.key);
    let kind = target.kind.as_str();
    match kind {
        "chat" | "terminal" | "project" | "task" => Some(format!("{TAB_PATH_PREFIX}{kind}/{key}")),
        "panel" => is_tab_panel(&target.key).then(|| format!("{TAB_PATH_PREFIX}panel/{}", target.key)),
        "browser" => {
            let mut qs = form_urlencoded::Serializer::new(String::new());
            if let Some(project) = non_empty(&target.project_path) {
                qs.append_pair("in", &encode_tab_segment(project));
            }
            if let Some(task) = non_empty(&target.task_id) {
                qs.append_pair("task", task);
            }
            let search = qs.finish();
            let mark = if search.is_empty() { "" } else { "?" };
            Some(format!("{TAB_PATH_PREFIX}browser/{key}{mark}{search}"))
        }
        "file" | "diff" => {
            let project = non_empty(&target.project_path)?;
            Some(format!("{TAB_PATH_PREFIX}{kind}/{}/{key}", encode_tab_segment(project)))
        }
        _ => None,
    }
}

/// `/task/<segment>` or `/topic/<segment>`, with an optional final slash.
fn alias<'a>(pathname: &'a str, prefix: &str) -> Option<&'a str> {
    let rest = pathname.strip_prefix(prefix)?;
    let segment = rest.strip_suffix('/').unwrap_or(rest);
    (!segment.is_empty() && !segment.contains('/')).then_some(segment)
}

fn target(kind: &str, key: String) -> TabTarget {
    TabTarget { kind: kind.into(), key, ..TabTarget::default() }
}

fn filled(segment: &str) -> Option<String> {
    decode_tab_segment(segment).filter(|s| !s.is_empty())
}

/// The target a pathname (and query) encodes, or `None` if it is no permalink.
pub fn parse_tab_path(slugs: &dyn TaskSlug, pathname: &str, search: &str) -> Option<TabTarget> {
    if let Some(segment) = alias(pathname, "/task/") {
        return filled(segment).map(|key| target("task", slugs.task_id_from_segment(&key)));
    }
    if let Some(segment) = alias(pathname, "/topic/") {
        return filled(segment).map(|key| target("chat", key));
    }
    let rest = pathname.strip_prefix(TAB_PATH_PREFIX)?;
    let parts: Vec<&str> = rest.strip_suffix('/').unwrap_or(rest).split('/').collect();
    let kind = parts[0];
    match (kind, parts.len()) {
        ("chat" | "terminal" | "project" | "task", 2) => filled(parts[1]).map(|key| target(kind, key)),
        ("panel", 2) => {
            let raw = decode_tab_segment(parts[1])?;
            // The old Cron links open the Automations that replaced it.
            let key = if raw == "cron" { "automations".to_string() } else { raw };
            is_tab_panel(&key).then(|| target(kind, key))
        }
        ("browser", 2) => {
            let mut out = target(kind, filled(parts[1])?);
            // `URLSearchParams` drops one more leading `?` than the code does.
            let query = search.strip_prefix('?').unwrap_or(search);
            let query = query.strip_prefix('?').unwrap_or(query);
            let first = |name: &str| {
                form_urlencoded::parse(query.as_bytes()).find(|(k, _)| k == name).map(|(_, v)| v.into_owned()).filter(|v| !v.is_empty())
            };
            out.project_path = first("in").and_then(|owner| filled(&owner));
            out.task_id = first("task");
            Some(out)
        }
        ("file" | "diff", 3) => {
            let project = filled(parts[1])?;
            let mut out = target(kind, filled(parts[2])?);
            out.project_path = Some(project);
            Some(out)
        }
        _ => None,
    }
}

/// The target a whole URL (absolute or relative) encodes. No origin check.
pub fn parse_tab_ref(slugs: &dyn TaskSlug, reference: &str) -> Option<TabTarget> {
    let raw = js_trim(reference);
    if raw.is_empty() {
        return None;
    }
    let base = url::Url::parse("http://tab.local").ok()?;
    let u = url::Url::options().base_url(Some(&base)).parse(raw).ok()?;
    let search = u.query().filter(|q| !q.is_empty()).map(|q| format!("?{q}")).unwrap_or_default();
    parse_tab_path(slugs, u.path(), &search)
}

/// A short readable label of the target (not the tab's title).
pub fn describe_tab_target(target: &TabTarget) -> String {
    let (kind, key) = (target.kind.as_str(), &target.key);
    let project = target.project_path.as_deref().unwrap_or("undefined");
    match kind {
        "chat" | "browser" => format!("{kind} {key}"),
        "file" | "diff" => format!("{kind} {key} (in {project})"),
        "terminal" => format!("terminale {key}"), // allow-italian: text shown by the resolver
        "project" => format!("progetto {key}"), // allow-italian: text shown by the resolver
        "panel" => format!("pannello {key}"), // allow-italian: text shown by the resolver
        "task" => format!("scheda del task {key}"), // allow-italian: text shown by the resolver
        _ => kind.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fake;

    impl TaskSlug for Fake {
        fn task_id_from_segment(&self, _: &str) -> String {
            "the-id".into()
        }
    }

    #[test]
    fn a_task_alias_drops_its_slug_and_a_path_round_trips() {
        assert_eq!(parse_tab_path(&Fake, "/task/title-the-id", ""), Some(target("task", "the-id".into())));
        let file = TabTarget { project_path: Some("/p/my.app".into()), ..target("file", "/p/my.app/a.rs".into()) };
        let path = build_tab_path(&file).unwrap_or_default();
        assert!(!path.contains('.'));
        assert_eq!(parse_tab_path(&Fake, &path, ""), Some(file));
    }
}
