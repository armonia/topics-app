//! `lib/live-work.ts` (the rows of the strip under a chat) and `child-weight.ts`.

use std::collections::HashSet;
use std::sync::atomic::{AtomicI64, Ordering};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use topics_server_core::js::iso_time;
use topics_server_core::rusqlite::{params, Connection, Result};

use super::command_services::ListenAddress;
use super::jsish;
use super::ports::{ContextSize, SessionUsage, UsagePort};

/// `LIVE_WORK_ENDED_TTL_MS` of `shared/live-work.ts`.
pub const LIVE_WORK_ENDED_TTL_MS: i64 = 60_000;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CliChildNow {
    pub id: String,
    pub name: String,
    pub created_at: String,
    pub phase: Option<String>,
    pub busy: bool,
    pub reported_at: Option<String>,
    pub preview: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NativeChildNow {
    pub id: String,
    pub name: String,
    pub created_at: String,
    pub session_key: Option<String>,
    pub phase: Option<String>,
    pub unreported_turn: bool,
    pub preview: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EndedChildNow {
    pub id: String,
    pub name: String,
    pub created_at: String,
    pub runtime: String,
    pub session_key: Option<String>,
    pub ended_at: Option<String>,
    pub reported_at: Option<String>,
    pub preview: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CommandNow {
    pub process_id: String,
    pub name: String,
    pub command: String,
    pub started_at: String,
    pub last_line: String,
    pub listen: Vec<ListenAddress>,
    pub wakes: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct LiveWorkInput {
    pub cli: Vec<CliChildNow>,
    pub native: Vec<NativeChildNow>,
    pub ended: Vec<EndedChildNow>,
    pub commands: Vec<CommandNow>,
}

/// The state of a live native child's row: only an open turn is `working`.
pub fn native_live_state(phase: Option<&str>, unreported_turn: bool) -> &'static str {
    match phase {
        Some("waiting-prompt") => "waiting",
        Some("working") => "working",
        None if unreported_turn => "working",
        _ => "awaiting",
    }
}

fn agent_row(id: &str, name: &str, runtime: &str, session_key: Option<&str>, preview: &str, started_at: &str) -> Value {
    let mut row = json!({ "kind": "agent", "id": id, "name": name, "runtime": runtime, "preview": preview, "startedAt": started_at });
    if let Some(key) = session_key.filter(|k| !k.is_empty()) {
        row["sessionKey"] = json!(key);
    }
    row
}

/// An ended row while its minute lasts; an end with no date is not shown.
fn push_ended(agents: &mut Vec<Value>, mut row: Value, at: Option<&str>, now: i64, ttl: i64) {
    let Some(at) = at.filter(|a| !a.is_empty()) else { return };
    let Some(t) = jsish::parse_date(at) else { return };
    let gone_in = ttl.min(t + ttl - now);
    if gone_in > 0 {
        row["state"] = json!("ended");
        row["endedAt"] = json!(at);
        row["goneInMs"] = json!(gone_in);
        agents.push(row);
    }
}

/// The sub-agents in the order they were started, then the commands.
pub fn live_work_rows(input: &LiveWorkInput, now: i64, ttl_ms: i64) -> Vec<Value> {
    let mut agents: Vec<Value> = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    for c in &input.cli {
        seen.insert(&c.id);
        let mut row = agent_row(&c.id, &c.name, "cli", None, &c.preview, &c.created_at);
        if c.phase.as_deref() == Some("finished") {
            push_ended(&mut agents, row, c.reported_at.as_deref(), now, ttl_ms);
        } else {
            let working = c.phase.as_deref() == Some("working") || (c.phase.is_none() && c.busy);
            row["state"] = json!(if working { "working" } else { "waiting" });
            agents.push(row);
        }
    }
    for n in &input.native {
        seen.insert(&n.id);
        let mut row = agent_row(&n.id, &n.name, "topics", n.session_key.as_deref(), &n.preview, &n.created_at);
        if n.phase.as_deref() == Some("finished") {
            push_ended(&mut agents, row, Some(&iso_time(now)), now, ttl_ms);
        } else {
            row["state"] = json!(native_live_state(n.phase.as_deref(), n.unreported_turn));
            agents.push(row);
        }
    }
    for e in &input.ended {
        if !seen.insert(&e.id) {
            continue;
        }
        let row = agent_row(&e.id, &e.name, &e.runtime, e.session_key.as_deref(), &e.preview, &e.created_at);
        let at = if e.runtime == "cli" { e.reported_at.as_deref().or(e.ended_at.as_deref()) } else { e.ended_at.as_deref() };
        push_ended(&mut agents, row, at, now, ttl_ms);
    }
    agents.sort_by(|a, b| a["startedAt"].as_str().cmp(&b["startedAt"].as_str()));

    let mut commands: Vec<&CommandNow> = input.commands.iter().collect();
    commands.sort_by(|a, b| a.started_at.cmp(&b.started_at));
    agents.extend(commands.into_iter().map(|c| {
        json!({
            "kind": "command", "id": c.process_id, "name": c.name, "command": c.command,
            "preview": c.last_line, "startedAt": c.started_at, "listen": c.listen, "wakes": c.wakes,
        })
    }));
    agents
}

/// The e2e bench's stay for a finished sub-agent's row; negative = the default.
static BENCH_ENDED_TTL_MS: AtomicI64 = AtomicI64::new(-1);

pub fn set_bench_ended_ttl(ms: Option<i64>) {
    BENCH_ENDED_TTL_MS.store(ms.unwrap_or(-1), Ordering::Relaxed);
}

pub fn ended_ttl_ms() -> i64 {
    let bench = BENCH_ENDED_TTL_MS.load(Ordering::Relaxed);
    if bench < 0 {
        LIVE_WORK_ENDED_TTL_MS
    } else {
        bench
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkWeight {
    pub used_tokens: Option<i64>,
    pub window_tokens: Option<i64>,
    pub estimated: bool,
    pub billable_tokens: i64,
    pub cache_read_tokens: i64,
    pub cost_cents: i64,
}

pub fn weight_of(usage: &SessionUsage, context: Option<ContextSize>) -> Option<WorkWeight> {
    if usage.billable_tokens <= 0 && usage.cache_read_tokens <= 0 && context.is_none() {
        return None;
    }
    Some(WorkWeight {
        used_tokens: context.map(|c| c.used),
        window_tokens: context.map(|c| c.size),
        estimated: context.is_some_and(|c| c.estimated),
        billable_tokens: usage.billable_tokens,
        cache_read_tokens: usage.cache_read_tokens,
        cost_cents: usage.cost_usd.map_or(0, |usd| jsish::round(usd * 100.0) as i64),
    })
}

/// A native child: its engine's usage and the context measured for its chat.
pub fn native_child_weight(port: &dyn UsagePort, session_key: Option<&str>, model: Option<&str>) -> Option<WorkWeight> {
    let key = session_key.filter(|k| !k.is_empty())?;
    let usage = port.read_native_usage(key);
    let context = port.measured_context(key, model);
    if usage.is_none() && context.is_none() {
        return None;
    }
    weight_of(&usage.unwrap_or_default(), context)
}

/// A CLI child: its transcript.
pub fn cli_child_weight(port: &dyn UsagePort, cwd: &str, claude_session_id: Option<&str>) -> Option<WorkWeight> {
    let id = claude_session_id.filter(|i| !i.is_empty())?;
    let path = port.find_claude_transcript(cwd, id)?;
    let (usage, context) = port.read_transcript(&path);
    weight_of(&usage, context)
}

/// `HISTORY_CAP` of `shared/task-countdown.ts`.
const HISTORY_CAP: i64 = 50;

/// The estimate of a child of a runtime, from those of that runtime that finished.
pub fn child_estimate(db: &Connection, port: &dyn UsagePort, runtime: &str) -> Result<Option<Value>> {
    let mut statement = db.prepare(
        "SELECT created_at AS c, ended_at AS e FROM subagents
        WHERE COALESCE(runtime, 'claude-code') = ? AND ended_at IS NOT NULL AND state IN ('retired', 'stopped')
        ORDER BY ended_at DESC LIMIT ?",
    )?;
    let durations = statement
        .query_map(params![runtime, HISTORY_CAP], |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?)))?
        .map(|row| {
            let (created, ended) = row?;
            let at = |v: Option<String>| v.as_deref().and_then(jsish::parse_date).map_or(f64::NAN, |ms| ms as f64);
            Ok(at(ended) - at(created))
        })
        .collect::<Result<Vec<f64>>>()?;
    Ok(port.estimate_basis(&durations))
}
