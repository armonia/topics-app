//! `server/browser-tab-inventory.ts`: the live browser tabs as `list-tabs`
//! reads them. The caller gathers the contexts and names them; the order and the
//! fallbacks of a label are here.

use serde_json::{json, Value};

/// What a tab belongs to. The order of the variants is the order of the list.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum TabKind {
    Topic,
    Terminal,
    Other,
}

impl TabKind {
    fn wire(self) -> &'static str {
        match self {
            TabKind::Topic => "topic",
            TabKind::Terminal => "terminal",
            TabKind::Other => "other",
        }
    }
}

#[derive(Debug, Clone)]
pub struct Tab {
    pub context_id: String,
    pub url: String,
    pub title: String,
    pub label: String,
    pub kind: TabKind,
}

/// The label of a context nothing owns: its title, its host, then its id.
pub fn fallback_label(context_id: &str, url: &str, title: &str) -> String {
    let title = title.trim();
    if !title.is_empty() {
        return title.to_string();
    }
    host_of(url).unwrap_or_else(|| context_id.to_string())
}

/// `new URL(url).hostname`, for the absolute URLs a page reports.
fn host_of(url: &str) -> Option<String> {
    let (_, rest) = url.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    let authority = authority.rsplit('@').next()?;
    let host = match authority.strip_prefix('[') {
        Some(v6) => format!("[{}]", v6.split(']').next()?),
        None => authority.split(':').next()?.to_string(),
    };
    (!host.is_empty()).then(|| host.to_lowercase())
}

/// The id8 of a task-owned context (`task-<id8>-...`).
pub fn task_prefix_of(context_id: &str) -> Option<&str> {
    let head = context_id.get(..5)?;
    if !head.eq_ignore_ascii_case("task-") {
        return None;
    }
    let (id, _) = context_id.get(5..)?.split_once('-')?;
    ((1..=32).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_hexdigit())).then_some(id)
}

/// The answer of `list-tabs`: the caller's own first, then by kind, stable.
pub fn tabs_answer(mut tabs: Vec<Tab>, own: Option<&str>) -> Value {
    let is_own = |t: &Tab| own == Some(t.context_id.as_str());
    tabs.sort_by_key(|t| (!is_own(t), t.kind));
    let rows: Vec<Value> = tabs
        .iter()
        .map(|t| json!({ "contextId": t.context_id, "url": t.url, "title": t.title, "label": t.label, "kind": t.kind.wire(), "isOwn": is_own(t) }))
        .collect();
    Value::Array(rows)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tab(id: &str, kind: TabKind) -> Tab {
        Tab { context_id: id.into(), url: String::new(), title: String::new(), label: id.into(), kind }
    }

    #[test]
    fn own_first_then_topic_terminal_other() {
        let tabs = vec![tab("o", TabKind::Other), tab("t", TabKind::Terminal), tab("c", TabKind::Topic), tab("me", TabKind::Other)];
        let ids: Vec<String> = tabs_answer(tabs, Some("me")).as_array().into_iter().flatten().map(|t| t["contextId"].as_str().unwrap_or_default().to_string()).collect();
        assert_eq!(ids, ["me", "c", "t", "o"]);
    }

    #[test]
    fn labels_of_an_unowned_context() {
        assert_eq!(fallback_label("x", "https://user@Example.com:8080/a", "  "), "example.com");
        assert_eq!(fallback_label("x", "about:blank", ""), "x");
        assert_eq!(task_prefix_of("task-0a1b2c3d-a9"), Some("0a1b2c3d"));
        assert_eq!(task_prefix_of("task-force"), None);
        assert_eq!(task_prefix_of("tàsk-"), None);
    }
}
