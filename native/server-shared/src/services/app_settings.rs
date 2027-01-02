//! `server/services/app-settings.ts`: the single row of `app_settings`, and
//! `setting ?? env ?? default` for each knob in it.
//!
//! Writes one table: `app_settings`.

use serde_json::{Map, Value};
use topics_server_core::js;
use topics_server_core::rusqlite::types::{Value as Sql, ValueRef};
use topics_server_core::rusqlite::{params_from_iter, Connection, OptionalExtension};

use crate::api::{env_value, Env};
use crate::ports::{Choice, Dial, SettingsRules};
use crate::shared::ask_class::parse_reserved_ask_classes;
use crate::shared::subagent_models::SUBAGENT_MODELS;
use crate::shared::types::{AgentRuntime, DiscordDetailLevel, OutputLanguage, DEFAULT_AGENT_RUNTIME};
use crate::shared::waits_on_person::parse_owner_names;

/// The tables [`update_app_settings`] writes.
pub const OWNED_TABLES: &[&str] = &["app_settings"];

/// A number column as SQLite holds it: a number, or whatever was written by hand.
pub type Num = Option<Value>;

macro_rules! column_type {
    (text) => { Option<String> };
    (num) => { Num };
    (flag) => { Option<bool> };
}

macro_rules! column_read {
    (text, $v:expr) => {
        read_text($v)
    };
    (num, $v:expr) => {
        read_value($v)
    };
    (flag, $v:expr) => {
        read_flag($v)
    };
}

macro_rules! is_flag {
    (flag) => {
        true
    };
    ($other:ident) => {
        false
    };
}

macro_rules! settings {
    ($($field:ident: $kind:ident => $key:literal, $column:literal,)*) => {
        /// The stored row; `None` is "never touched".
        #[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
        #[serde(rename_all = "camelCase", default)]
        pub struct AppSettings {
            $(pub $field: column_type!($kind),)*
        }

        /// JS key, SQL column, whether it is a boolean: the allowlist of writable settings.
        const COLUMNS: &[(&str, &str, bool)] = &[$(($key, $column, is_flag!($kind)),)*];

        fn from_row(row: &topics_server_core::rusqlite::Row<'_>) -> topics_server_core::rusqlite::Result<AppSettings> {
            Ok(AppSettings { $($field: column_read!($kind, row.get_ref($column)?),)* })
        }
    };
}

