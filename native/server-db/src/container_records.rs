//! `server/services/sidebar-folder-windows.ts`: what a saved UI record says
//! about the old container projects, rewritten as they become folders. Their
//! pins pass to the folder and their windows close. Pure: the step writes.

use std::fmt::Write as _;

use crate::js::{utf16, Json};

/// The record that holds the open windows.
const PANE_RECORD: &str = "pane-store-v2";

pub(crate) struct Container {
    pub(crate) path: String,
    pub(crate) folder: String,
}

/// `encodeURIComponent`.
fn encode(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

/// `decodeURIComponent`; `None` where it throws.
fn decode(text: &str) -> Option<String> {
    let mut bytes = text.bytes();
    let mut out = Vec::new();
    while let Some(byte) = bytes.next() {
        if byte != b'%' {
            out.push(byte);
            continue;
        }
        let digit = |b: Option<u8>| char::from(b?).to_digit(16);
        let high = digit(bytes.next())?;
        let low = digit(bytes.next())?;
        out.push(u8::try_from(high * 16 + low).ok()?);
    }
    String::from_utf8(out).ok()
}

fn pane_id(path: &str) -> String {
    format!("project:{}", encode(path))
}

fn trimmed(path: &str) -> &str {
    path.trim_end_matches(['/', '\\'])
}

fn real(path: &str) -> String {
    std::fs::canonicalize(path)
        .ok()
        .and_then(|p| p.to_str().map(str::to_owned))
        .unwrap_or_else(|| trimmed(path).to_owned())
}

fn text(value: &Json) -> Option<String> {
    match value {
        Json::String(units) => String::from_utf16(units).ok(),
        _ => None,
    }
}

fn list(value: Option<&mut Json>) -> Option<&mut Vec<Json>> {
    match value {
        Some(Json::Array(items)) => Some(items),
        _ => None,
    }
}

fn entries(value: Option<&mut Json>) -> Option<&mut Vec<(Vec<u16>, Json)>> {
    match value {
        Some(Json::Object(entries)) => Some(entries),
        _ => None,
    }
}

/// `object[key] = value`: in place, or appended.
fn set(object: &mut Json, key: &str, value: Json) {
    if let Some(slot) = object.get_mut(key) {
        *slot = value;
    } else if let Json::Object(entries) = object {
        entries.push((utf16(key), value));
    }
}

/// A pin of the container, in either spelling of the key, becomes the folder's.
fn move_pins(record: &mut Json, containers: &[Container]) -> bool {
    let moved = |id: &Json| -> Option<Json> {
        let id = text(id)?;
        containers
            .iter()
            .find(|c| id == format!("project:{}", c.path) || id == pane_id(&c.path))
            .map(|c| Json::String(utf16(&format!("folder:{}", c.folder))))
    };
    let Some(pins) = list(record.get_mut("pinnedItems")) else { return false };
    if !pins.iter().any(|id| moved(id).is_some()) {
        return false;
    }
    let mut swapped: Vec<Json> = Vec::new();
    for id in pins.iter() {
        let next = moved(id).unwrap_or_else(|| id.clone());
        if !swapped.contains(&next) {
            swapped.push(next);
        }
    }
    *pins = swapped;
    for row in list(record.get_mut("pinnedLayout")).into_iter().flatten() {
        for id in list(row.get_mut("keys")).into_iter().flatten() {
            if let Some(next) = moved(id) {
                *id = next;
            }
        }
    }
    true
}

/// Every id under which this record names a container's window, the canonical
/// one included.
fn window_ids(record: &mut Json, containers: &[Container]) -> Vec<String> {
    let paths: Vec<String> = containers
        .iter()
        .flat_map(|c| [trimmed(&c.path).to_owned(), real(&c.path)])
        .collect();
    let mut named: Vec<String> = Vec::new();
    for (key, _) in entries(record.get_mut("panes")).into_iter().flatten() {
        named.extend(String::from_utf16(key).ok());
    }
    for (_, group) in entries(record.get_mut("groups")).into_iter().flatten() {
        named.extend(list(group.get_mut("paneIds")).into_iter().flatten().filter_map(|id| text(id)));
    }
    for closed in list(record.get_mut("closedStack")).into_iter().flatten() {
        named.extend(closed.get_mut("id").and_then(|id| text(id)));
    }
    let mut ids: Vec<String> = Vec::new();
    for container in containers {
        ids.push(pane_id(&container.path));
    }
    for id in named {
        let Some(path) = id.strip_prefix("project:").and_then(decode) else { continue };
        if paths.iter().any(|p| p == trimmed(&path) || *p == real(&path)) {
            ids.push(id);
        }
    }
    let mut seen = std::collections::HashSet::new();
    ids.retain(|id| seen.insert(id.clone()));
    ids
}

/// Takes the containers' windows out of the pane snapshot and marks them closed
/// for good (`archivedAt`: the «recently closed» record goes too).
fn close_windows(record: &mut Json, containers: &[Container], now: i64) -> bool {
    if entries(record.get_mut("panes")).is_none() {
        return false;
    }
    let gone = window_ids(record, containers);
    let is_gone = |id: &Json| text(id).is_some_and(|id| gone.contains(&id));
    if let Some(panes) = entries(record.get_mut("panes")) {
        panes.retain(|(key, _)| !String::from_utf16(key).is_ok_and(|key| gone.contains(&key)));
    }
    let mut emptied: Vec<Vec<u16>> = Vec::new();
    if let Some(groups) = entries(record.get_mut("groups")) {
        groups.retain_mut(|(group_id, group)| {
            let Some(ids) = list(group.get_mut("paneIds")) else { return true };
            if !ids.iter().any(&is_gone) {
                return true;
            }
            ids.retain(|id| !is_gone(id));
            let keep = !ids.is_empty() || *group_id == utf16("group:default");
            if !keep {
                emptied.push(group_id.clone());
            }
            keep
        });
    }
    if let Some(order) = list(record.get_mut("groupOrder")) {
        order.retain(|id| !matches!(id, Json::String(units) if emptied.contains(units)));
    }
    if let Some(closed) = list(record.get_mut("closedStack")) {
        closed.retain_mut(|r| !r.get_mut("id").is_some_and(|id| is_gone(id)));
    }
    if record.get_mut("focusedPaneId").is_some_and(|id| is_gone(id)) {
        set(record, "focusedPaneId", Json::Null);
    }
    if entries(record.get_mut("tombstones")).is_none() {
        set(record, "tombstones", Json::Object(Vec::new()));
    }
    let stamp = Json::Number(now as f64);
    if let Some(tombstones) = record.get_mut("tombstones") {
        for id in &gone {
            let mark = Json::Object(vec![
                (utf16("at"), stamp.clone()),
                (utf16("seq"), Json::Number(0.0)),
                (utf16("archivedAt"), stamp.clone()),
            ]);
            set(tombstones, id, mark);
        }
    }
    true
}

/// `rewriteContainerRecord`: false when it names none of the containers.
pub(crate) fn rewrite(key: &str, record: &mut Json, containers: &[Container], now: i64) -> bool {
    if !matches!(record, Json::Object(_)) || containers.is_empty() {
        return false;
    }
    let pins = move_pins(record, containers);
    let windows = key == PANE_RECORD && close_windows(record, containers, now);
    pins || windows
}
