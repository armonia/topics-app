//! The rule of every field of `PUT /api/app-settings` (`FIELD_RULES`), the check
//! of the worktree root against this machine, and what counts as loosening a
//! guard on the agents.

mod worktree_root;

use topics_server_metering::schedule::deliver::settings::{parse_delivery_settings, DeliverySettings};
use std::path::PathBuf;

use serde_json::{json, Map, Value};
use topics_server_agents_around::agents::agent_guard_rank::{claude_mode_loosens, mode_rank, CODEX_MODE_RANK};
use topics_server_agents_around::agents::subagent_launch::SUBAGENT_MODELS;
use topics_server_agents_around::machine::deletable_folders::{normalize_erasable_folders, widens_erasable_folders, ErasableFolderFacts};
use topics_server_core::dirs;
use topics_server_prefs::js::{to_number, trim};
use topics_server_prompt::memory_gate as mem;
use topics_server_worktrees::lifecycle as worktrees;

const CLAUDE_EFFORTS: &[&str] = &["low", "medium", "high", "xhigh", "max"];
const CODEX_EFFORTS: &[&str] = &["none", "minimal", "low", "medium", "high", "xhigh", "ultra"];
const UNITS: &[&str] = &["pct", "points", "currency"];
const ASK_CLASSES: &[&str] = &["visual", "money", "public", "people", "irreversible", "decision", "technical", "system"];
use topics_server_shared::server::autonomy_mode::DEFAULT_PERMISSION_MODE;

/// What the validation reads of this computer.
pub struct Machine {
    pub home: PathBuf,
    /// The settings in force.
    pub current: Map<String, Value>,
    pub projects: Vec<String>,
    /// The registered providers; `None` when the registry is not wired.
    pub providers: Option<Vec<String>>,
}

enum Rule {
    Text,
    OneOf(&'static [&'static str]),
    Provider,
    Normalized(fn(&str, &Machine) -> Option<String>),
    /// A positive integer, of a closed set when it has one.
    Whole(&'static [i64]),
    /// Any number, brought inside its range.
    Dial(fn(f64) -> i64),
    Flag,
}

