//! Counts, chips and the machine-wide caps.

use serde_json::{json, Value};
use topics_server_core::js;

use super::{reread, required};
use crate::api::*;
use crate::pure::board_base::read_task_weight;
use crate::pure::board_contract::clamp_global_cap;
use crate::service::core::*;

/// A run that holds no seat: it declared a wait or asks a person.
const RESTING_RUN_SQL: &str = "(status = 'in_progress' AND COALESCE(dispatch_state, '') IN ('waiting', 'needs_input'))";
const DAY_MS: i64 = 24 * 60 * 60 * 1000;

pub(crate) fn has_heavy_in_flight(svc: &TaskService) -> Result<bool> {
    heavy_in_flight(svc.db)
}

pub(crate) fn live_agents(svc: &TaskService, project_id: Option<&str>) -> Result<i64> {
    Ok(svc.ports.live_agent_count(svc.db, project_id))
}

fn count(svc: &TaskService, sql: &str, params: &[&dyn topics_server_core::rusqlite::ToSql]) -> Result<i64> {
    Ok(one(svc.db, sql, params)?.and_then(|r| int(&r, "n")).unwrap_or(0))
}

pub(crate) fn count_on_machine(svc: &TaskService, machine_id: &str) -> Result<i64> {
    let sql = format!(
        "SELECT COUNT(*) AS n FROM tasks WHERE machine_id = ? AND archived = 0 \
         AND (COALESCE(dispatch_state, '') != 'waiting' OR COALESCE(wait_source, 'agent') = 'machine') \
         AND ((status = 'in_progress' AND node_run_open = 1) \
           OR (status = 'in_progress' AND node_run_open = 0 AND dispatch_state = 'starting') \
           OR (status = 'todo' AND node_run_open = 0 \
               AND {})) \
         AND NOT ({RESTING_RUN_SQL})",
        crate::service::deps::unblocked_sql!("tasks")
    );
    count(svc, &sql, &[&machine_id])
}

pub(crate) fn count_running_on_machine(svc: &TaskService, machine_id: &str, except_task_id: Option<&str>) -> Result<i64> {
    let sql = format!(
        "SELECT COUNT(*) AS n FROM tasks WHERE machine_id = ? AND status = 'in_progress' AND archived = 0 AND id != ? \
         AND (node_run_open = 1 OR dispatch_state = 'starting') AND NOT ({RESTING_RUN_SQL})"
    );
    count(svc, &sql, &[&machine_id, &except_task_id.unwrap_or("")])
}

pub(crate) fn resting_on_machine(svc: &TaskService, machine_id: &str) -> Result<Vec<String>> {
    let sql = format!("SELECT id FROM tasks WHERE machine_id = ? AND archived = 0 AND {RESTING_RUN_SQL}");
    Ok(rows(svc.db, &sql, &[&machine_id])?.iter().filter_map(|r| text(r, "id")).collect())
}

pub(crate) fn set_dispatch_state(svc: &TaskService, task_id: &str, state: Option<&str>, error: Patch<&str>) -> Result<Task> {
    let row = required(svc, task_id)?;
    // A done card wears no work chip.
    if text(&row, "status").as_deref() != Some("done") || !crate::pure::board::ACTIVE_DISPATCH_STATES.contains(&state.unwrap_or("")) {
        run(
            svc.db,
            "UPDATE tasks SET dispatch_state = ?, dispatch_error = ?, updated_at = ? WHERE id = ?",
            &[&state, &error.flatten(), &svc.ports.now(), &task_id],
        )?;
    }
    reread(svc, task_id)
}

pub(crate) fn set_dispatch_weight(svc: &TaskService, task_id: &str, weight: Option<&str>) -> Result<Task> {
    required(svc, task_id)?;
    run(
        svc.db,
        "UPDATE tasks SET dispatch_weight = ?, updated_at = ? WHERE id = ?",
        &[&read_task_weight(weight), &svc.ports.now(), &task_id],
    )?;
    reread(svc, task_id)
}

pub(crate) fn get_global_auto_dispatch(svc: &TaskService) -> Result<bool> {
    Ok(read_global_dispatch(svc.db))
}

fn seed_global_row(svc: &TaskService, max_agents: i64) -> Result<()> {
    run(svc.db, "INSERT OR IGNORE INTO board_settings (project_id, max_agents) VALUES (?, ?)", &[&GLOBAL_SETTINGS_KEY, &max_agents])?;
    Ok(())
}

fn set_global(svc: &TaskService, column: &str, value: &dyn topics_server_core::rusqlite::ToSql) -> Result<()> {
    run(svc.db, &format!("UPDATE board_settings SET {column} = ? WHERE project_id = ?"), &[value, &GLOBAL_SETTINGS_KEY])?;
    Ok(())
}

pub(crate) fn set_global_auto_dispatch(svc: &TaskService, on: bool) -> Result<bool> {
    let _ = run(svc.db, "UPDATE app_settings SET auto_dispatch = ?", &[&i64::from(on)]);
    seed_global_row(svc, 2)?;
    Ok(read_global_dispatch(svc.db))
}

pub(crate) fn get_global_cap(svc: &TaskService) -> Result<Value> {
    Ok(svc.ports.read_global_cap(svc.db))
}

