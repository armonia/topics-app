//! The text format of `shared/browser-snapshot-core.ts`. The page script that
//! builds a snapshot belongs to the engine; this is what turns it into words.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Element {
    #[serde(rename = "ref")]
    pub reference: i64,
    pub role: String,
    #[serde(default)]
    pub name: String,
    #[serde(rename = "type", default)]
    pub input_type: Option<String>,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub checked: bool,
    #[serde(default)]
    pub disabled: bool,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub url: String,
    pub title: String,
    #[serde(rename = "scrollY", default)]
    pub scroll_y: i64,
    #[serde(rename = "scrollMaxY", default)]
    pub scroll_max_y: i64,
    pub elements: Vec<Element>,
    #[serde(default)]
    pub truncated: bool,
}

const MAX_CHARS: usize = 12_000;
/// What Bun's locator and its in-page actor both say about a gone ref.
pub const STALE_REF_MARK: &str = "not found on the page";

fn signature(e: &Element) -> String {
    format!("{}|{}|{}|{}|{}", e.role, e.name, e.value.as_deref().unwrap_or(""), u8::from(e.checked), u8::from(e.disabled))
}

fn line(e: &Element) -> String {
    let mut s = format!("[{}] {}", e.reference, e.role);
    if !e.name.is_empty() {
        s += &format!(" \"{}\"", e.name);
    }
    if let Some(kind) = e.input_type.as_deref().filter(|v| !v.is_empty()) {
        s += &format!(" <{kind}>");
    }
    if let Some(value) = e.value.as_deref().filter(|v| !v.is_empty()) {
        s += &format!(" ={}", serde_json::Value::from(value));
    }
    if e.checked {
        s += " [checked]";
    }
    if e.disabled {
        s += " [disabled]";
    }
    s
}

/// `String.length`: the budget counts UTF-16 units.
fn length(s: &str) -> usize {
    s.encode_utf16().count()
}

pub fn serialize(snap: &Snapshot) -> String {
    let mut lines = vec![format!("url: {}", snap.url), format!("title: {}", snap.title)];
    if snap.scroll_max_y > 0 {
        lines.push(format!("scroll: {}/{}", snap.scroll_y, snap.scroll_max_y));
    }
    lines.push(format!("{} interactive element(s){}:", snap.elements.len(), if snap.truncated { " (truncated)" } else { "" }));
    let mut chars: usize = lines.iter().map(|l| length(l) + 1).sum();
    let mut emitted = 0;
    for element in &snap.elements {
        let text = line(element);
        if chars + length(&text) + 1 > MAX_CHARS {
            break;
        }
        chars += length(&text) + 1;
        lines.push(text);
        emitted += 1;
    }
    if emitted < snap.elements.len() {
        lines.push(format!("… +{} more element(s) omitted (size budget)", snap.elements.len() - emitted));
    }
    lines.join("\n")
}

pub struct Diff {
    pub text: String,
    pub changed: usize,
    pub full: bool,
}

/// What changed since the previous snapshot, by accessible signature.
pub fn diff(prev: Option<&Snapshot>, next: &Snapshot) -> Diff {
    let Some(prev) = prev else { return Diff { text: serialize(next), changed: next.elements.len(), full: true } };
    let navigated = prev.url != next.url;
    let before: HashSet<String> = prev.elements.iter().map(signature).collect();
    let after: HashSet<String> = next.elements.iter().map(signature).collect();
    let added: Vec<&Element> = next.elements.iter().filter(|e| !before.contains(&signature(e))).collect();
    let removed = prev.elements.iter().filter(|e| !after.contains(&signature(e))).count();

    let mut lines = Vec::new();
    if navigated {
        lines.push(format!("navigated -> {}", next.url));
    } else if prev.title != next.title {
        lines.push(format!("title -> {}", next.title));
    }
    if next.scroll_max_y > 0 && next.scroll_y != prev.scroll_y {
        lines.push(format!("scroll: {}/{}", next.scroll_y, next.scroll_max_y));
    }
    if added.is_empty() && removed == 0 {
        lines.push(if navigated { format!("{} element(s) (same structure)", next.elements.len()) } else { "no element changes".into() });
    } else {
        if !added.is_empty() {
            lines.push(format!("+ {} new:", added.len()));
            lines.extend(added.iter().map(|e| format!("  {}", line(e))));
        }
        if removed > 0 {
            lines.push(format!("- {removed} removed (refs reassigned)"));
        }
    }
    Diff { text: lines.join("\n"), changed: added.len() + removed, full: false }
}

/// Where the element that used to carry `reference` lives now. Two candidates is a no.
pub fn ref_after_resnapshot(prev: Option<&Snapshot>, next: &Snapshot, reference: f64) -> Option<i64> {
    let prev = prev.filter(|p| p.url == next.url)?;
    let was = prev.elements.iter().find(|e| e.reference as f64 == reference)?;
    let target = signature(was);
    let mut matches = next.elements.iter().filter(|e| signature(e) == target);
    let found = matches.next()?;
    matches.next().is_none().then_some(found.reference)
}