/// In the order of `FIELD_RULES`: the order of the errors.
fn fields() -> Vec<(&'static str, Rule)> {
    use Rule::*;
    vec![
        ("aiProvider", Provider),
        ("claudeModel", Text),
        ("claudeMaxTokens", Whole(&[])),
        ("claudeEffort", OneOf(CLAUDE_EFFORTS)),
        ("openaiModel", Text),
        ("openaiMaxTokens", Whole(&[])),
        ("codexModel", Text),
        ("codexReasoningEffort", OneOf(CODEX_EFFORTS)),
        ("museModel", Text),
        ("claudeCodePermissionMode", Text),
        ("codexApprovalMode", OneOf(&["auto", "full-access"])),
        ("claudeCodeEnabled", Flag),
        ("outputLanguage", OneOf(&["auto", "it", "en"])),
        ("discordPresenceEnabled", Flag),
        ("discordDetailLevel", OneOf(&["minimal", "activity", "detailed"])),
        ("agentRuntime", OneOf(&["cli", "jcode", "topics"])),
        ("profilePublishCost", Flag),
        ("profileShareToken", Text),
        ("turnCheckpointsEnabled", Flag),
        ("keepAwakeEnabled", Flag),
        ("heatControlEnabled", Flag),
        ("relayedTurnOpenings", Normalized(|raw, _| relayed_turn_openings(raw))),
        ("decisionMarkers", Normalized(|raw, _| decision_markers(raw))),
        ("preJobAwakeMinutes", Dial(|n| topics_server_metering::schedule::power::normalize_pre_job_awake_minutes(Some(n)))),
        ("scheduleWakeEnabled", Flag),
        ("calendarEnabled", Flag),
        ("calendarFeedUrl", Normalized(|raw, _| topics_server_prefs::calendar::normalize_url(raw))),
        ("calendarRefreshMinutes", Whole(&[5, 15, 30, 60])),
        ("calendarHorizonDays", Whole(&[1, 3, 7, 30])),
        ("browserStoreCacheReapEnabled", Flag),
        ("browserStoreReapEnabled", Flag),
        ("browserStoreReapAfterDays", Dial(|n| round(n).clamp(7, 365))),
        ("agentBinPaths", Text),
        ("firstRunDoneAt", Text),
        ("securityAlertsProjectId", Text),
        ("topicsCheck", Text),
        ("scheduledDelivery", Text),
        ("mailboxes", Text),
        ("worktreeRoot", Normalized(|raw, m| worktree_root::normalize(raw, &m.home))),
        ("worktreeMaxPerProject", Dial(|n| worktrees::clamp_into(Some(n), worktrees::MAX_PER_PROJECT))),
        ("worktreeDiskFloorGb", Dial(|n| worktrees::clamp_into(Some(n), worktrees::DISK_FLOOR_GB))),
        ("cargoTargetMode", OneOf(&worktrees::CARGO_TARGET_MODES)),
        ("gcForeign", OneOf(&worktrees::GC_FOREIGN_MODES)),
        ("worktreeGcMode", OneOf(&topics_server_worktrees::api::WORKTREE_GC_MODES)),
        ("worktreeAbandonDays", Dial(|n| worktrees::clamp_into(Some(n), worktrees::ABANDON_DAYS))),
        ("claudeWorktreeHooks", OneOf(&worktrees::CLAUDE_WORKTREE_HOOK_MODES)),
        ("commandMaxMinutes", Dial(|n| (n.floor() as i64).clamp(0, 24 * 60))),
        ("worktreeQuarantineDays", Dial(|n| worktrees::clamp_into(Some(n), worktrees::QUARANTINE_DAYS))),
        ("timeZone", Normalized(|raw, _| topics_server_prefs::zone::parse(raw).map(|zone| zone.name().to_string()))),
        ("productionCheckout", Normalized(|raw, _| Some(trim(raw)).filter(|p| std::path::Path::new(p).is_absolute()).map(str::to_string))),
        ("quotaDefaultLimit", Dial(|n| round(n).clamp(1, 100_000))),
        ("quotaDefaultUnit", OneOf(UNITS)),
        ("subagentCapUnit", OneOf(UNITS)),
        ("subagentChildCap", Dial(|n| round(n).clamp(0, 100_000))),
        ("subagentChainCap", Dial(|n| round(n).clamp(0, 100_000))),
        ("subagentParentCap", Dial(|n| round(n).clamp(0, 100_000))),
        ("taskSubagentModel", OneOf(&SUBAGENT_MODELS)),
        ("sessionDefaultProvider", Provider),
        ("sessionDefaultModel", Normalized(|raw, _| {
            let units: Vec<u16> = trim(raw).encode_utf16().take(200).collect();
            Some(String::from_utf16_lossy(&units)).filter(|v| !v.is_empty())
        })),
        ("sessionDefaultEffort", OneOf(CLAUDE_EFFORTS)),
        ("sessionDefaultFast", Flag),
        ("ownerNames", Normalized(|raw, _| owner_names(raw))),
        ("dockCount", OneOf(&["lit", "needs-you"])),
        ("finishedSeenAfterHours", Dial(|n| (n.floor() as i64).clamp(0, 24 * 365))),
        ("memGateCompressorPct", Dial(|n| mem_dial(n, mem::DEFAULT_MEM_GATE_COMPRESSOR_PCT, mem::MEM_GATE_COMPRESSOR_PCT_RANGE))),
        ("memGatePressureLevel", Dial(|n| mem_dial(n, mem::DEFAULT_MEM_GATE_PRESSURE_LEVEL, mem::MEM_GATE_PRESSURE_LEVEL_RANGE))),
        ("memGateFreeMb", Dial(|n| mem_dial(n, mem::DEFAULT_MEM_GATE_FREE_MB, mem::MEM_GATE_FREE_MB_RANGE))),
        ("memGateSwapGrowthMb", Dial(|n| mem_dial(n, mem::DEFAULT_MEM_GATE_SWAP_GROWTH_MB, mem::MEM_GATE_SWAP_GROWTH_MB_RANGE))),
        ("memGateSwapGrowthMin", Dial(|n| mem_dial(n, mem::DEFAULT_MEM_GATE_SWAP_GROWTH_MIN, mem::MEM_GATE_SWAP_GROWTH_MIN_RANGE))),
        ("defaultPermissionPolicy", OneOf(&["review", "ask", "auto-apply", "yolo"])),
        ("agentDeletableFolders", Normalized(|raw, m| {
            let facts = ErasableFolderFacts { home: Some(m.home.to_string_lossy().into_owned()), worktree_root: Some(worktree_root_dir(&m.current)) };
            normalize_erasable_folders(raw, &facts)
        })),
        ("finishedSessionPhrases", Normalized(|raw, _| {
            let lines: Vec<&str> = raw.split(['\n', ',']).map(trim).filter(|p| !p.is_empty()).collect();
            (!lines.is_empty()).then(|| lines.join("\n"))
        })),
        ("machineHealth", Normalized(|raw, _| topics_server_fleet::machine::settings::normalize_machine_health_setting(raw))),
        ("processReaper", Normalized(|raw, _| topics_server_fleet::api::processes::normalize_process_reaper_setting(raw))),
        ("reservedAskClasses", Normalized(|raw, _| reserved_classes(raw))),
    ]
}

