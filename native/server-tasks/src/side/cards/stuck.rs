//! `server/services/stuck-card.ts`: a card still for an hour with no readable
//! reason says so, and goes back in the queue when its machine cannot take it.

use serde::Serialize;
use serde_json::Value;

use super::{text, CardService};
use crate::api::{AddCommentArgs, ListTasksInput, Result, Task};
use crate::ports::CardPorts;

pub const STUCK_AFTER_MS: i64 = 60 * 60_000;
pub const FULL_REQUEUE_AFTER_MS: i64 = 4 * 60 * 60_000;
pub const STUCK_NOTE_PREFIX: &str = "Ferma da"; // allow-italian: user-facing board comment

/// `loadOf`, `busy` and the machines of one sweep. A machine is
/// `{ id, name, online, wakeable?, ... }` as the overflow describes it.
pub struct StuckContext<'a> {
    pub ports: &'a dyn CardPorts,
    pub now_ms: i64,
    pub machines: &'a [Value],
    pub load_of: &'a dyn Fn(&str) -> i64,
    pub busy: &'a dyn Fn(&str) -> bool,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StuckVerdict {
    pub note: String,
    pub requeue: bool,
    pub skip_machine_id: Option<String>,
}

fn filled(v: &Option<String>) -> Option<&str> {
    v.as_deref().filter(|s| !s.is_empty())
}

pub fn has_legible_reason(card: &Task, pinned_elsewhere: bool) -> bool {
    let said = |v: &Option<String>| v.as_deref().is_some_and(|s| !text::trim(s).is_empty());
    if said(&card.dispatch_error) || said(&card.wait_reason) {
        return true;
    }
    if matches!(card.dispatch_state.as_deref(), Some("waiting" | "parked")) {
        return true;
    }
    if card.status == "in_progress" && filled(&card.dispatch_state).is_some() {
        return true;
    }
    let Some(q) = card.queue_reason.as_ref().filter(|q| !q.is_null()) else { return false };
    let kind = q["kind"].as_str().unwrap_or_default();
    let own_machine = kind == "resource_pressure" || (kind == "resource_floor" && q["key"].as_str().is_some_and(|k| k.starts_with("board.queue.memory")));
    if pinned_elsewhere && own_machine {
        return false;
    }
    !matches!(kind, "slot" | "unknown" | "no_agent")
}

pub fn diagnose_stuck_card(card: &Task, cx: &StuckContext) -> Option<StuckVerdict> {
    if card.archived || (card.status != "todo" && card.status != "in_progress") {
        return None;
    }
    let stamp = match &card.in_progress_at {
        Some(at) if card.status == "in_progress" => at,
        _ => &card.updated_at,
    };
    let age = cx.now_ms - text::date_ms(stamp)?;
    if age < STUCK_AFTER_MS {
        return None;
    }
    let machine_id = filled(&card.machine_id);
    let machine = machine_id.and_then(|id| cx.machines.iter().find(|m| m["id"] == id));
    if (cx.busy)(&card.id) || has_legible_reason(card, machine.is_some()) {
        return None;
    }
    let head = format!("{STUCK_NOTE_PREFIX} {} min", age.div_euclid(60_000));
    let verdict = |note: String, requeue: bool, skip: Option<&str>| Some(StuckVerdict { note, requeue, skip_machine_id: skip.map(str::to_string) });
    if machine_id.is_some() && machine.is_none() {
        return verdict(format!("{head}: la macchina assegnata non è più nell'elenco. Rimessa in coda su un'altra."), true, None); // allow-italian: user-facing board comment
    }
    if let Some(machine) = machine {
        let id = machine["id"].as_str().unwrap_or_default();
        let name = machine["name"].as_str().unwrap_or_default();
        if !machine["online"].as_bool().unwrap_or(false) && !machine["wakeable"].as_bool().unwrap_or(false) {
            return verdict(format!("{head}: la macchina «{name}» a cui è assegnata non risponde. Rimessa in coda su un'altra."), true, Some(id)); // allow-italian: user-facing board comment
        }
        let load = (cx.load_of)(id);
        let seats = cx.ports.machine_seats(machine, load);
        if load >= seats {
            if age >= FULL_REQUEUE_AFTER_MS {
                return verdict(format!("{head}: la macchina «{name}» resta piena da ore ({load} card su {seats} posti). Rimessa in coda su un'altra."), true, Some(id)); // allow-italian: user-facing board comment
            }
            return verdict(format!("{head}: la macchina «{name}» è piena ({load} card su {seats} posti). Parte quando si libera un posto."), false, None); // allow-italian: user-facing board comment
        }
    }
    if card.status == "in_progress" {
        return verdict(format!("{head} in corso senza un turno vivo: nessun agente la sta lavorando."), false, None); // allow-italian: user-facing board comment
    }
    let ahead = card.queue_reason.as_ref().and_then(|q| q["params"]["ahead"].as_f64()).filter(|a| *a > 0.0);
    verdict(
        match ahead {
            Some(ahead) => format!("{head} in coda: {} card davanti, aspetta un posto libero o il tetto di concorrenza.", topics_server_core::js::number(ahead)), // allow-italian: user-facing board comment
            None => format!("{head} in coda senza altro motivo registrato: aspetta un posto libero o il tetto di concorrenza."), // allow-italian: user-facing board comment
        },
        false,
        None,
    )
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Spoke {
    pub id: String,
    pub requeued: bool,
}

pub fn sweep_stuck_cards(svc: &dyn CardService, cx: &StuckContext, requeue: &dyn Fn(&str, Option<&str>, &str) -> bool) -> Result<Vec<Spoke>> {
    let of = |status: &str| svc.list(&ListTasksInput { scope: "all".into(), status: Some(status.into()), ..Default::default() });
    let mut cards = of("todo")?;
    cards.extend(of("in_progress")?);
    let mut spoke = Vec::new();
    for card in &cards {
        let Some(verdict) = diagnose_stuck_card(card, cx) else { continue };
        let Some((_, comments)) = svc.get(&card.id, None)? else { continue };
        let already = comments.iter().any(|c| c.kind == "service" && c.content.starts_with(STUCK_NOTE_PREFIX));
        if already && !verdict.requeue {
            continue;
        }
        if verdict.requeue {
            if requeue(&card.id, verdict.skip_machine_id.as_deref(), &verdict.note) {
                spoke.push(Spoke { id: card.id.clone(), requeued: true });
            }
            continue;
        }
        svc.add_comment(&AddCommentArgs { task_id: card.id.clone(), author: "system".into(), kind: Some("service".into()), content: verdict.note, ..Default::default() })?;
        spoke.push(Spoke { id: card.id.clone(), requeued: false });
    }
    Ok(spoke)
}
