//! The accounts submenu of the tray, as the Account pane of the app: the reserve API keys of the proxy (switch
//! on/off, order), the Claude accounts that can be archived and the archived ones that can be restored. Pure: the
//! hub's board in, `Node`s out; the clicks are `Action`s of tray_menu_actions.rs.

use crate::tray_menu::{item, note, s, sub, tick, with_icon, Node};
use crate::tray_menu_actions::{account_archive_id, account_restore_id, key_priority_id, key_toggle_id};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ReserveKey {
    pub name: String,
    pub label: String,
    pub priority: i64,
    pub disabled: bool,
    pub position: i64,
}

/// The reserve keys in the order the proxy uses them: by the hub's `position`, then higher priority first.
pub(crate) fn reserve_keys(board: &Value) -> Vec<ReserveKey> {
    let mut keys: Vec<ReserveKey> = board.pointer("/reserveKeys/keys").and_then(Value::as_array).into_iter().flatten()
        .filter(|k| !s(k, "name").is_empty())
        .map(|k| ReserveKey {
            name: s(k, "name").into(),
            label: s(k, "label").trim().into(),
            priority: k.get("priority").and_then(Value::as_i64).unwrap_or(0),
            disabled: k.get("disabled").and_then(Value::as_bool).unwrap_or(false),
            position: k.get("position").and_then(Value::as_i64).unwrap_or(i64::MAX),
        })
        .collect();
    keys.sort_by(|a, b| a.position.cmp(&b.position).then(b.priority.cmp(&a.priority)));
    keys
}

/// `keyMove` of client/src/lib/accountQuotas.ts: the priority that moves the key at `index` one place up (`dir` -1)
/// or down (+1) in the proxy's order, one above or below its neighbour's; `None` at the edge.
pub(crate) fn key_move(keys: &[ReserveKey], index: usize, dir: i64) -> Option<i64> {
    keys.get(index)?;
    let other = keys.get(usize::try_from(index as i64 + dir).ok()?)?;
    Some(if dir < 0 { other.priority + 1 } else { other.priority - 1 })
}

/// One submenu per key, «N. label» with a tick when it is on. A native row that opens a submenu cannot be clicked, allow-italian: quoted menu wording
/// so the switch is the first row inside, the two moves under it.
fn key_nodes(board: &Value) -> Option<Node> {
    let rk = board.get("reserveKeys").filter(|v| v.is_object())?;
    let keys = reserve_keys(board);
    let mut kids: Vec<Node> = Vec::new();
    let say = s(rk, "say").trim();
    if !say.is_empty() {
        kids.push(note(say));
    }
    if keys.is_empty() {
        if kids.is_empty() {
            kids.push(note("Nessuna chiave di riserva"));
        }
        return Some(with_icon("sf:key", sub("Chiavi di riserva", kids)));
    }
    if !kids.is_empty() {
        kids.push(Node::Sep);
    }
    for (i, k) in keys.iter().enumerate() {
        // the place in the list, not the hub's `position` (which may count from 0): the list is sorted by it already
        let n = i + 1;
        // never the proxy's id («auto-4») on screen: a key without a label is called by its place allow-italian: quoted id example
        let label = if k.label.is_empty() { format!("{n}. Chiave {n}") } else { format!("{n}. {}", k.label) };
        let mut rows = vec![item(&key_toggle_id(&k.name, !k.disabled), if k.disabled { "Attiva" } else { "Disattiva" })];
        let moves: Vec<Node> = [(-1, "Sposta su", "sf:arrow.up"), (1, "Sposta giù", "sf:arrow.down")].into_iter()
            .filter_map(|(dir, say, icon)| key_move(&keys, i, dir).map(|p| with_icon(icon, item(&key_priority_id(&k.name, p), say))))
            .collect();
        if !moves.is_empty() {
            rows.push(Node::Sep);
            rows.extend(moves);
        }
        kids.push(sub(tick(&label, !k.disabled), rows));
    }
    Some(with_icon("sf:key", sub("Chiavi di riserva", kids)))
}

/// The Claude accounts that may be archived, from the proxy's logins (`profiles`, the same list the Account pane
/// reads): every one but the one in use, which the hub refuses with a 409 anyway. The hub archives by the proxy's
/// name; the row shows the email. Only a hub that lists `archived` knows how to archive: an older one would turn
/// every click into a failure.
fn archive_nodes(board: &Value, profiles: &Value) -> Vec<Node> {
    if !board.get("archived").map_or(false, Value::is_array) {
        return Vec::new();
    }
    profiles.get("profiles").and_then(Value::as_array).into_iter().flatten()
        .filter(|p| p.get("isActive").and_then(Value::as_bool) != Some(true) && !s(p, "name").is_empty())
        .map(|p| {
            let who = Some(s(p, "label").trim()).filter(|t| !t.is_empty()).unwrap_or("account senza nome");
            with_icon("sf:archivebox", item(&account_archive_id(s(p, "name"), who), format!("Archivia {who}…")))
        })
        .collect()
}