/// `Math.round`: halves go up.
fn round(n: f64) -> i64 {
    topics_server_js::round(n) as i64
}

fn mem_dial(n: f64, default: f64, (min, max): (i64, i64)) -> i64 {
    if n.is_finite() { round(n).clamp(min, max) } else { default as i64 }
}

/// `readList`: a list written as JSON, or words separated by commas.
fn read_list(raw: &str) -> Vec<Value> {
    let text = trim(raw);
    if text.starts_with('[') {
        return serde_json::from_str::<Vec<Value>>(text).unwrap_or_default();
    }
    text.split(',').map(Value::from).collect()
}

fn owner_names(raw: &str) -> Option<String> {
    let mut names: Vec<String> = Vec::new();
    for item in read_list(raw) {
        let name = item.as_str().map(trim).unwrap_or("");
        if !name.is_empty() && !names.iter().any(|n| n.to_lowercase() == name.to_lowercase()) {
            names.push(name.to_string());
        }
    }
    (!names.is_empty()).then(|| Value::from(names).to_string())
}

fn reserved_classes(raw: &str) -> Option<String> {
    let mut classes: Vec<String> = Vec::new();
    for item in read_list(raw) {
        let class = item.as_str().map(|c| trim(c).to_lowercase()).unwrap_or_default();
        if ASK_CLASSES.contains(&class.as_str()) && !classes.contains(&class) {
            classes.push(class);
        }
    }
    (!classes.is_empty()).then(|| Value::from(classes).to_string())
}

fn worktree_root_dir(current: &Map<String, Value>) -> String {
    std::env::var("TOPICS_WORKTREES_DIR")
        .ok()
        .filter(|v| !v.is_empty())
        .or_else(|| current.get("worktreeRoot").and_then(Value::as_str).filter(|v| !trim(v).is_empty()).map(str::to_string))
        .unwrap_or_else(|| default_worktree_root().to_string_lossy().into_owned())
}

fn default_worktree_root() -> PathBuf {
    std::env::var_os("TOPICS_WORKTREES_DIR").filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| dirs::topics_home().join(worktrees::WORKTREE_ROOT_FOLDER))
}