settings! {
    ai_provider: text => "aiProvider", "ai_provider",
    claude_model: text => "claudeModel", "claude_model",
    claude_max_tokens: num => "claudeMaxTokens", "claude_max_tokens",
    claude_effort: text => "claudeEffort", "claude_effort",
    openai_model: text => "openaiModel", "openai_model",
    openai_max_tokens: num => "openaiMaxTokens", "openai_max_tokens",
    codex_model: text => "codexModel", "codex_model",
    codex_reasoning_effort: text => "codexReasoningEffort", "codex_reasoning_effort",
    muse_model: text => "museModel", "muse_model",
    claude_code_permission_mode: text => "claudeCodePermissionMode", "claude_code_permission_mode",
    codex_approval_mode: text => "codexApprovalMode", "codex_approval_mode",
    claude_code_enabled: flag => "claudeCodeEnabled", "claude_code_enabled",
    output_language: text => "outputLanguage", "output_language",
    discord_presence_enabled: flag => "discordPresenceEnabled", "discord_presence_enabled",
    discord_detail_level: text => "discordDetailLevel", "discord_detail_level",
    agent_runtime: text => "agentRuntime", "agent_runtime",
    profile_publish_cost: flag => "profilePublishCost", "profile_publish_cost",
    profile_share_token: text => "profileShareToken", "profile_share_token",
    turn_checkpoints_enabled: flag => "turnCheckpointsEnabled", "turn_checkpoints_enabled",
    keep_awake_enabled: flag => "keepAwakeEnabled", "keep_awake_enabled",
    heat_control_enabled: flag => "heatControlEnabled", "heat_control_enabled",
    pre_job_awake_minutes: num => "preJobAwakeMinutes", "pre_job_awake_minutes",
    schedule_wake_enabled: flag => "scheduleWakeEnabled", "schedule_wake_enabled",
    calendar_enabled: flag => "calendarEnabled", "calendar_enabled",
    calendar_feed_url: text => "calendarFeedUrl", "calendar_feed_url",
    calendar_refresh_minutes: num => "calendarRefreshMinutes", "calendar_refresh_minutes",
    calendar_horizon_days: num => "calendarHorizonDays", "calendar_horizon_days",
    browser_store_cache_reap_enabled: flag => "browserStoreCacheReapEnabled", "browser_store_cache_reap_enabled",
    browser_store_reap_enabled: flag => "browserStoreReapEnabled", "browser_store_reap_enabled",
    browser_store_reap_after_days: num => "browserStoreReapAfterDays", "browser_store_reap_after_days",
    agent_bin_paths: text => "agentBinPaths", "agent_bin_paths",
    first_run_done_at: text => "firstRunDoneAt", "first_run_done_at",
    security_alerts_project_id: text => "securityAlertsProjectId", "security_alerts_project_id",
    topics_check: text => "topicsCheck", "topics_check_json",
    scheduled_delivery: text => "scheduledDelivery", "scheduled_delivery_json",
    mailboxes: text => "mailboxes", "mailboxes_json",
    worktree_root: text => "worktreeRoot", "worktree_root",
    worktree_max_per_project: num => "worktreeMaxPerProject", "worktree_max_per_project",
    worktree_disk_floor_gb: num => "worktreeDiskFloorGb", "worktree_disk_floor_gb",
    cargo_target_mode: text => "cargoTargetMode", "cargo_target_mode",
    gc_foreign: text => "gcForeign", "gc_foreign",
    worktree_gc_mode: text => "worktreeGcMode", "worktree_gc_mode",
    worktree_abandon_days: num => "worktreeAbandonDays", "worktree_abandon_days",
    claude_worktree_hooks: text => "claudeWorktreeHooks", "claude_worktree_hooks",
    worktree_quarantine_days: num => "worktreeQuarantineDays", "worktree_quarantine_days",
    command_max_minutes: num => "commandMaxMinutes", "command_max_minutes",
    time_zone: text => "timeZone", "time_zone",
    production_checkout: text => "productionCheckout", "production_checkout",
    quota_default_limit: num => "quotaDefaultLimit", "quota_default_limit",
    quota_default_unit: text => "quotaDefaultUnit", "quota_default_unit",
    subagent_cap_unit: text => "subagentCapUnit", "subagent_cap_unit",
    subagent_child_cap: num => "subagentChildCap", "subagent_child_cap",
    subagent_chain_cap: num => "subagentChainCap", "subagent_chain_cap",
    subagent_parent_cap: num => "subagentParentCap", "subagent_parent_cap",
    task_subagent_model: text => "taskSubagentModel", "task_subagent_model",
    session_default_provider: text => "sessionDefaultProvider", "session_default_provider",
    session_default_model: text => "sessionDefaultModel", "session_default_model",
    session_default_effort: text => "sessionDefaultEffort", "session_default_effort",
    session_default_fast: flag => "sessionDefaultFast", "session_default_fast",
    owner_names: text => "ownerNames", "owner_names_json",
    reserved_ask_classes: text => "reservedAskClasses", "reserved_ask_classes_json",
    dock_count: text => "dockCount", "dock_count",
    finished_seen_after_hours: num => "finishedSeenAfterHours", "finished_seen_after_hours",
    finished_session_phrases: text => "finishedSessionPhrases", "finished_session_phrases",
    relayed_turn_openings: text => "relayedTurnOpenings", "relayed_turn_openings",
    decision_markers: text => "decisionMarkers", "decision_markers",
    machine_health: text => "machineHealth", "machine_health_json",
    process_reaper: text => "processReaper", "process_reaper_json",
    agent_deletable_folders: text => "agentDeletableFolders", "agent_deletable_folders",
    default_permission_policy: text => "defaultPermissionPolicy", "default_permission_policy",
    mem_gate_compressor_pct: num => "memGateCompressorPct", "mem_gate_compressor_pct",
    mem_gate_pressure_level: num => "memGatePressureLevel", "mem_gate_pressure_level",
    mem_gate_free_mb: num => "memGateFreeMb", "mem_gate_free_mb",
    mem_gate_swap_growth_mb: num => "memGateSwapGrowthMb", "mem_gate_swap_growth_mb",
    mem_gate_swap_growth_min: num => "memGateSwapGrowthMin", "mem_gate_swap_growth_min",
}

