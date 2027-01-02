//! The «Nodo principale» submenu: which computer commands the work, since when, and the two
//! ways to change it by hand (hand over to another computer, or take over when the primary is
//! silent). Pure function from the `/api/machines` answer to a tree of `Node`s, so it is unit
//! tested without a display. Track T8 of `openspec/changes/nodo-principale-a-mano`.

use crate::tray_menu::{item, note, sub, Node};
use serde_json::Value;

/// Menu id prefix of «hand over to this machine»: `primary-switch:<machine>␟<name>`.
pub(crate) const SWITCH_PREFIX: &str = "primary-switch:";
/// Menu id of «take over» (the claim command of track T9).
pub(crate) const CLAIM_ID: &str = "primary-claim";
const SEP: char = '\u{1f}';

/// A primary that has not heartbeat for this long is called silent.
const SILENT_AFTER_SECS: i64 = 120;

pub(crate) fn switch_id(machine: &str, name: &str) -> String {
    format!("{SWITCH_PREFIX}{machine}{SEP}{name}")
}

/// `(machine id, name)` out of a switch menu id.
pub(crate) fn parse_switch_id(rest: &str) -> Option<(String, String)> {
    let (id, name) = rest.split_once(SEP)?;
    (!id.is_empty()).then(|| (id.to_string(), name.to_string()))
}

#[derive(Debug, Clone, PartialEq)]
struct Row {
    id: String,
    name: String,
    online: bool,
    /// Seconds since the machine last answered; None when it never did.
    silent_secs: Option<i64>,
}

fn text(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or("").to_string()
}

pub(crate) fn span(secs: i64) -> String {
    match secs.max(0) {
        s if s < 3_600 => format!("{} min", (s / 60).max(1)),
        s if s < 86_400 => format!("{} h", s / 3_600),
        s => format!("{} giorni", s / 86_400),
    }
}

/// The submenu, or nothing when the service names no primary (a single computer, or a service
/// that does not know the role): no row is better than a row that says nothing.
/// `now` is in seconds.
pub fn primary_nodes(machines_body: &Option<String>, now: i64) -> Vec<Node> {
    let Some(v) = machines_body.as_deref().and_then(|b| serde_json::from_str::<Value>(b).ok()) else { return vec![] };
    let Some(primary_id) = v.pointer("/primary/primaryMachineId").and_then(Value::as_str).filter(|s| !s.is_empty()) else { return vec![] };
    let local_id = text(&v, "localMachineId");
    let rows: Vec<Row> = v
        .get("machines")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .map(|m| Row {
                    id: text(m, "id"),
                    name: text(m, "name"),
                    online: text(m, "status") == "online",
                    silent_secs: m.get("lastHeartbeatMs").and_then(Value::as_i64).map(|ms| now - ms / 1000),
                })
                .collect()
        })
        .unwrap_or_default();
    let Some(primary) = rows.iter().find(|r| r.id == primary_id) else { return vec![] };
    let since = v.pointer("/primary/sinceMs").and_then(Value::as_i64).map(|ms| now - ms / 1000);

    let silent = !primary.online || primary.silent_secs.map_or(true, |s| s >= SILENT_AFTER_SECS);
    let mut kids = vec![note(match since {
        Some(s) => format!("{}: principale da {}", primary.name, span(s)),
        None => format!("{}: principale", primary.name),
    })];
    if silent {
        kids.push(note(match primary.silent_secs {
            Some(s) => format!("Non risponde da {}", span(s)),
            None => "Non risponde".to_string(),
        }));
        if primary.id != local_id {
            kids.push(item(CLAIM_ID, "Prendi tu"));
        }
    }
    // Handing over is the primary's own act: the command goes to the daemon of this computer, so
    // the list of targets exists only where the primary sits. Only an answering computer can receive.
    if primary.id == local_id {
        kids.push(Node::Sep);
        for r in rows.iter().filter(|r| r.id != primary.id) {
            if r.online {
                kids.push(item(&switch_id(&r.id, &r.name), format!("Passa a {}", r.name)));
            } else {
                kids.push(note(format!("{}: spento", r.name)));
            }
        }
    }
    vec![sub(format!("Nodo principale · {}{}", primary.name, if silent { " · non risponde" } else { "" }), kids)]
}