fn checked(rule: &Rule, value: &Value, machine: &Machine) -> Result<Result<Value, String>, &'static str> {
    if value.is_null() {
        return Ok(Ok(Value::Null));
    }
    let said = |m: &str| Ok(Err(m.to_string()));
    let one_of = |allowed: &[&str], v: String| {
        if allowed.contains(&v.as_str()) {
            Ok(Ok(Value::from(v)))
        } else if allowed.is_empty() {
            said("no value is currently accepted for this field")
        } else {
            Ok(Err(format!("expected one of: {}", allowed.join(", "))))
        }
    };
    let number = || match value {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) if !trim(s).is_empty() => to_number(s),
        _ => f64::NAN,
    };
    match rule {
        Rule::Flag if value.is_boolean() => Ok(Ok(value.clone())),
        Rule::Flag => said("expected a boolean or null"),
        Rule::Dial(clamp) => {
            let n = number();
            if n.is_nan() {
                said("expected a number or null")
            } else {
                Ok(Ok(clamp(n).into()))
            }
        }
        Rule::Whole(allowed) => {
            let n = number();
            if !(n.is_finite() && n.fract() == 0.0 && n > 0.0) {
                said("expected a positive integer or null")
            } else if !allowed.is_empty() && !allowed.contains(&(n as i64)) {
                Ok(Err(format!("expected one of: {}", allowed.iter().map(i64::to_string).collect::<Vec<_>>().join(", "))))
            } else {
                Ok(Ok((n as i64).into()))
            }
        }
        Rule::Text | Rule::OneOf(_) | Rule::Provider | Rule::Normalized(_) => {
            let Some(text) = value.as_str().filter(|t| !trim(t).is_empty()) else { return said("expected a non-empty string or null") };
            match rule {
                Rule::OneOf(allowed) => one_of(allowed, trim(text).to_string()),
                Rule::Provider => {
                    let names = machine.providers.as_ref().ok_or("server-providers::registry::Registry")?;
                    one_of(&names.iter().map(String::as_str).collect::<Vec<_>>(), trim(text).to_string())
                }
                Rule::Normalized(normalize) => match normalize(text, machine) {
                    Some(v) => Ok(Ok(v.into())),
                    None => said("not a valid value for this field"),
                },
                _ => Ok(Ok(trim(text).into())),
            }
        }
    }
}

type Validated = (Map<String, Value>, Vec<Value>);

/// The clean patch or the errors. `Err` names a neighbour that is not wired.
pub fn validate(body: &Map<String, Value>, machine: &Machine) -> Result<Validated, &'static str> {
    let (mut patch, mut errors) = (Map::new(), Vec::new());
    for (name, rule) in fields() {
        let Some(value) = body.get(name) else { continue };
        match checked(&rule, value, machine)? {
            Ok(clean) => {
                patch.insert(name.into(), clean);
            }
            Err(message) => errors.push(json!({ "field": name, "message": message })),
        }
    }
    // Stored as parsed: the text the guard judged is the text the runtime reads.
    if let Some(text) = patch.get("scheduledDelivery").and_then(Value::as_str) {
        let parsed = serde_json::from_str::<Value>(text).ok().filter(Value::is_object);
        patch.insert("scheduledDelivery".into(), parsed.map_or(Value::Null, |v| v.to_string().into()));
    }
    // The server decides where the cleanup may look: the root is judged against the disk.
    if let Some(raw) = body.get("worktreeRoot").and_then(Value::as_str).filter(|r| !trim(r).is_empty()) {
        errors.retain(|e| e["field"] != "worktreeRoot");
        match worktree_root::judge(raw, &machine.home, &machine.projects, &default_worktree_root())? {
            Ok(root) => {
                patch.insert("worktreeRoot".into(), root.into());
            }
            Err((code, message)) => errors.push(json!({ "field": "worktreeRoot", "code": code, "message": message })),
        }
    }
    Ok((patch, errors))
}