/// The keys in the order the TypeScript writes them in an `UPDATE`.
const WRITE_ORDER: &[&str] = &[
    "aiProvider",
    "claudeModel",
    "claudeMaxTokens",
    "claudeEffort",
    "openaiModel",
    "openaiMaxTokens",
    "codexModel",
    "codexReasoningEffort",
    "museModel",
    "claudeCodePermissionMode",
    "codexApprovalMode",
    "claudeCodeEnabled",
    "outputLanguage",
    "discordPresenceEnabled",
    "discordDetailLevel",
    "agentRuntime",
    "profilePublishCost",
    "profileShareToken",
    "turnCheckpointsEnabled",
    "keepAwakeEnabled",
    "heatControlEnabled",
    "preJobAwakeMinutes",
    "scheduleWakeEnabled",
    "calendarEnabled",
    "calendarFeedUrl",
    "calendarRefreshMinutes",
    "calendarHorizonDays",
    "browserStoreCacheReapEnabled",
    "browserStoreReapEnabled",
    "browserStoreReapAfterDays",
    "agentBinPaths",
    "firstRunDoneAt",
    "securityAlertsProjectId",
    "topicsCheck",
    "scheduledDelivery",
    "mailboxes",
    "worktreeRoot",
    "worktreeMaxPerProject",
    "worktreeDiskFloorGb",
    "cargoTargetMode",
    "gcForeign",
    "worktreeGcMode",
    "worktreeAbandonDays",
    "claudeWorktreeHooks",
    "worktreeQuarantineDays",
    "commandMaxMinutes",
    "timeZone",
    "productionCheckout",
    "quotaDefaultLimit",
    "quotaDefaultUnit",
    "subagentCapUnit",
    "subagentChildCap",
    "subagentChainCap",
    "subagentParentCap",
    "taskSubagentModel",
    "sessionDefaultProvider",
    "sessionDefaultModel",
    "sessionDefaultEffort",
    "sessionDefaultFast",
    "ownerNames",
    "reservedAskClasses",
    "dockCount",
    "finishedSeenAfterHours",
    "finishedSessionPhrases",
    "relayedTurnOpenings",
    "decisionMarkers",
    "machineHealth",
    "processReaper",
    "agentDeletableFolders",
    "memGateCompressorPct",
    "memGatePressureLevel",
    "memGateFreeMb",
    "memGateSwapGrowthMb",
    "memGateSwapGrowthMin",
];

fn read_value(v: ValueRef<'_>) -> Option<Value> {
    match v {
        ValueRef::Null => None,
        ValueRef::Integer(n) => Some(n.into()),
        ValueRef::Real(n) => Some(serde_json::Number::from_f64(n).map_or(Value::Null, Value::Number)),
        ValueRef::Text(t) | ValueRef::Blob(t) => Some(String::from_utf8_lossy(t).into_owned().into()),
    }
}

fn read_text(v: ValueRef<'_>) -> Option<String> {
    read_value(v).map(|v| match v {
        Value::String(s) => s,
        other => js::stringify(&other),
    })
}

/// `x == null ? null : x === 1`.
fn read_flag(v: ValueRef<'_>) -> Option<bool> {
    match v {
        ValueRef::Null => None,
        ValueRef::Integer(n) => Some(n == 1),
        ValueRef::Real(n) => Some(n == 1.0),
        _ => Some(false),
    }
}

const NEWER_COLUMNS: [&str; 5] = ["worktree_gc_mode", "default_permission_policy", "heat_control_enabled", "relayed_turn_openings", "decision_markers"];

