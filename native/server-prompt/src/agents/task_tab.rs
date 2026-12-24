//! `shared/task-tab-context.ts`: the browser context ids of a card's tabs.

use unicode_normalization::UnicodeNormalization;

pub const WORKSPACE_TWIN_SUFFIX: &str = "_ws";

/// The first `n` UTF-16 units.
fn head(text: &str, n: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

pub fn slug_tab_name(name: &str) -> String {
    let slug = name
        .nfkd()
        .collect::<String>()
        .to_lowercase()
        .split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit()))
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    head(&slug, 32).trim_end_matches('-').to_string()
}

pub fn task_tab_context_id(task_id: &str, topic_id: &str, name: Option<&str>) -> String {
    let slug = slug_tab_name(name.unwrap_or_default());
    let task = head(task_id, 8);
    if slug.is_empty() {
        format!("task-{task}-a{}", head(topic_id, 8))
    } else {
        format!("task-{task}-n{slug}")
    }
}

pub fn workspace_twin_context_id(tab: &str) -> String {
    if tab.ends_with(WORKSPACE_TWIN_SUFFIX) {
        tab.to_string()
    } else {
        format!("{tab}{WORKSPACE_TWIN_SUFFIX}")
    }
}

pub fn task_tab_context_id_of(context_id: &str) -> &str {
    context_id.strip_suffix(WORKSPACE_TWIN_SUFFIX).unwrap_or(context_id)
}
