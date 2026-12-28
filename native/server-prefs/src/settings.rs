//! The `app_settings` row of `server/routes/app-settings.ts` and
//! `server/services/app-settings.ts`. The live effects of a write (providers,
//! Discord presence, caches) belong to whoever calls `update`.

use rusqlite::Connection;
use serde_json::{json, Map, Value};

use crate::{db, js};

/// The wire name, the column, and whether the column holds a boolean. In the
/// order Bun answers them.
const FIELDS: &[(&str, &str, bool)] = &[
    ("aiProvider", "ai_provider", false),
    ("claudeModel", "claude_model", false),
    ("claudeMaxTokens", "claude_max_tokens", false),
    ("claudeEffort", "claude_effort", false),
    ("openaiModel", "openai_model", false),
    ("openaiMaxTokens", "openai_max_tokens", false),
    ("codexModel", "codex_model", false),
    ("codexReasoningEffort", "codex_reasoning_effort", false),
    ("museModel", "muse_model", false),
    ("claudeCodePermissionMode", "claude_code_permission_mode", false),
    ("codexApprovalMode", "codex_approval_mode", false),
    ("claudeCodeEnabled", "claude_code_enabled", true),
    ("outputLanguage", "output_language", false),
    ("discordPresenceEnabled", "discord_presence_enabled", true),
    ("discordDetailLevel", "discord_detail_level", false),
    ("agentRuntime", "agent_runtime", false),
    ("profilePublishCost", "profile_publish_cost", true),
    ("profileShareToken", "profile_share_token", false),
    ("turnCheckpointsEnabled", "turn_checkpoints_enabled", true),
    ("keepAwakeEnabled", "keep_awake_enabled", true),
    ("heatControlEnabled", "heat_control_enabled", true),
    ("preJobAwakeMinutes", "pre_job_awake_minutes", false),
    ("scheduleWakeEnabled", "schedule_wake_enabled", true),
    ("calendarEnabled", "calendar_enabled", true),
    ("calendarFeedUrl", "calendar_feed_url", false),
    ("calendarRefreshMinutes", "calendar_refresh_minutes", false),
    ("calendarHorizonDays", "calendar_horizon_days", false),
    ("browserStoreCacheReapEnabled", "browser_store_cache_reap_enabled", true),
    ("browserStoreReapEnabled", "browser_store_reap_enabled", true),
    ("browserStoreReapAfterDays", "browser_store_reap_after_days", false),
    ("agentBinPaths", "agent_bin_paths", false),
    ("firstRunDoneAt", "first_run_done_at", false),
    ("securityAlertsProjectId", "security_alerts_project_id", false),
    ("topicsCheck", "topics_check_json", false),
    ("scheduledDelivery", "scheduled_delivery_json", false),
    ("mailboxes", "mailboxes_json", false),
    ("worktreeRoot", "worktree_root", false),
    ("worktreeMaxPerProject", "worktree_max_per_project", false),
    ("worktreeDiskFloorGb", "worktree_disk_floor_gb", false),
    ("cargoTargetMode", "cargo_target_mode", false),
    ("gcForeign", "gc_foreign", false),
    ("worktreeGcMode", "worktree_gc_mode", false),
    ("worktreeAbandonDays", "worktree_abandon_days", false),
    ("claudeWorktreeHooks", "claude_worktree_hooks", false),
    ("worktreeQuarantineDays", "worktree_quarantine_days", false),
    ("commandMaxMinutes", "command_max_minutes", false),
    ("timeZone", "time_zone", false),
    ("productionCheckout", "production_checkout", false),
    ("quotaDefaultLimit", "quota_default_limit", false),
    ("quotaDefaultUnit", "quota_default_unit", false),
    ("subagentCapUnit", "subagent_cap_unit", false),
    ("subagentChildCap", "subagent_child_cap", false),
    ("subagentChainCap", "subagent_chain_cap", false),
    ("subagentParentCap", "subagent_parent_cap", false),
    ("taskSubagentModel", "task_subagent_model", false),
    ("sessionDefaultProvider", "session_default_provider", false),
    ("sessionDefaultModel", "session_default_model", false),
    ("sessionDefaultEffort", "session_default_effort", false),
    ("sessionDefaultFast", "session_default_fast", true),
    ("ownerNames", "owner_names_json", false),
    ("reservedAskClasses", "reserved_ask_classes_json", false),
    ("dockCount", "dock_count", false),
    ("finishedSeenAfterHours", "finished_seen_after_hours", false),
    ("finishedSessionPhrases", "finished_session_phrases", false),
    ("relayedTurnOpenings", "relayed_turn_openings", false),
    ("decisionMarkers", "decision_markers", false),
    ("machineHealth", "machine_health_json", false),
    ("processReaper", "process_reaper_json", false),
    ("agentDeletableFolders", "agent_deletable_folders", false),
    ("defaultPermissionPolicy", "default_permission_policy", false),
    ("memGateCompressorPct", "mem_gate_compressor_pct", false),
    ("memGatePressureLevel", "mem_gate_pressure_level", false),
    ("memGateFreeMb", "mem_gate_free_mb", false),
    ("memGateSwapGrowthMb", "mem_gate_swap_growth_mb", false),
    ("memGateSwapGrowthMin", "mem_gate_swap_growth_min", false),
];