/// The row, or an error when it cannot be read. A missing row is all-null.
pub fn read_app_settings(db: &Connection) -> topics_server_core::rusqlite::Result<AppSettings> {
    // A database from before the newest migrations reads them as never touched.
    let there: Vec<String> = db.prepare("SELECT name FROM pragma_table_info('app_settings')")?.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?;
    let columns: Vec<String> = COLUMNS
        .iter()
        .map(|c| if NEWER_COLUMNS.contains(&c.1) && !there.iter().any(|t| t == c.1) { format!("NULL AS {}", c.1) } else { c.1.to_string() })
        .collect();
    let sql = format!("SELECT {} FROM app_settings WHERE id = 1", columns.join(", "));
    Ok(db.query_row(&sql, [], from_row).optional()?.unwrap_or_default())
}

/// [`read_app_settings`], all-null when the read fails. Not for the wire.
pub fn get_app_settings(db: &Connection) -> AppSettings {
    read_app_settings(db).unwrap_or_default()
}

/// JavaScript truthiness.
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// How `bun:sqlite` binds a JSON value.
fn bind(v: &Value) -> Result<Sql, String> {
    Ok(match v {
        Value::Null => Sql::Null,
        Value::Bool(b) => Sql::Integer(i64::from(*b)),
        Value::Number(n) => {
            let f = n.as_f64().unwrap_or(f64::NAN);
            // An integer up to 2^52 is bound as one; -0 and the rest as a double.
            if f.fract() == 0.0 && f.abs() <= 4_503_599_627_370_496.0 && !(f == 0.0 && f.is_sign_negative()) {
                Sql::Integer(f as i64)
            } else {
                Sql::Real(f)
            }
        }
        Value::String(s) => Sql::Text(s.clone()),
        _ => return Err("Binding expected string, TypedArray, boolean, number, bigint or null".into()),
    })
}

/// Patch the row: only the keys in `patch` change, `null` clears one. `Err` is
/// what Bun would have thrown.
pub fn update_app_settings(db: &Connection, patch: &Map<String, Value>) -> Result<AppSettings, String> {
    let mut sets = Vec::new();
    let mut values = Vec::new();
    for key in WRITE_ORDER {
        let Some(value) = patch.get(*key) else { continue };
        let Some(&(_, column, flag)) = COLUMNS.iter().find(|c| c.0 == *key) else { continue };
        sets.push(format!("{column} = ?"));
        values.push(match value {
            v if flag && !v.is_null() => Sql::Integer(i64::from(truthy(v))),
            v => bind(v)?,
        });
    }
    if !sets.is_empty() {
        sets.push("updated_at = ?".into());
        values.push(Sql::Text(js::iso_time(js::now_ms())));
        let sql = format!("UPDATE app_settings SET {} WHERE id = 1", sets.join(", "));
        db.execute(&sql, params_from_iter(values)).map_err(|e| e.to_string())?;
    }
    Ok(get_app_settings(db))
}

/// The white space `String.prototype.trim` strips (no U+0085, with the BOM).
pub(crate) fn js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(js_space)
}

/// `Number(string)`.
pub(crate) fn js_number(s: &str) -> f64 {
    let s = js_trim(s);
    if s.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if s.get(..2).is_some_and(|p| p.eq_ignore_ascii_case(prefix)) {
            let digits = &s[2..];
            if digits.is_empty() {
                return f64::NAN;
            }
            return digits.chars().try_fold(0.0, |n, c| Some(n * f64::from(radix) + f64::from(c.to_digit(radix)?))).unwrap_or(f64::NAN);
        }
    }
    let unsigned = s.strip_prefix(['+', '-']).unwrap_or(s);
    if unsigned == "Infinity" {
        return if s.starts_with('-') { f64::NEG_INFINITY } else { f64::INFINITY };
    }
    // Rust also reads `inf` and `nan`, JavaScript does not.
    if unsigned.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-')) {
        s.parse().unwrap_or(f64::NAN)
    } else {
        f64::NAN
    }
}

/// `parseInt(string, 10)`.
pub(crate) fn js_parse_int(s: &str) -> f64 {
    let s = s.trim_start_matches(js_space);
    let (sign, rest) = match s.strip_prefix('-') {
        Some(rest) => (-1.0, rest),
        None => (1.0, s.strip_prefix('+').unwrap_or(s)),
    };
    let digits = &rest[..rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len())];
    digits.parse::<f64>().map_or(f64::NAN, |n| sign * n)
}