/// Does `patch` move a guard toward less control, against what is in force now
/// (setting, else environment, else default)?
pub fn loosens_guard(current: &Map<String, Value>, patch: &Map<String, Value>, _home: &std::path::Path) -> bool {
    let after: Map<String, Value> = current.iter().chain(patch.iter()).map(|(k, v)| (k.clone(), v.clone())).collect();
    let resolved = |row: &Map<String, Value>, key: &str, env: &str| {
        row.get(key).and_then(Value::as_str).filter(|v| !v.is_empty()).map(str::to_string).or_else(|| std::env::var(env).ok().filter(|v| !v.is_empty()))
    };
    if patch.contains_key("claudeCodePermissionMode") {
        let mode = |row| resolved(row, "claudeCodePermissionMode", "CLAUDE_CODE_PERMISSION_MODE").unwrap_or_else(|| DEFAULT_PERMISSION_MODE.into());
        if claude_mode_loosens(&mode(current), &mode(&after)) {
            return true;
        }
    }
    if patch.contains_key("codexApprovalMode") {
        let mode = |row| resolved(row, "codexApprovalMode", "CODEX_APPROVAL_MODE").filter(|m| m == "auto" || m == "full-access").unwrap_or_else(|| "auto".into());
        if mode_rank(&CODEX_MODE_RANK, Some(&mode(&after))) > mode_rank(&CODEX_MODE_RANK, Some(&mode(current))) {
            return true;
        }
    }
    // A looser app-wide default (toward less control) is the person's.
    if patch.contains_key("defaultPermissionPolicy") {
        let looseness = |row: &Map<String, Value>| {
            let policy = row.get("defaultPermissionPolicy").and_then(Value::as_str).unwrap_or("review");
            ["ask", "review", "auto-apply", "yolo"].iter().position(|p| *p == policy)
        };
        if looseness(&after) > looseness(current) {
            return true;
        }
    }
    // Letting the cleanup remove more folders: a removal cannot be undone. Toward `list` stays free.
    if patch.contains_key("worktreeGcMode") && gc_mode_loosens(current, &after) {
        return true;
    }
    // `ask` to `auto` lets agents start jobs alone, and a new receiver or sending
    // command moves what the person approved.
    if patch.contains_key("scheduledDelivery") {
        let (was, next) = (delivery_of(current), delivery_of(&after));
        if was.agent_jobs == "ask" && next.agent_jobs == "auto" {
            return true;
        }
        if (next.owner.is_some() && next.owner != was.owner) || (next.adapter.is_some() && next.adapter != was.adapter) {
            return true;
        }
    }
    patch.contains_key("agentDeletableFolders")
        && widens_erasable_folders(current.get("agentDeletableFolders").and_then(Value::as_str), patch.get("agentDeletableFolders").and_then(Value::as_str))
}

/// How much the cleanup may remove: list, saved, remove. Nothing written is
/// `saved`, Bun's default, and `list` in the environment wins.
fn gc_reach(row: &Map<String, Value>, env: Option<&str>) -> u8 {
    let clean = |raw: &str| trim(raw).to_lowercase();
    let from_env = env.map(clean).unwrap_or_default();
    if from_env == "list" {
        return 0;
    }
    match row.get("worktreeGcMode").and_then(Value::as_str).map_or(from_env, clean).as_str() {
        "" | "saved" => 1,
        "remove" => 2,
        _ => 0,
    }
}

/// Compared without the environment too: a `remove` stored under an environment
/// that says `list` would wake up the day that variable goes.
fn gc_mode_loosens(before: &Map<String, Value>, after: &Map<String, Value>) -> bool {
    let env = std::env::var("TOPICS_WORKTREE_GC_MODE").ok();
    [env.as_deref(), None].iter().any(|env| gc_reach(after, *env) > gc_reach(before, *env))
}

fn delivery_of(row: &Map<String, Value>) -> DeliverySettings {
    let env = std::env::var("TOPICS_OWNER_ALERT_COMMAND").ok();
    parse_delivery_settings(row.get("scheduledDelivery").and_then(Value::as_str), env.as_deref())
}

/// Does `patch` take away a delivery setting the person wrote: all of it, its
/// receiver or its sending command?
pub fn removes_delivery(current: &Map<String, Value>, patch: &Map<String, Value>) -> bool {
    let Some(after) = patch.get("scheduledDelivery") else { return false };
    if current.get("scheduledDelivery").and_then(Value::as_str).is_none_or(str::is_empty) {
        return false;
    }
    if after.as_str().is_none_or(str::is_empty) {
        return true;
    }
    let (was, next) = (delivery_of(current), delivery_of(patch));
    (was.owner.is_some() && next.owner.is_none()) || (was.adapter.is_some() && next.adapter.is_none())
}