const NEWER_COLUMNS: [&str; 5] = ["worktree_gc_mode", "default_permission_policy", "heat_control_enabled", "relayed_turn_openings", "decision_markers"];

/// `readAppSettings`: the single row, all null when it is not there. A read that
/// fails is an error, never a row of nulls: null means "never touched".
pub fn read(db: &Connection) -> rusqlite::Result<Map<String, Value>> {
    // A database from before the newest migrations reads them as never touched.
    let there = db::rows(db, "SELECT name FROM pragma_table_info('app_settings')", [])?;
    let columns: Vec<String> = FIELDS
        .iter()
        .map(|f| if NEWER_COLUMNS.contains(&f.1) && !there.iter().any(|r| r[0] == f.1) { format!("NULL AS {}", f.1) } else { f.1.to_string() })
        .collect();
    let row = db::rows(db, &format!("SELECT {} FROM app_settings WHERE id = 1", columns.join(", ")), [])?.pop();
    Ok(FIELDS
        .iter()
        .enumerate()
        .map(|(i, (name, _, boolean))| {
            let value = match row.as_ref().map(|r| &r[i]) {
                None | Some(Value::Null) => Value::Null,
                Some(v) if *boolean => Value::Bool(v.as_f64() == Some(1.0)),
                Some(v) => v.clone(),
            };
            (name.to_string(), value)
        })
        .collect())
}

/// `GET /api/app-settings`.
pub fn app_settings(db: &Connection) -> rusqlite::Result<Value> {
    Ok(json!({ "settings": read(db)? }))
}

/// `updateAppSettings`: only the keys of `patch` change, `null` clears one.
pub fn update(db: &Connection, patch: &Map<String, Value>, now_iso: &str) -> rusqlite::Result<()> {
    let mut sets = Vec::new();
    let mut values: Vec<rusqlite::types::Value> = Vec::new();
    for (name, column, boolean) in FIELDS {
        let Some(value) = patch.get(*name) else { continue };
        sets.push(format!("{column} = ?"));
        values.push(match value {
            Value::Null => rusqlite::types::Value::Null,
            v if *boolean => i64::from(v.as_bool().unwrap_or(false)).into(),
            v => crate::db::bound(v)?,
        });
    }
    if sets.is_empty() {
        return Ok(());
    }
    sets.push("updated_at = ?".into());
    values.push(now_iso.to_string().into());
    db.execute(&format!("UPDATE app_settings SET {} WHERE id = 1", sets.join(", ")), rusqlite::params_from_iter(values))?;
    Ok(())
}

/// `server/lib/subagent-launch.ts`.
const SUBAGENT_MODELS: [&str; 5] = ["inherit", "sonnet", "opus", "fable", "haiku"];

/// `GET /api/session-defaults`: the global layer alone, so app and result are one.
pub fn session_defaults(db: &Connection) -> rusqlite::Result<Value> {
    let s = read(db)?;
    let subagent = match s.get("taskSubagentModel") {
        None | Some(Value::Null) => None,
        Some(Value::String(raw)) => Some(js::trim(raw).to_lowercase()).filter(|m| SUBAGENT_MODELS.contains(&m.as_str())),
        // Bun calls `trim` on it and fails: its answer, not ours.
        Some(_) => return Err(rusqlite::Error::InvalidQuery),
    };
    let app = json!({
        "provider": s.get("sessionDefaultProvider"),
        "model": s.get("sessionDefaultModel"),
        "effort": s.get("sessionDefaultEffort"),
        "fast": s.get("sessionDefaultFast"),
        "subagentModel": subagent,
    });
    Ok(json!({ "app": app, "project": null, "defaults": app }))
}

#[cfg(test)]
mod newer_column_tests {
    use super::*;

    fn database(extra: &str) -> Connection {
        let db = Connection::open_in_memory().unwrap();
        let old: Vec<&str> = FIELDS.iter().map(|f| f.1).filter(|c| !NEWER_COLUMNS.contains(c)).collect();
        db.execute_batch(&format!("CREATE TABLE app_settings (id INTEGER, updated_at TEXT, {}); INSERT INTO app_settings (id) VALUES (1); {extra}", old.join(", "))).unwrap();
        db
    }

    #[test]
    fn the_newer_columns_are_null_until_their_migration_and_kept_after_it() {
        let old = read(&database("")).unwrap();
        assert_eq!((&old["worktreeGcMode"], &old["defaultPermissionPolicy"]), (&Value::Null, &Value::Null));
        let new = database("ALTER TABLE app_settings ADD COLUMN worktree_gc_mode TEXT; ALTER TABLE app_settings ADD COLUMN default_permission_policy TEXT;");
        let patch = Map::from_iter([("worktreeGcMode".to_string(), "remove".into()), ("defaultPermissionPolicy".to_string(), "ask".into())]);
        update(&new, &patch, "2026-01-01T00:00:00.000Z").unwrap();
        let read = read(&new).unwrap();
        assert_eq!((&read["worktreeGcMode"], &read["defaultPermissionPolicy"]), (&Value::from("remove"), &Value::from("ask")));
    }
}
