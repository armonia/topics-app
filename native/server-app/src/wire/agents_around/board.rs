//! The board's door on a spawn (`boardSpawnRefusal` with `boardAgentCap` and
//! `boardSpawnMode`) and the dispatcher's price of one more sub-agent
//! (`childAdmissionPreview`).

use std::sync::Arc;

use serde_json::Value;
use tokio::task::block_in_place;
use topics_server_agents_around::agents::subagent_births::ChildRoom;
use topics_server_capacity::api::{BudgetKnob, CapacityMeter};
use topics_server_capacity::ports::BUDGET_SHARE_DEFAULT;
use topics_server_core::{js, Ctx};
use topics_server_dispatcher::api::Dispatch;
use topics_server_dispatcher::engine::Handle as Dispatcher;
use topics_server_shared::services::agent_census::{self, Admission, BoardTask, SpawnRefusal};
use topics_server_shared::services::app_settings::{get_app_settings, resolve_agent_runtime};
use topics_server_subagents::{not_wired, Refusal};
use topics_server_tasks::ports::StatusPorts;
use topics_server_tasks::pure::board_contract::effective_dispatch_cap;

use crate::wire::tasks::Board;
use crate::App;

const DEPTH: &str = "sub-agent depth limit (1) reached: a board sub-agent cannot spawn its own";
/// The dispatcher registers its handle; without it nothing prices a child.
const NO_DISPATCHER: &str = "server-dispatcher::engine::Handle (child_admission_preview)";

/// What `childAdmissionPreview` answers now; the outer `None` is no dispatcher.
fn preview(app: &App) -> Option<Option<Value>> {
    let dispatcher = app.services.find::<Dispatcher>()?;
    Some(block_in_place(|| dispatcher.child_admission_preview()))
}

/// `childMachineRoom`: only the RAM and disk floor refuses.
fn room_of(admission: &Value) -> ChildRoom {
    let admit = admission["admit"].as_bool() == Some(true) || admission["blockedBy"].as_str() != Some("floor");
    ChildRoom {
        admit,
        reason: if admit { String::new() } else { admission["reason"].as_str().unwrap_or("memory or disk floor").to_string() },
        memory_unknown: admission["memoryUnknown"].as_bool() == Some(true),
        need_gb: admission["memoryNeedGB"].as_f64(),
        free_gb: admission["memoryFreeGB"].as_f64(),
    }
}

pub(super) fn machine_room(app: &App) -> Option<ChildRoom> {
    let Some(answer) = preview(app) else {
        super::say_once(&format!("not wired: {NO_DISPATCHER} (memory unmeasured: five children per parent)"));
        return None;
    };
    answer.as_ref().map(room_of)
}

fn said(refusal: SpawnRefusal) -> Option<(u16, String)> {
    let message = match refusal.code? {
        "depth" => DEPTH.to_string(),
        "machine" => {
            let by = refusal.blocked_by.flatten().filter(|b| !b.is_empty()).map(|b| format!(" ({b})")).unwrap_or_default();
            format!("machine budget reached{by}: no room for another sub-agent")
        }
        _ => format!(
            "board concurrency cap reached ({}/{} live agents)",
            refusal.live.unwrap_or_default(),
            js::number(refusal.cap.unwrap_or_default())
        ),
    };
    Some((429, message))
}

/// `boardAgentCap`, from the written cap and the capacity read now.
fn board_cap(app: &App, ctx: &Ctx, written: &Value) -> Result<f64, Refusal> {
    let auto = written["auto"].as_bool() == Some(true);
    let max = written["max"].as_f64().unwrap_or(3.0);
    if !auto {
        return Ok(effective_dispatch_cap(auto, max, None));
    }
    let meter: Arc<CapacityMeter> = app.services.find().ok_or_else(|| not_wired("server-capacity::CapacityMeter"))?;
    let read = ctx.db.read_blocking(|db| Ok((agent_census::live_agent_count(db, None)?, get_app_settings(db))));
    // A cap nobody can read is the menu's default, as Bun's catch.
    let Ok((live, settings)) = read else { return Ok(3.0) };
    let processes = resolve_agent_runtime(&settings, &topics_server_shared::api::process_env()) == "cli";
    let knob = BudgetKnob { share: BUDGET_SHARE_DEFAULT, frozen: 0.0, swap_frozen: 0.0, resources: false };
    let reading = block_in_place(|| meter.compute(live as f64, processes, &knob));
    Ok(effective_dispatch_cap(auto, max, Some(reading.recommended)))
}

/// `boardSpawnRefusal` for a session that works a card (`task`).
pub(super) fn refusal(app: &App, ctx: &Ctx, parent_key: &str, task: &BoardTask) -> Result<Option<(u16, String)>, Refusal> {
    if task.is_child {
        return Ok(Some((429, DEPTH.to_string())));
    }
    let board = app.services.find::<Board>().ok_or_else(|| not_wired("server-tasks::StatusPorts::read_global_cap"))?;
    let unreadable = |e: topics_server_core::DbError| {
        eprintln!("[subagents] board cap not read: {e}");
        (500, "Internal server error".to_string())
    };
    let written = ctx.db.read_blocking(|db| Ok(board.read_global_cap(db))).map_err(unreadable)?;
    let by_resources = written["mode"].as_str() == Some("resources");
    let (cap, admission) = if by_resources {
        let answer = preview(app).ok_or_else(|| not_wired(NO_DISPATCHER))?;
        let admission = answer.map(|a| Admission {
            admit: a["admit"].as_bool() == Some(true),
            blocked_by: a["blockedBy"].as_str().map(str::to_string),
        });
        (0.0, Some(admission))
    } else {
        (board_cap(app, ctx, &written)?, None)
    };
    ctx.db
        .read_blocking(|db| agent_census::board_spawn_refusal(db, parent_key, cap, admission.as_ref().map(Option::as_ref)))
        .map(said)
        .map_err(unreadable)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn only_the_floor_keeps_a_child_out() {
        let busy = room_of(&json!({ "admit": false, "blockedBy": "cpu", "memoryNeedGB": 1.0, "memoryFreeGB": 2.0 }));
        assert!(busy.admit && busy.need_gb == Some(1.0) && busy.free_gb == Some(2.0));
        let full = room_of(&json!({ "admit": false, "blockedBy": "floor", "memoryUnknown": true }));
        assert!(!full.admit && full.memory_unknown);
        assert_eq!(full.reason, "memory or disk floor");
    }

    #[test]
    fn a_refusal_says_what_bun_says() {
        let at = |code, live, cap, blocked_by| said(SpawnRefusal { ok: false, code, live, cap, blocked_by }).map(|(_, m)| m);
        assert_eq!(at(Some("cap"), Some(3), Some(3.0), None).as_deref(), Some("board concurrency cap reached (3/3 live agents)"));
        assert_eq!(
            at(Some("machine"), None, None, Some(Some("floor".into()))).as_deref(),
            Some("machine budget reached (floor): no room for another sub-agent")
        );
        assert_eq!(at(None, None, None, None), None);
    }
}