/// `parseRelayedTurnOpenings` joined back: one opening a line, 100 UTF-16 units each.
fn relayed_turn_openings(raw: &str) -> Option<String> {
    let lines: Vec<String> = raw
        .split('\n')
        .map(|l| String::from_utf16_lossy(&trim(l).encode_utf16().take(100).collect::<Vec<_>>()))
        .filter(|l| !l.is_empty())
        .collect();
    (!lines.is_empty()).then(|| lines.join("\n"))
}

/// The decision markers joined back: one a line, blanks dropped.
fn decision_markers(raw: &str) -> Option<String> {
    let lines: Vec<&str> = raw.split('\n').map(trim).filter(|l| !l.is_empty()).collect();
    (!lines.is_empty()).then(|| lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn machine() -> Machine {
        Machine { home: "/home/somebody".into(), current: Map::new(), projects: vec![], providers: None }
    }

    fn run(body: Value) -> Result<Validated, &'static str> {
        validate(body.as_object().unwrap(), &machine())
    }

    #[test]
    fn errors_come_in_the_order_of_the_rules_and_dials_are_bounded() {
        let (patch, errors) = run(json!({ "claudeEffort": "no", "claudeCodeEnabled": 1, "browserStoreReapAfterDays": 3, "calendarRefreshMinutes": "15", "claudeModel": " m " })).unwrap();
        assert_eq!(Value::Object(patch), json!({ "claudeModel": "m", "calendarRefreshMinutes": 15, "browserStoreReapAfterDays": 7 }));
        assert_eq!(errors.iter().map(|e| e["field"].as_str().unwrap()).collect::<Vec<_>>(), ["claudeEffort", "claudeCodeEnabled"]);
        assert_eq!(errors[0]["message"], "expected one of: low, medium, high, xhigh, max");
    }

    #[test]
    fn a_provider_cannot_be_judged_without_the_registry() {
        assert_eq!(run(json!({ "aiProvider": "x" })).unwrap_err(), "server-providers::registry::Registry");
        assert!(run(json!({ "aiProvider": null })).is_ok());
    }

    #[test]
    fn a_looser_default_policy_and_removing_worktrees_are_the_persons() {
        let loosens = |key: &str, from: Value, to: Value| {
            let row = |v: Value| Map::from_iter([(key.to_string(), v)]);
            loosens_guard(&row(from), &row(to), std::path::Path::new("/h"))
        };
        assert!(loosens("defaultPermissionPolicy", Value::Null, "yolo".into()));
        assert!(loosens("defaultPermissionPolicy", "ask".into(), Value::Null));
        assert!(!loosens("defaultPermissionPolicy", "yolo".into(), "ask".into()));
        assert!(loosens("worktreeGcMode", Value::Null, "remove".into()));
        assert!(!loosens("worktreeGcMode", "remove".into(), "list".into()));
    }

    #[test]
    fn a_full_access_mode_loosens_and_auto_does_not() {
        let patch = |v: &str| Map::from_iter([("codexApprovalMode".to_string(), Value::from(v))]);
        assert!(loosens_guard(&Map::new(), &patch("full-access"), std::path::Path::new("/h")));
        assert!(!loosens_guard(&Map::new(), &patch("auto"), std::path::Path::new("/h")));
    }

    #[test]
    fn letting_the_cleanup_remove_loosens_and_going_back_to_list_does_not() {
        let mode = |v: &str| Map::from_iter([("worktreeGcMode".to_string(), Value::from(v))]);
        let home = std::path::Path::new("/h");
        assert!(loosens_guard(&mode("list"), &mode("remove"), home));
        assert!(!loosens_guard(&mode("remove"), &mode("list"), home));
        assert!(!loosens_guard(&mode("remove"), &mode("remove"), home));
    }
}