fn number_of(n: &Num) -> Option<f64> {
    n.as_ref().and_then(Value::as_f64)
}

fn first_non_empty(setting: Option<&str>, env: &Env, name: &str) -> Option<String> {
    setting.filter(|v| !v.is_empty()).or_else(|| env_value(env, name)).map(str::to_string)
}

pub fn resolve_ai_provider(s: &AppSettings, env: &Env) -> Option<String> {
    first_non_empty(s.ai_provider.as_deref(), env, "AI_PROVIDER")
}

pub fn resolve_claude_model(s: &AppSettings, env: &Env) -> Option<String> {
    first_non_empty(s.claude_model.as_deref(), env, "CLAUDE_MODEL")
}

/// `CLAUDE_CODE_MODEL` is a deprecated alias, honoured with a warning.
pub fn resolve_claude_code_model(s: &AppSettings, env: &Env, rules: &dyn SettingsRules) -> Option<String> {
    if let Some(model) = s.claude_model.as_deref().filter(|v| !v.is_empty()) {
        return Some(model.to_string());
    }
    if let Some(legacy) = env_value(env, "CLAUDE_CODE_MODEL") {
        rules.warn_deprecated_env("CLAUDE_CODE_MODEL", "CLAUDE_MODEL");
        return Some(legacy.to_string());
    }
    env_value(env, "CLAUDE_MODEL").map(str::to_string)
}

/// NaN when the value in force is not a number.
fn max_tokens(setting: &Num, env: &Env, name: &str) -> Option<f64> {
    match setting {
        Some(v) => Some(v.as_f64().unwrap_or(f64::NAN)),
        None => env_value(env, name).map(js_parse_int),
    }
}

pub fn resolve_claude_max_tokens(s: &AppSettings, env: &Env) -> Option<f64> {
    max_tokens(&s.claude_max_tokens, env, "CLAUDE_MAX_TOKENS")
}

pub fn resolve_openai_model(s: &AppSettings, env: &Env) -> Option<String> {
    first_non_empty(s.openai_model.as_deref(), env, "OPENAI_MODEL")
}

pub fn resolve_openai_max_tokens(s: &AppSettings, env: &Env) -> Option<f64> {
    max_tokens(&s.openai_max_tokens, env, "OPENAI_MAX_TOKENS")
}

pub fn resolve_codex_model(s: &AppSettings, env: &Env) -> Option<String> {
    first_non_empty(s.codex_model.as_deref(), env, "CODEX_MODEL")
}

pub fn resolve_muse_model(s: &AppSettings, env: &Env) -> Option<String> {
    first_non_empty(s.muse_model.as_deref(), env, "MUSE_MODEL")
}

pub fn resolve_claude_code_permission_mode(s: &AppSettings, env: &Env) -> Option<String> {
    first_non_empty(s.claude_code_permission_mode.as_deref(), env, "CLAUDE_CODE_PERMISSION_MODE")
}

fn approval_mode(raw: Option<String>, whose: &str) -> Option<String> {
    let raw = raw?;
    if raw == "auto" || raw == "full-access" {
        return Some(raw);
    }
    eprintln!("[app-settings] Ignoring invalid {whose} approval mode '{raw}' (expected 'auto' | 'full-access')");
    None
}

/// Env only: there is no Settings knob.
pub fn resolve_muse_approval_mode(env: &Env) -> Option<String> {
    approval_mode(first_non_empty(None, env, "MUSE_APPROVAL_MODE"), "Muse")
}

pub fn resolve_codex_approval_mode(s: &AppSettings, env: &Env) -> Option<String> {
    approval_mode(first_non_empty(s.codex_approval_mode.as_deref(), env, "CODEX_APPROVAL_MODE"), "Codex")
}

pub fn resolve_claude_code_enabled(s: &AppSettings, env: &Env) -> bool {
    s.claude_code_enabled.unwrap_or_else(|| env.get("CLAUDE_CODE_ENABLED").is_some_and(|v| v == "true"))
}

pub fn setting_claude_effort(s: &AppSettings) -> Option<String> {
    s.claude_effort.clone()
}

pub fn setting_codex_reasoning_effort(s: &AppSettings) -> Option<String> {
    s.codex_reasoning_effort.clone()
}