/// The longest a note under a restore row may be: a menu row has no room for the hub's whole story.
const NOTE_MAX: usize = 50;

/// The hub's note on an archived account, as a short grey row. When the note names an email other than the account's
/// own `label`, that email is the point (the token answers for another account) and the row says just that; else the
/// proxy's ids («auto-4», «(org 309bd37c)») are left out as everywhere in the menu and the rest is cut at a word, near
/// `NOTE_MAX` characters, with «…». A native menu row has no tooltip, so the whole note stays in the Account pane.
/// `None` when nothing readable is left.
pub(crate) fn archived_note_line(note: &str, label: &str) -> Option<String> {
    let other = note.split_whitespace()
        .map(|w| w.trim_matches(|c: char| !c.is_alphanumeric() && c != '@' && c != '.' && c != '_' && c != '-' && c != '+').trim_end_matches('.'))
        .find(|w| w.contains('@') && w.contains('.') && !w.eq_ignore_ascii_case(label.trim()));
    if let Some(email) = other {
        return Some(format!("Il token risponde da {email}"));
    }
    // no parenthesis: they hold the hub's ids and hashes
    let mut plain = String::new();
    let mut depth = 0usize;
    for ch in note.chars() {
        match ch {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            _ if depth == 0 => plain.push(ch),
            _ => {}
        }
    }
    let is_id = |w: &str| {
        let w = w.trim_end_matches([',', '.', ';', ':']);
        w.strip_prefix("auto-").is_some_and(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()))
    };
    let words: Vec<&str> = plain.split_whitespace().filter(|w| !is_id(w)).collect();
    let text = words.join(" ").replace(" ,", ",").replace(" .", ".").replace(" ;", ";");
    let text = text.trim_start_matches([',', '.', ';', ':', ' ']).trim();
    let mut chars = text.chars();
    let text: String = chars.next().map(|c| c.to_uppercase().chain(chars).collect()).unwrap_or_default();
    if text.is_empty() {
        return None;
    }
    if text.chars().count() <= NOTE_MAX {
        return Some(text);
    }
    // cut at the last whole word that fits, without the punctuation it would end on
    let mut out = String::new();
    for w in text.split(' ') {
        let next = if out.is_empty() { w.to_string() } else { format!("{out} {w}") };
        if next.chars().count() > NOTE_MAX - 1 {
            break;
        }
        out = next;
    }
    if out.is_empty() {
        out = text.chars().take(NOTE_MAX - 1).collect();
    }
    Some(format!("{}…", out.trim_end_matches([',', '.', ';', ':'])))
}

/// The archived accounts, one restore row each, by their label (the email), never their id. The same login archived
/// twice has the same email: the day it was archived tells the two rows apart, and the hub's note, when there is
/// one, says under the row why it was archived.
fn archived_node(board: &Value) -> Option<Node> {
    let rows: Vec<Node> = board.get("archived").and_then(Value::as_array).into_iter().flatten()
        .flat_map(|x| -> Vec<Node> {
            let Some(row) = restore_row(x) else { return Vec::new() };
            let label = [s(x, "label"), s(x, "email")].into_iter().find(|t| !t.trim().is_empty()).unwrap_or("");
            std::iter::once(row).chain(x.get("note").and_then(Value::as_str).and_then(|n| archived_note_line(n, label)).map(note)).collect()
        })
        .collect();
    (!rows.is_empty()).then(|| with_icon("sf:archivebox", sub("Archiviati", rows)))
}

fn restore_row(x: &Value) -> Option<Node> {
    let id = x.get("id").filter(|v| v.is_string() || v.is_number())?;
    let label = [s(x, "label"), s(x, "email")].into_iter().find(|t| !t.trim().is_empty()).unwrap_or("account senza nome");
    let when = x.get("archivedAt").and_then(Value::as_f64).map(|at| {
        let c = crate::tray_menu_clock::civil(at as i64, crate::tray_menu_clock::local_offset_secs());
        format!(" · archiviato il {:02}/{:02}", c.dom, c.month + 1)
    });
    Some(with_icon("sf:arrow.uturn.backward", item(&account_restore_id(id), format!("Ripristina {label}{}", when.unwrap_or_default()))))
}

/// «Account e chiavi»: keys, then the accounts to archive, then the archived ones. `None` when the board has none allow-italian: quoted menu wording
/// of the three (an older hub).
pub(crate) fn accounts_node(board: &Value, profiles: &Value) -> Option<Node> {
    let groups: Vec<Vec<Node>> = vec![key_nodes(board).into_iter().collect(), archive_nodes(board, profiles), archived_node(board).into_iter().collect()];
    let mut kids: Vec<Node> = Vec::new();
    for g in groups.into_iter().filter(|g| !g.is_empty()) {
        if !kids.is_empty() {
            kids.push(Node::Sep);
        }
        kids.extend(g);
    }
    (!kids.is_empty()).then(|| with_icon("sf:person.2", sub("Account e chiavi", kids)))
}

#[cfg(test)]
#[path = "tray_menu_accounts_tests.rs"]
mod tests;