pub(crate) fn set_global_cap(svc: &TaskService, patch: &Value) -> Result<Value> {
    seed_global_row(svc, 3)?;
    if let Some(auto) = patch.get("auto").and_then(Value::as_bool) {
        set_global(svc, "max_agents_auto", &i64::from(auto))?;
    }
    if let Some(max) = patch.get("max").and_then(Value::as_f64) {
        set_global(svc, "max_agents", &clamp_global_cap(max))?;
    }
    if let Some(mode) = patch.get("mode") {
        set_global(svc, "max_agents_mode", &if mode == "resources" { "resources" } else { "count" })?;
    }
    if let Some(share) = patch.get("budgetShare") {
        set_global(svc, "machine_budget_share", &svc.ports.budget_share(share.as_f64()))?;
    }
    get_global_cap(svc)
}

fn spend_caps(caps: (i64, i64)) -> Value {
    json!({ "perTaskCents": caps.0, "perDayCents": caps.1 })
}

pub(crate) fn get_spend_caps(svc: &TaskService) -> Result<Value> {
    Ok(spend_caps(svc.ports.read_spend_caps(svc.db)))
}

pub(crate) fn set_spend_caps(svc: &TaskService, patch: &Value) -> Result<Value> {
    seed_global_row(svc, 3)?;
    for (key, column) in [("perTaskCents", "agent_cost_cap_cents"), ("perDayCents", "agent_cost_cap_cents_24h")] {
        if let Some(value) = patch.get(key) {
            // Zero is the only value with a meaning (off); a negative one counts as zero.
            let cents = value.as_f64().filter(|v| v.is_finite()).unwrap_or(0.0).trunc().max(0.0) as i64;
            set_global(svc, column, &cents)?;
        }
    }
    get_spend_caps(svc)
}

pub(crate) fn project_paused(svc: &TaskService, project_id: Option<&str>) -> Result<bool> {
    Ok(svc.ports.project_is_paused(svc.db, project_id))
}

pub(crate) fn get_checks_mem_floor_gb(svc: &TaskService) -> Result<f64> {
    Ok(svc.ports.read_checks_mem_floor_gb(svc.db))
}

pub(crate) fn set_checks_mem_floor_gb(svc: &TaskService, gb: f64) -> Result<f64> {
    seed_global_row(svc, 3)?;
    set_global(svc, "checks_mem_floor_gb", &svc.ports.clamp_checks_mem_floor(gb))?;
    get_checks_mem_floor_gb(svc)
}

/// Cents and unpriced tokens of the ledger, in two cuts.
pub(crate) fn agent_spend(svc: &TaskService) -> Result<Value> {
    let since = js::iso_time(ms_of(&svc.ports.now()).unwrap_or(0) - DAY_MS);
    let sum = "SELECT COALESCE(SUM(cents), 0) AS c, COALESCE(SUM(unpriced_cost_tokens), 0) AS u FROM agent_spend";
    let cut = |row: Option<Row>| {
        let read = |key: &str| row.as_ref().and_then(|r| real(r, key)).unwrap_or(0.0).trunc().max(0.0) as i64;
        (read("c"), read("u"))
    };
    let both = || -> topics_server_core::rusqlite::Result<((i64, i64), (i64, i64))> {
        Ok((cut(one(svc.db, &format!("{sum} WHERE at >= ?"), &[&since])?), cut(one(svc.db, sum, &[])?)))
    };
    let ((day, day_tokens), (total, total_tokens)) = both().unwrap_or_default();
    Ok(json!({ "cents24h": day, "centsTotal": total, "unpricedCostTokens24h": day_tokens, "unpricedCostTokensTotal": total_tokens }))
}

/// The tokens behind the last 24 hours of spend: a priced row counts as its
/// cents at its own card's tokens per cent, an unpriced one as itself.
pub(crate) fn agent_tokens_24h(svc: &TaskService) -> Result<f64> {
    let since = js::iso_time(ms_of(&svc.ports.now()).unwrap_or(0) - DAY_MS);
    let sum = "SELECT SUM(COALESCE(s.cents * 1.0 * t.agent_tokens / NULLIF(t.agent_cost_cents, 0), 0) + s.unpriced_cost_tokens) AS n \
               FROM agent_spend s LEFT JOIN tasks t ON t.id = s.task_id WHERE s.at >= ?";
    let found = one(svc.db, sum, &[&since]).ok().flatten();
    Ok(found.as_ref().and_then(|r| real(r, "n")).unwrap_or(0.0).round().max(0.0))
}

/// When the rows still inside the window will sum to less than the cap.
pub(crate) fn agent_spend_clears_at(svc: &TaskService, cap_cents: f64) -> Result<Option<f64>> {
    let since = js::iso_time(ms_of(&svc.ports.now()).unwrap_or(0) - DAY_MS);
    let Ok(found) = rows(svc.db, "SELECT at, cents FROM agent_spend WHERE at >= ? ORDER BY at", &[&since]) else { return Ok(None) };
    let cents = |r: &Row| real(r, "cents").unwrap_or(0.0);
    let mut inside: f64 = found.iter().map(cents).sum();
    if inside < cap_cents {
        return Ok(None);
    }
    for row in &found {
        inside -= cents(row);
        if inside < cap_cents {
            return Ok(text(row, "at").and_then(|at| ms_of(&at)).map(|at| (at + DAY_MS) as f64));
        }
    }
    Ok(None)
}