/// The stored word, trimmed and lowercased, when the list has it.
fn known(raw: Option<&str>, has: impl Fn(&str) -> bool) -> Option<String> {
    let raw = js_trim(raw.unwrap_or("")).to_lowercase();
    has(&raw).then_some(raw)
}

pub fn resolve_output_language(s: &AppSettings) -> String {
    known(s.output_language.as_deref(), |w| OutputLanguage::parse(w).is_some()).unwrap_or_else(|| "auto".into())
}

pub fn resolve_discord_presence_enabled(s: &AppSettings) -> bool {
    s.discord_presence_enabled == Some(true)
}

pub fn resolve_discord_detail_level(s: &AppSettings) -> String {
    known(s.discord_detail_level.as_deref(), |w| DiscordDetailLevel::parse(w).is_some()).unwrap_or_else(|| "activity".into())
}

/// Nobody wrote anything: the default. Something unreadable was written: `cli`.
pub fn resolve_agent_runtime(s: &AppSettings, env: &Env) -> String {
    let written = s.agent_runtime.as_ref().or_else(|| env.get("TOPICS_AGENT_RUNTIME"));
    match written.filter(|w| !js_trim(w).is_empty()) {
        None => DEFAULT_AGENT_RUNTIME.as_str().to_string(),
        Some(word) => known(Some(word), |w| AgentRuntime::parse(w).is_some()).unwrap_or_else(|| "cli".into()),
    }
}

pub fn resolve_turn_checkpoints_enabled(s: &AppSettings) -> bool {
    s.turn_checkpoints_enabled == Some(true)
}

pub fn resolve_keep_awake_enabled(s: &AppSettings) -> bool {
    s.keep_awake_enabled != Some(false)
}

pub fn resolve_pre_job_awake_minutes(s: &AppSettings, rules: &dyn SettingsRules) -> f64 {
    rules.normalize_pre_job_awake_minutes(number_of(&s.pre_job_awake_minutes))
}

pub fn resolve_schedule_wake_enabled(s: &AppSettings) -> bool {
    s.schedule_wake_enabled == Some(true)
}

pub fn resolve_task_subagent_model(s: &AppSettings) -> Option<String> {
    let raw = js_trim(s.task_subagent_model.as_deref().unwrap_or(""));
    if raw.is_empty() {
        return None;
    }
    known(Some(raw), |w| SUBAGENT_MODELS.contains(&w))
}

pub fn resolve_worktree_root_setting(s: &AppSettings, rules: &dyn SettingsRules) -> Option<String> {
    s.worktree_root.as_deref().filter(|raw| !js_trim(raw).is_empty()).and_then(|raw| rules.normalize_worktree_root(raw))
}

pub fn resolve_worktree_max_per_project(s: &AppSettings, rules: &dyn SettingsRules) -> f64 {
    rules.clamp_dial(Dial::WorktreeMaxPerProject, number_of(&s.worktree_max_per_project))
}

pub fn resolve_worktree_disk_floor_gb(s: &AppSettings, rules: &dyn SettingsRules) -> f64 {
    rules.clamp_dial(Dial::WorktreeDiskFloorGb, number_of(&s.worktree_disk_floor_gb))
}

/// `MacMemoryPressureThresholds` of `services/mac-memory-pressure-gate.ts`.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
pub struct MacMemoryGateThresholds {
    #[serde(rename = "pressureLevel")]
    pub pressure_level: f64,
    #[serde(rename = "freeMB")]
    pub free_mb: f64,
    #[serde(rename = "compressorPct")]
    pub compressor_pct: f64,
    #[serde(rename = "swapGrowthMB")]
    pub swap_growth_mb: f64,
    #[serde(rename = "swapGrowthMin")]
    pub swap_growth_min: f64,
}

