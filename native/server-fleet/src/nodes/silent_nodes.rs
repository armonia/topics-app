//! A machine that stopped answering leaves the chosen machines by itself and
//! comes back as soon as it answers (`services/topics-check-silent-nodes.ts`).
//! This crate is the one writer of `topics_check_paused_pins`; board settings
//! and cards are written through [`SilentNodeWriter`].

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};

use crate::nodes::jsval::{iso_time, parse_time};
use crate::ports::nodes::SilentNodeWriter;

/// The table a slice must declare to write it.
pub const OWNED_TABLES: &[&str] = &["topics_check_paused_pins"];
const HOUR_MS: f64 = 3_600_000.0;

fn hours_text(h: f64) -> String {
    if h < 1.0 {
        "meno di un'ora".into()
    } else {
        format!("{} h", topics_server_js::round(h))
    }
}

/// Standing lines for the board choices still paused.
pub fn paused_board_notes(db: &Connection, at: i64) -> rusqlite::Result<Vec<String>> {
    let mut statement = db.prepare(
        "SELECT p.paused_at AS pausedAt, COALESCE(m.name, p.machine_id) AS name FROM topics_check_paused_pins p LEFT JOIN machines m ON m.id = p.machine_id WHERE p.kind = 'board' ORDER BY p.paused_at",
    )?;
    let rows = statement.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    rows.map(|row| {
        let (paused_at, name) = row?;
        let h = parse_time(&paused_at).map_or(0.0, |p| (at - p) as f64 / HOUR_MS);
        Ok(format!("«{name}» non risponde: la scelta della board è in pausa da {}, la rimetto com'era appena risponde.", hours_text(h)))
    })
    .collect()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SampledMachine {
    pub id: String,
    pub name: String,
    pub online: bool,
    pub heartbeat_at: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CureReport {
    pub key: String,
    pub outcome: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

fn cured(key: String, note: Option<String>) -> CureReport {
    CureReport { key, outcome: "cured", note }
}

/// One round: parks the silent machines' choices, restores those that answer again.
pub fn run_silent_node_cure(db: &Connection, writer: &impl SilentNodeWriter, machines: &[SampledMachine], silent_node_hours: f64, now: i64) -> rusqlite::Result<Vec<CureReport>> {
    let mut reports = Vec::new();
    let names: HashMap<&str, &str> = machines.iter().map(|m| (m.id.as_str(), m.name.as_str())).collect();
    let back: HashSet<&str> = machines.iter().filter(|m| m.online).map(|m| m.id.as_str()).collect();
    let strings = |sql: &str, arg: &str| -> rusqlite::Result<Vec<(String, Option<String>)>> {
        db.prepare(sql)?.query_map([arg], |r| Ok((r.get(0)?, r.get(1)?)))?.collect()
    };
    let pause = |kind: &str, ref_id: &str, machine: &str| {
        db.execute(
            "INSERT OR REPLACE INTO topics_check_paused_pins (kind, ref_id, machine_id, paused_at) VALUES (?, ?, ?, ?)",
            [kind, ref_id, machine, &iso_time(now)],
        )
    };
    let paused: Vec<(String, String, String)> = db
        .prepare("SELECT kind, ref_id AS ref, machine_id AS machine FROM topics_check_paused_pins")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for (kind, ref_id, machine) in paused {
        if !back.contains(machine.as_str()) {
            continue;
        }
        let name = names.get(machine.as_str()).copied().unwrap_or(&machine);
        db.execute("DELETE FROM topics_check_paused_pins WHERE kind = ? AND ref_id = ?", [&kind, &ref_id])?;
        if kind == "board" {
            if writer.restore_board_machine(&ref_id, &machine)? {
                reports.push(cured(format!("silent-node-back:board:{ref_id}"), None));
            }
            continue;
        }
        let waiting = db
            .query_row("SELECT status, machine_id, stay_local, archived FROM tasks WHERE id = ?", [&ref_id], |r| {
                let status: String = r.get(0)?;
                let pinned: Option<String> = r.get(1)?;
                let stay: Option<i64> = r.get(2)?;
                let archived: Option<i64> = r.get(3)?;
                Ok(status == "todo" && pinned.is_none_or(|m| m.is_empty()) && stay.unwrap_or(0) == 0 && archived.unwrap_or(0) == 0)
            })
            .optional()?;
        if waiting != Some(true) {
            continue;
        }
        writer.set_card_machine(&ref_id, Some(&machine))?;
        writer.note(&ref_id, &format!("«{name}» risponde di nuovo: la scelta fatta a mano è tornata su di lui."))?;
        reports.push(cured(format!("silent-node-back:card:{ref_id}"), None));
    }
    for m in machines {
        if m.online || (now as f64) - m.heartbeat_at < silent_node_hours * HOUR_MS {
            continue;
        }
        let since = if m.heartbeat_at != 0.0 {
            format!("da {}", hours_text((now as f64 - m.heartbeat_at) / HOUR_MS))
        } else {
            "da sempre".into()
        };
        let line = format!("«{}» non risponde {since}: lo tolgo dalle macchine scelte, rientra da solo appena risponde.", m.name);
        // A person's board choice: paused, restored on return.
        let boards = strings("SELECT project_id, NULL FROM board_settings WHERE dispatch_machine_id = ? AND COALESCE(dispatch_stay_local, 0) = 0", &m.id)?;
        for (board, _) in boards {
            pause("board", &board, &m.id)?;
            writer.clear_board_machine(&board)?;
            reports.push(cured(
                format!("silent-node:board:{board}"),
                Some(format!("{line} La scelta della board era tua: la rimetto com'era quando risponde.")),
            ));
        }
        let cards = strings(
            "SELECT id, overflowed_at FROM tasks WHERE machine_id = ? AND COALESCE(stay_local, 0) = 0 AND status = 'todo' AND COALESCE(archived, 0) = 0 AND node_run_open IS NOT 1 AND delegated_start_capability_id IS NULL AND COALESCE(claude_task_id, '') NOT LIKE 'node-run:%'",
            &m.id,
        )?;
        for (card, overflowed) in cards {
            let system_pin = overflowed.is_some_and(|o| !o.is_empty());
            if !system_pin {
                pause("card", &card, &m.id)?;
            }
            writer.set_card_machine(&card, None)?;
            let text = if system_pin { line.clone() } else { format!("{line} La scelta era tua: la rimetto com'era quando risponde.") };
            writer.note(&card, &text)?;
            reports.push(cured(format!("silent-node:card:{card}"), None));
        }
    }
    Ok(reports)
}
