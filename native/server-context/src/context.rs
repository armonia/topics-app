//! `GET /api/context` and `GET /api/context/cost` of `server/routes/context.ts`,
//! with `server/usage/cost-probe.ts` and the parts of the thread reading of
//! `server/app-context/message-thread-reads.ts` the estimate needs.

use std::collections::{HashMap, HashSet};

use rusqlite::types::ValueRef;
use rusqlite::{Connection, OptionalExtension, Row};
use serde_json::{json, Value};

use crate::models;
use crate::{fail, js, ok, Host, Reply, Request};

/// `decodeCol`: text as it is, a blob is zstd.
fn column(row: &Row, name: &str) -> rusqlite::Result<Option<String>> {
    Ok(match row.get_ref(name)? {
        ValueRef::Null => None,
        ValueRef::Text(t) => Some(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Blob(b) => zstd::stream::decode_all(b).ok().map(|d| String::from_utf8_lossy(&d).into_owned()),
        ValueRef::Integer(i) => Some(i.to_string()),
        ValueRef::Real(f) => Some(f.to_string()),
    })
}

/// A number column, or 0 when it is not a positive number.
fn positive(row: &Row, name: &str) -> rusqlite::Result<f64> {
    let n = match row.get_ref(name)? {
        ValueRef::Integer(i) => i as f64,
        ValueRef::Real(f) => f,
        _ => 0.0,
    };
    Ok(if n.is_finite() && n > 0.0 { n } else { 0.0 })
}

struct CostRow {
    assistant: bool,
    prompt: f64,
    completion: f64,
    cost_cents: f64,
    model: Option<String>,
    /// The context measured at each tool call of the turn.
    calls: Vec<Option<f64>>,
}

fn call_tokens(raw: Option<String>) -> Vec<Option<f64>> {
    let parsed: Option<Value> = raw.and_then(|r| serde_json::from_str(&r).ok());
    let calls = parsed.as_ref().and_then(Value::as_array);
    calls
        .into_iter()
        .flatten()
        .map(|c| c["tokens"].as_f64().filter(|t| *t > 0.0))
        .collect()
}

fn cost_rows(db: &Connection, session: &str, limit: i64) -> rusqlite::Result<Vec<CostRow>> {
    db.prepare(
        "SELECT role, tool_calls, usage_prompt_tokens, usage_completion_tokens, cost_cents, model \
         FROM messages WHERE session_key = ?1 ORDER BY sort_order, timestamp LIMIT ?2",
    )?
    .query_map((session, limit), |r| {
        Ok(CostRow {
            assistant: r.get::<_, Option<String>>("role")?.as_deref() == Some("assistant"),
            prompt: positive(r, "usage_prompt_tokens")?,
            completion: positive(r, "usage_completion_tokens")?,
            cost_cents: positive(r, "cost_cents")?,
            model: column(r, "model")?,
            calls: call_tokens(column(r, "tool_calls")?),
        })
    })?
    .collect()
}

/// The last measure per call: a compaction brings the context down.
fn last_measured(rows: &[CostRow]) -> f64 {
    rows.iter().rev().flat_map(|r| r.calls.iter().rev()).find_map(|c| *c).unwrap_or(0.0)
}

struct Live {
    used: f64,
    window: f64,
    model: Option<String>,
}

fn live(db: &Connection, session: &str) -> rusqlite::Result<Option<Live>> {
    db.query_row(
        "SELECT used_tokens, window_tokens, model FROM session_context WHERE session_key = ?1",
        [session],
        |r| {
            Ok(Live {
                used: positive(r, "used_tokens")?,
                window: positive(r, "window_tokens")?,
                model: column(r, "model")?,
            })
        },
    )
    .optional()
}

/// What the agent of the card behind this session spent: (cents, unpriced tokens).
fn agent_spend(db: &Connection, session: &str) -> (f64, f64) {
    let read = || -> rusqlite::Result<(f64, f64)> {
        let task: Option<(f64, Option<String>)> = db
            .query_row(
                "SELECT COALESCE(agent_cost_cents, 0) AS cents, id FROM tasks \
                 WHERE assigned_topic_id IS NOT NULL AND 'topic:' || substr(assigned_topic_id, 1, 8) = ?1 \
                 ORDER BY updated_at DESC LIMIT 1",
                [session],
                |r| Ok((positive(r, "cents")?, r.get(1)?)),
            )
            .optional()?;
        let Some((cents, Some(id))) = task else { return Ok((0.0, 0.0)) };
        let unpriced = db.query_row(
            "SELECT COALESCE(SUM(unpriced_cost_tokens), 0) AS u FROM agent_spend WHERE task_id = ?1",
            [id],
            |r| positive(r, "u"),
        )?;
        Ok((cents.trunc(), unpriced.trunc()))
    };
    read().unwrap_or((0.0, 0.0))
}

fn probe<H: Host>(host: &H, session: &str, limit: Option<i64>) -> Option<Result<Value, rusqlite::Error>> {
    let read = host.read(|db| -> rusqlite::Result<_> {
        let rows = cost_rows(db, session, limit.unwrap_or(-1))?;
        // On a prefix the stored measure does not apply: it is the context of now.
        let stored = if limit.is_some() { None } else { live(db, session)? };
        Ok((rows, stored, agent_spend(db, session)))
    })?;
    Some(read.map(|(rows, stored, spend)| {
        let calls: usize = rows.iter().map(|r| r.calls.len()).sum();
        let sum = |f: fn(&CostRow) -> f64| rows.iter().map(f).sum::<f64>();
        let last = rows.iter().rfind(|r| r.assistant && (!r.calls.is_empty() || r.prompt > 0.0));
        let context = stored
            .as_ref()
            .map(|s| s.used)
            .filter(|u| *u > 0.0)
            .unwrap_or_else(|| last_measured(&rows));
        let model = last
            .and_then(|r| r.model.clone())
            .or_else(|| stored.as_ref().and_then(|s| s.model.clone()));
        let last_turn = last.map(|r| {
            let own = last_measured(std::slice::from_ref(r));
            let turn = if own > 0.0 { own } else { context };
            json!({
                "toolCalls": r.calls.len(),
                "contextTokens": js::num(turn),
                "projectedTokens": js::num(turn * r.calls.len() as f64),
                "promptTokens": js::num(r.prompt),
                "completionTokens": js::num(r.completion),
                "costUsd": js::num(r.cost_cents / 100.0),
            })
        });
        let base = match stored.as_ref().map(|s| s.window).filter(|w| *w > 0.0) {
            Some(tokens) => models::Window {
                tokens: tokens as u64,
                known: true,
            },
            None => models::window(model.as_deref(), &declared(host, model.as_deref())),
        };
        let window = models::covering(base, model.as_deref(), context);
        let per_call = match model.as_deref() {
            Some(m) if !m.is_empty() && context > 0.0 => models::cache_read_usd(m, context),
            _ => 0.0,
        };
        json!({
            "contextTokens": js::num(context),
            "windowTokens": window.tokens,
            "perCallUsd": js::num(per_call),
            "toolCalls": calls,
            "projectedTokens": js::num(context * calls as f64),
            "promptTokens": js::num(sum(|r| r.prompt)),
            "completionTokens": js::num(sum(|r| r.completion)),
            "costUsd": js::num(sum(|r| r.cost_cents) / 100.0),
            "messages": rows.len(),
            "model": model,
            "lastTurn": last_turn,
            "agentUsd": js::num(spend.0 / 100.0),
            "agentUnpricedCostTokens": js::num(spend.1),
        })
    }))
}

/// Declared windows are asked only when there is a model to look up.
fn declared<H: Host>(host: &H, model: Option<&str>) -> HashMap<String, u64> {
    match model {
        Some(m) if !m.is_empty() => host.declared_windows(),
        _ => HashMap::new(),
    }
}

struct Message {
    role: String,
    content: usize,
    tool_calls: usize,
}

/// The tool calls of a row: its column, or the tool blocks of its timeline.
fn tool_calls(row: &Row) -> rusqlite::Result<usize> {
    let parsed = |raw: Option<String>| raw.and_then(|r| serde_json::from_str::<Value>(&r).ok());
    let column_calls = parsed(column(row, "tool_calls")?)
        .and_then(|v| v.as_array().map(Vec::len))
        .unwrap_or(0);
    if column_calls > 0 {
        return Ok(column_calls);
    }
    let blocks = parsed(column(row, "blocks")?);
    let blocks = blocks.as_ref().and_then(Value::as_array);
    Ok(blocks
        .into_iter()
        .flatten()
        .filter(|b| b["kind"] == "tool" && b["toolCall"].is_object())
        .count())
}

/// The branch of the message tree the person is on.
fn active_thread(db: &Connection, session: &str) -> rusqlite::Result<Vec<Message>> {
    type Node = (String, Option<String>, i64, Message);
    let rows: Vec<Node> = db
        .prepare("SELECT * FROM messages WHERE session_key = ?1 ORDER BY sort_order ASC")?
        .query_map([session], |r| {
            Ok((
                r.get("id")?,
                r.get::<_, Option<String>>("parent_id")?.filter(|p| !p.is_empty()),
                r.get::<_, Option<i64>>("branch_index")?.unwrap_or(0),
                Message {
                    role: r.get::<_, Option<String>>("role")?.unwrap_or_default(),
                    content: column(r, "content")?.map_or(0, |c| js::len(&c)),
                    tool_calls: tool_calls(r)?,
                },
            ))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let mut children: HashMap<Option<&str>, Vec<&Node>> = HashMap::new();
    for row in &rows {
        children.entry(row.1.as_deref()).or_default().push(row);
    }
    let mut chosen: Vec<&str> = Vec::new();
    let mut visited: HashSet<&str> = HashSet::new();
    // A stack, not recursion: a thread is as deep as it is long.
    let mut stack: Vec<Option<&Node>> = vec![None];
    while let Some(node) = stack.pop() {
        if let Some(node) = node {
            if !visited.insert(&node.0) {
                continue;
            }
            chosen.push(&node.0);
        }
        let parent = node.map(|n| n.0.as_str());
        let Some(siblings) = children.get_mut(&parent) else { continue };
        siblings.sort_by_key(|s| s.2);
        let mut selected: Vec<&Node> = siblings.clone();
        if siblings.len() > 1 {
            let active: Option<i64> = db
                .query_row(
                    "SELECT active_branch_index FROM active_branches WHERE parent_id = ?1 AND session_key = ?2",
                    [parent.unwrap_or("__root__"), session],
                    |r| r.get(0),
                )
                .optional()?;
            selected.retain(|s| s.2 == active.unwrap_or(0));
            if selected.is_empty() {
                selected = vec![siblings[0]];
            }
        }
        stack.extend(selected.into_iter().rev().map(Some));
    }
    let chosen: Vec<String> = chosen.into_iter().map(str::to_string).collect();
    let mut by_id: HashMap<String, Message> = rows.into_iter().map(|r| (r.0, r.3)).collect();
    Ok(chosen.iter().filter_map(|id| by_id.remove(id)).collect())
}

struct Topic {
    id: String,
    model: Option<String>,
    system_prompt: usize,
}

fn topic_of(db: &Connection, session: &str) -> rusqlite::Result<Option<Topic>> {
    db.query_row(
        "SELECT id, model, system_prompt FROM topics WHERE session_key = ?1 LIMIT 1",
        [session],
        |r| {
            Ok(Topic {
                id: r.get(0)?,
                model: r.get(1)?,
                system_prompt: r.get::<_, Option<String>>(2)?.map_or(0, |p| js::len(&p)),
            })
        },
    )
    .optional()
}

fn is_coordinator_session(db: &Connection, session: &str) -> bool {
    db.query_row(
        "SELECT 1 FROM global_orchestrator_sessions AS registry JOIN topics ON topics.id = registry.topic_id \
         WHERE registry.scope = 'global' AND topics.session_key = ?1 LIMIT 1",
        [session],
        |_| Ok(()),
    )
    .optional()
    .ok()
    .flatten()
    .is_some()
}

/// The local estimate of what the next prompt holds.
fn estimate(db: &Connection, session: &str, topic: Option<&Topic>) -> rusqlite::Result<(Value, Vec<Value>)> {
    let messages = active_thread(db, session)?;
    let tokens = |length: usize| length as f64 / 4.0;
    let of = |role: &str| {
        let mine: Vec<&Message> = messages.iter().filter(|m| m.role == role).collect();
        (mine.iter().map(|m| tokens(m.content)).sum::<f64>(), mine.len())
    };
    let system = topic.map_or(0.0, |t| js::round(tokens(t.system_prompt)));
    let mut files = 0.0;
    let mut details: Vec<String> = Vec::new();
    if let Some(topic) = topic {
        let paths: Vec<String> = db
            .prepare("SELECT file_path FROM topic_context_files WHERE topic_id = ?1")?
            .query_map([&topic.id], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        for path in paths {
            // An unreadable context file adds nothing.
            let Ok(bytes) = std::fs::read(&path) else { continue };
            let count = js::round(tokens(js::len(&String::from_utf8_lossy(&bytes))));
            files += count;
            details.push(format!("{}: ~{count} tokens", path.rsplit('/').next().unwrap_or(&path)));
        }
    }
    let (user, users) = of("user");
    let (assistant, responses) = of("assistant");
    let calls: usize = messages.iter().map(|m| m.tool_calls).sum();

    let mut breakdown = Vec::new();
    let mut total = 0.0;
    let mut push = |label: &str, count: f64, color: &str, description: String| {
        total += count;
        breakdown.push(json!({ "label": label, "tokens": js::num(count), "color": color, "description": description }));
    };
    push(
        "Base system",
        15000.0,
        "#3b82f6",
        "Engine system prompt and tool definitions".into(),
    );
    if system > 0.0 {
        push("System prompt", system, "#06b6d4", "Custom topic system prompt".into());
    }
    if files > 0.0 {
        push("Context files", files, "#ef4444", details.join(", "));
    }
    if user > 0.0 {
        push("User messages", js::round(user), "#f59e0b", format!("{users} messages"));
    }
    if assistant > 0.0 {
        push("AI responses", js::round(assistant), "#22c55e", format!("{responses} responses"));
    }
    if calls > 0 {
        push("Tool calls", (calls * 500) as f64, "#8b5cf6", format!("{calls} calls"));
    }
    Ok((js::num(total), breakdown))
}

pub fn handle<H: Host>(host: &H, req: &Request) -> Option<Reply> {
    if req.method != "GET" || !matches!(req.path.as_str(), "/api/context" | "/api/context/cost") {
        return None;
    }
    let Some(session) = req.param("sessionKey").filter(|s| !s.is_empty()) else {
        return Some(fail(400, "sessionKey required"));
    };
    if req.path == "/api/context/cost" {
        // `messages` cuts the session at its first N messages.
        let limit = req
            .param("messages")
            .and_then(|m| js::trim(&m).parse::<f64>().ok())
            .filter(|n| n.is_finite() && *n >= 1.0)
            .map(|n| n.floor() as i64);
        return Some(match probe(host, &session, limit)? {
            Ok(cost) => ok(json!({ "cost": cost })),
            Err(error) => fail(500, error.to_string()),
        });
    }

    let (topic, coordinator) = host.read(|db| (topic_of(db, &session).ok().flatten(), is_coordinator_session(db, &session)))?;
    let model = topic.as_ref().and_then(|t| t.model.clone());
    let limit = models::window(model.as_deref(), &declared(host, model.as_deref())).tokens;
    if coordinator {
        // The coordinator's estimate stays on its messages alone.
        let messages = host.read(|db| active_thread(db, &session))?;
        let tokens = messages.map(|m| js::round(m.iter().map(|m| m.content as f64 / 4.0).sum()));
        return Some(match tokens {
            Ok(t) => ok(
                json!({ "total": js::num(t), "limit": limit, "breakdown": [{ "label": "Messages", "tokens": js::num(t), "color": "#22c55e" }] }),
            ),
            Err(error) => fail(500, error.to_string()),
        });
    }
    Some(match host.read(|db| estimate(db, &session, topic.as_ref()))? {
        Ok((total, breakdown)) => ok(json!({ "total": total, "limit": limit, "breakdown": breakdown })),
        Err(error) => {
            eprintln!("Context API error: {error}");
            ok(json!({ "total": 0, "limit": limit, "breakdown": [] }))
        }
    })
}