pub fn resolve_mac_memory_gate_thresholds(s: &AppSettings, rules: &dyn SettingsRules) -> MacMemoryGateThresholds {
    let dial = |dial, n: &Num| rules.clamp_dial(dial, number_of(n));
    MacMemoryGateThresholds {
        pressure_level: dial(Dial::MemGatePressureLevel, &s.mem_gate_pressure_level),
        free_mb: dial(Dial::MemGateFreeMb, &s.mem_gate_free_mb),
        compressor_pct: dial(Dial::MemGateCompressorPct, &s.mem_gate_compressor_pct),
        swap_growth_mb: dial(Dial::MemGateSwapGrowthMb, &s.mem_gate_swap_growth_mb),
        swap_growth_min: dial(Dial::MemGateSwapGrowthMin, &s.mem_gate_swap_growth_min),
    }
}

/// The stored word when the list has it, else the list's default.
fn chosen(raw: Option<&str>, choice: Choice, rules: &dyn SettingsRules) -> String {
    known(raw, |w| rules.choices(choice).iter().any(|c| c == w)).unwrap_or_else(|| rules.default_choice(choice))
}

pub fn resolve_cargo_target_mode(s: &AppSettings, rules: &dyn SettingsRules) -> String {
    chosen(s.cargo_target_mode.as_deref(), Choice::CargoTargetMode, rules)
}

pub fn resolve_gc_foreign(s: &AppSettings, rules: &dyn SettingsRules) -> String {
    chosen(s.gc_foreign.as_deref(), Choice::GcForeign, rules)
}

pub fn resolve_owner_names(s: &AppSettings) -> Vec<String> {
    s.owner_names.as_deref().map_or_else(Vec::new, |raw| parse_owner_names(&raw.into()))
}

pub fn resolve_reserved_ask_classes(s: &AppSettings) -> Vec<String> {
    let Some(raw) = s.reserved_ask_classes.as_deref() else { return Vec::new() };
    parse_reserved_ask_classes(&raw.into()).into_iter().map(str::to_string).collect()
}

pub const DEFAULT_COMMAND_MAX_MINUTES: f64 = 10.0;

/// Minutes a background command may run; 0 is no cap.
pub fn resolve_command_max_minutes(s: &AppSettings) -> f64 {
    match number_of(&s.command_max_minutes) {
        Some(n) if n.is_finite() && n >= 0.0 => n.floor().min(24.0 * 60.0),
        _ => DEFAULT_COMMAND_MAX_MINUTES,
    }
}

pub fn resolve_worktree_quarantine_days(s: &AppSettings, rules: &dyn SettingsRules) -> f64 {
    rules.clamp_dial(Dial::WorktreeQuarantineDays, number_of(&s.worktree_quarantine_days))
}

/// Setting, then `TOPICS_WORKTREE_ABANDON_DAYS`, then the default.
pub fn resolve_worktree_abandon_days(s: &AppSettings, env: &Env, rules: &dyn SettingsRules) -> f64 {
    let n = match &s.worktree_abandon_days {
        Some(stored) => stored.as_f64(),
        None => env.get("TOPICS_WORKTREE_ABANDON_DAYS").filter(|v| !js_trim(v).is_empty()).map(|v| js_number(v)).filter(|n| n.is_finite()),
    };
    rules.clamp_dial(Dial::WorktreeAbandonDays, n)
}

pub fn resolve_claude_worktree_hooks(s: &AppSettings, rules: &dyn SettingsRules) -> String {
    chosen(s.claude_worktree_hooks.as_deref(), Choice::ClaudeWorktreeHooks, rules)
}

#[cfg(test)]
mod newer_column_tests {
    use super::*;

    /// One missing column used to lose every setting: `get_app_settings` answers all-null on an error.
    #[test]
    fn a_database_before_the_newest_migrations_keeps_its_other_settings() {
        let old: Vec<&str> = COLUMNS.iter().map(|c| c.1).filter(|c| !NEWER_COLUMNS.contains(c)).collect();
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(&format!("CREATE TABLE app_settings (id INTEGER, {}); INSERT INTO app_settings (id, dock_count) VALUES (1, 'lit');", old.join(", "))).unwrap();
        let read = read_app_settings(&db).unwrap();
        assert_eq!((read.dock_count.as_deref(), read.decision_markers, read.heat_control_enabled), (Some("lit"), None, None));
        for since_december in ["heat_control_enabled", "relayed_turn_openings", "decision_markers"] {
            assert!(!old.contains(&since_december), "{since_december} came with a migration of its own");
        }
    }
}
