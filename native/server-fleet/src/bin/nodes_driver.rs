//! Parity driver of the `nodes` area: one JSON request per line on stdin, one
//! JSON answer per line on stdout. The fakes stand in for other slices.

use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;

use serde_json::{json, Map, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_fleet::api::nodes::*;
use topics_server_fleet::nodes::ui_state_cleanup::RewrittenRow;
use topics_server_fleet::ports::nodes::*;

struct Wiring;

impl NodeWiring for Wiring {
    fn now_ms(&self) -> i64 {
        topics_server_core::js::now_ms()
    }
    fn outgoing_headers(&self) -> Vec<(String, String)> {
        Vec::new()
    }
    fn pairing_headers(&self) -> Vec<(String, String)> {
        Vec::new()
    }
    fn report_stale_answer(&self, _: &str, _: &Value) {}
    fn note_node_answer(&self, _: &str, _: &[(String, String)]) {}
    fn coding_providers(&self) -> Vec<String> {
        vec!["claude-code".into(), "claude-code-docker".into()]
    }
    fn capabilities_from_wire(&self, _: &Value) -> Value {
        Value::Null
    }
    fn requires_from_wire(&self, raw: &Value) -> Option<Vec<String>> {
        raw.as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
    }
    fn strip_ctrl(&self, raw: &Value) -> Option<String> {
        raw.as_str().map(|s| s.chars().filter(|c| !c.is_ascii_control()).collect::<String>().trim().to_string())
    }
}

struct Words;

impl ThreadWords for Words {
    fn is_person_speech(&self, c: &ThreadComment) -> bool {
        c.author == "user"
    }
    fn is_machine_note(&self, _: &str) -> bool {
        false
    }
    fn is_parked(&self, t: &TaskState) -> bool {
        t.status == "backlog"
    }
    fn acceptance_bar_block(&self, _: &str) -> String {
        String::new()
    }
    fn is_system_send_back(&self, _: &str) -> bool {
        false
    }
    fn is_agent_author(&self, author: &str) -> bool {
        author.starts_with("agent:")
    }
    fn crosses_review(&self, content: &str) -> bool {
        content.contains("review")
    }
    fn language_directive(&self, lang: &str) -> String {
        format!("<{lang}>")
    }
}

struct Writers<'a>(&'a Connection);

impl PinWriter for Writers<'_> {
    fn names_mac_only_paths(&self, text: &str, description: &str) -> bool {
        text.contains("~/") || description.contains("~/")
    }
    fn clear_pin(&self, id: &str, stamp: &str) -> rusqlite::Result<()> {
        self.0.execute("UPDATE tasks SET stay_local = 0, updated_at = ? WHERE id = ? AND stay_local = 1 AND stay_local_until IS NULL", [stamp, id])?;
        Ok(())
    }
    fn add_service_comment(&self, id: &str, task: &str, content: &str, stamp: &str) -> rusqlite::Result<()> {
        self.0.execute("INSERT INTO task_comments (id, task_id, author, content, created_at, kind) VALUES (?, ?, 'system', ?, ?, 'service')", [id, task, content, stamp])?;
        Ok(())
    }
    fn cleared(&self, _: &str) {}
}

impl SilentNodeWriter for Writers<'_> {
    fn restore_board_machine(&self, project: &str, machine: &str) -> rusqlite::Result<bool> {
        Ok(self.0.execute("UPDATE board_settings SET dispatch_machine_id = ? WHERE project_id = ? AND dispatch_machine_id IS NULL", [machine, project])? > 0)
    }
    fn clear_board_machine(&self, project: &str) -> rusqlite::Result<()> {
        self.0.execute("UPDATE board_settings SET dispatch_machine_id = NULL WHERE project_id = ?", [project])?;
        Ok(())
    }
    fn set_card_machine(&self, task: &str, machine: Option<&str>) -> rusqlite::Result<()> {
        self.0.execute("UPDATE tasks SET machine_id = ?1 WHERE id = ?2", rusqlite::params![machine, task])?;
        Ok(())
    }
    fn note(&self, task: &str, content: &str) -> rusqlite::Result<()> {
        self.0.execute("INSERT INTO task_comments (id, task_id, author, content, created_at, kind) VALUES (hex(randomblob(8)), ?, 'system', ?, '', 'service')", [task, content])?;
        Ok(())
    }
}

impl UiStateWriter for Writers<'_> {
    fn upsert(&self, rows: &[RewrittenRow]) -> rusqlite::Result<()> {
        self.update(rows)?;
        for row in rows {
            self.0.execute("UPDATE ui_state SET payload_version = 2 WHERE key = ?", [&row.key])?;
        }
        Ok(())
    }
    fn update(&self, rows: &[RewrittenRow]) -> rusqlite::Result<()> {
        let base: i64 = self.0.query_row("SELECT COALESCE(MAX(server_seq), 0) FROM ui_state", [], |r| r.get(0))?;
        for (i, row) in rows.iter().enumerate() {
            self.0.execute("UPDATE ui_state SET value = ?, server_seq = ? WHERE key = ?", rusqlite::params![row.value, base + 1 + i as i64, row.key])?;
        }
        Ok(())
    }
}

/// The driver answers one request at a time; the mutex only makes it `Sync`.
struct Store(std::sync::Mutex<Connection>);

const NOT_ARCHIVED: &str = "(session_key IS NULL OR session_key NOT IN (SELECT session_key FROM topics WHERE archived = 1 AND session_key IS NOT NULL AND id NOT IN (SELECT ref_id FROM retirements WHERE kind = 'topic' AND retired_at >= datetime('now', '-30 days'))))";

impl Store {
    fn with<T>(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, String> {
        let db = self.0.lock().map_err(|e| e.to_string())?;
        f(&db).map_err(|e| e.to_string())
    }

    fn rows(&self, sql: &str, each: &mut dyn FnMut(OrphanRow)) -> Result<(), String> {
        self.with(|db| {
            let mut statement = db.prepare(sql)?;
            let rows = statement.query_map([], |r| {
                Ok(OrphanRow { id: r.get(0)?, session_key: r.get(1)?, tool_calls: r.get(2)?, blocks: r.get(3)?, end_reason: r.get(4)? })
            })?;
            for row in rows {
                each(row?);
            }
            Ok(())
        })
    }
}

impl OrphanStore for Store {
    fn candidates(&self, _: Option<&ScanWindow>, each: &mut dyn FnMut(OrphanRow)) -> Result<(), String> {
        self.rows(&format!("SELECT id, session_key, tool_calls, blocks, end_reason FROM messages WHERE timestamp >= date('now', '-30 days') AND partial = 0 AND (tool_calls IS NOT NULL OR blocks IS NOT NULL) AND {NOT_ARCHIVED}"), each)
    }
    fn content_of(&self, id: &str) -> Result<Option<String>, String> {
        self.with(|db| Ok(db.query_row("SELECT content FROM messages WHERE id = ?", [id], |r| r.get::<_, Option<String>>(0)).optional()?.flatten()))
    }
    fn rewrite(&self, id: &str, content: Option<&str>, tool_calls: Option<&str>, blocks: Option<&str>, owed: &[OwedMark]) -> Result<(), String> {
        self.with(|db| db.execute("UPDATE messages SET content = ?1, tool_calls = COALESCE(?2, tool_calls), blocks = COALESCE(?3, blocks) WHERE id = ?4", rusqlite::params![content, tool_calls, blocks, id]))?;
        owed.iter().try_for_each(|m| self.mark_owed(m))
    }
    fn mark_owed(&self, m: &OwedMark) -> Result<(), String> {
        self.with(|db| db.execute("INSERT INTO owed_answers (session_key, tool_call_id, row_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(session_key, tool_call_id) DO UPDATE SET row_id = excluded.row_id", rusqlite::params![m.session_key, m.tool_call_id, m.row_id, m.at])).map(drop)
    }
    fn owed_answer_of(&self, call: &Value, session: Option<&str>, _: &str) -> Option<OwedAnswer> {
        if call["answerRelay"] != "queued" || !call["userResponse"]["answers"].is_object() {
            return None;
        }
        Some(OwedAnswer { session_key: session?.to_string(), tool_call_id: call["id"].as_str()?.to_string(), payload: Value::Null })
    }
    fn silent_rows(&self, _: Option<&ScanWindow>, each: &mut dyn FnMut(OrphanRow)) -> Result<(), String> {
        self.rows(&format!("SELECT id, session_key, tool_calls, blocks, end_reason FROM messages WHERE role = 'assistant' AND (content IS NULL OR trim(content) = '') AND COALESCE(end_reason, '') <> 'cut-by-restart' AND timestamp >= date('now', '-30 days') AND partial = 0 AND (tool_calls IS NOT NULL OR blocks IS NOT NULL) AND {NOT_ARCHIVED}"), each)
    }
    fn set_content(&self, id: &str, content: &str) -> Result<(), String> {
        self.with(|db| db.execute("UPDATE messages SET content = ? WHERE id = ?", [content, id])).map(drop)
    }
    fn explain_mute_turns(&self, _: &str, _: Option<&ScanWindow>) -> Result<(), String> {
        Ok(())
    }
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn from<T: serde::de::DeserializeOwned>(v: &Value) -> Result<T, String> {
    serde_json::from_value(v.clone()).map_err(|e| e.to_string())
}

fn map(v: &Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

fn value(v: impl serde::Serialize) -> Value {
    serde_json::to_value(v).unwrap_or_default()
}

fn outcome<T>(r: Result<T, NodeCallError>, ok: impl FnOnce(T) -> Value) -> Value {
    match r {
        Ok(v) => json!({ "ok": ok(v) }),
        Err(NodeCallError::Node(e)) => json!({ "error": e }),
        Err(NodeCallError::Other(_)) => json!({ "error": { "reason": "other" } }),
    }
}

async fn client_call(a: &Value) -> Result<Value, String> {
    let mut options = ClientOptions::new("9.9.9", "parity-host");
    if let Some(ms) = a["timeoutMs"].as_u64() {
        options.timeout = Duration::from_millis(ms);
        options.delivery_timeout = Duration::from_millis(ms);
    }
    options.poll_interval = Duration::from_millis(1);
    let client = NodeClient::new(HttpTransport::new()?, Wiring, options);
    let i = &a["input"];
    let base = text(&i["baseUrl"]);
    let token = text(&i["token"]);
    let run = Run { base_url: base, token, run_id: text(&i["runId"]), capability: i["delegation"]["capabilityId"].as_str() };
    let (request_id, claim) = (text(&i["requestId"]), text(&i["claim"]));
    let unit = |()| Value::Null;
    Ok(match text(&a["method"]) {
        "pairRequest" => outcome(client.pair_request(base).await, value),
        "pairWait" => outcome(client.pair_wait(base, request_id, claim, i["expiresInMs"].as_f64(), i["maxPolls"].as_u64().map(|n| n as u32)).await, value),
        "openDelegatedRequest" => outcome(client.open_delegated_request(base, &i["body"]).await, value),
        "claimDelegatedRequest" => outcome(client.claim_delegated_request(base, request_id, claim).await, value),
        "acknowledgeDelegatedRequest" => outcome(client.acknowledge_delegated_request(base, request_id, claim).await, unit),
        "revokeDelegatedRequest" => outcome(client.revoke_delegated_request(base, request_id, i["token"].as_str(), i["capabilityId"].as_str(), i["claim"].as_str()).await, unit),
        "createRun" => outcome(client.create_run(base, token, &map(&i["body"]), run.capability).await, |id| json!({ "runId": id })),
        "readRun" => outcome(client.read_run(run, i["since"].as_str()).await, value),
        "fetchBundle" => outcome(client.fetch_bundle(run).await, |r| match r {
            BundleResult::Empty { .. } => json!({ "empty": true }),
            BundleResult::Bytes(b) => json!({ "empty": false, "bytes": b }),
        }),
        "fetchMedia" => outcome(client.fetch_media(run, text(&i["path"])).await, value),
        "cancelRun" => outcome(client.cancel_run(run).await, unit),
        "readVersion" => outcome(client.read_version(base, token).await, value),
        "worktreeSummary" => outcome(client.worktree_summary(base, token, i["list"] == true).await, value),
        "putWorktreePolicy" => outcome(client.put_worktree_policy(base, token, &map(&i["policy"]), i["dryRun"] == true).await, value),
        "worktreeGc" => outcome(client.worktree_gc(base, token, i["dryRun"] == true).await, value),
        "codingModels" => outcome(client.coding_models(base, token).await, value),
        "codingRuntimes" => outcome(client.coding_runtimes(base, token).await, value),
        other => return Err(format!("no method {other}")),
    })
}

fn sql<T>(r: rusqlite::Result<T>) -> Result<T, String> {
    r.map_err(|e| e.to_string())
}

async fn answer(a: &Value) -> Result<Value, String> {
    let db = || sql(Connection::open(text(&a["db"])));
    let list = || a["values"].as_array().cloned().unwrap_or_default();
    let now = a["now"].as_i64().unwrap_or(0);
    Ok(match text(&a["op"]) {
        "client" => client_call(a).await?,
        "normalizeUrl" => value(list().iter().map(normalize_node_base_url).collect::<Vec<_>>()),
        "cookie" => value(list().iter().map(|l| token_from_set_cookie([text(l)])).collect::<Vec<_>>()),
        "bodyFits" => match assert_run_body_fits(&map(&a["body"]), a["limit"].as_u64().unwrap_or(0) as usize) {
            Ok(()) => Value::Null,
            Err(e) => json!(e.to_string()),
        },
        "memory" => {
            let samples: Vec<MemSample> = from(&a["samples"])?;
            let at = a["now"].as_f64().unwrap_or(0.0);
            let held = held_memory(&samples, at, a["measurable"] == true);
            let swap = swap_verdict(&samples, at);
            let line = SignalLine {
                at: now,
                held: held.clone(),
                swap: swap.clone(),
                latest: samples.last().cloned(),
                in_flight: 1,
                check_runs: 2,
                heaviest_check_gb: a["heaviest"].as_f64(),
                frozen_trees: None,
                frozen_gb: a["heaviest"].as_f64(),
            };
            json!({ "held": held, "swap": swap, "signs": swap_signs(&swap), "reason": swap_reason_it(&swap), "line": format_memory_signal_line(&line, text(&a["owners"])) })
        }
        "signed" => value(list().iter().map(|n| signed(n.as_f64(), a["digits"].as_u64().unwrap_or(1) as usize)).collect::<Vec<_>>()),
        "parseSwap" => json!([parse_swap_used_mb(text(&a["text"])), parse_swap_total_mb(text(&a["text"]))]),
        "brief" => {
            let thread: Vec<ThreadComment> = from(&a["thread"])?;
            let description = node_run_description(&Words, a["description"].as_str(), &thread, None);
            json!(with_node_run_language(&Words, &description, a["lang"].as_str()))
        }
        "stall" => {
            let mut watch = None;
            let mut out = Vec::new();
            for poll in a["polls"].as_array().cloned().unwrap_or_default() {
                let r = &poll["report"];
                let report = NodeRunReport {
                    status: text(&r["status"]).into(),
                    dispatch_state: r["dispatchState"].as_str().map(String::from),
                    dispatch_error: None,
                    comments: r["comments"].as_array().cloned().unwrap_or_default(),
                    delivery_branch: None,
                    delivery_commit: r["deliveryCommit"].as_str().map(String::from),
                    base_sha: None,
                    stat: Value::Null,
                    reason: None,
                    archived: false,
                    requires: None,
                    usage: r["usage"].as_object().map(|u| RunUsage { tokens: u["tokens"].as_f64().unwrap_or(0.0), cache_read_tokens: 0.0, cost_cents: u["costCents"].as_f64().unwrap_or(0.0) }),
                    alive_at: r["aliveAt"].as_f64(),
                    doing: None,
                };
                let (next, stalled) = observe_run(watch.as_ref(), &report, poll["now"].as_i64().unwrap_or(0), poll["launchedAt"].as_i64(), NODE_STALL_MS);
                out.push(json!({ "watch": next, "stalled": stalled }));
                watch = Some(next);
            }
            Value::Array(out)
        }
        "orphanTool" => {
            let mut tools = a["tools"].as_array().cloned().unwrap_or_default();
            let touched: Vec<bool> = tools.iter_mut().map(|t| finalize_orphan_tool(t, a["alive"] == true, now)).collect();
            json!({ "tools": tools, "touched": touched })
        }
        "park" => {
            let current: Vec<String> = from(&a["orphansNow"])?;
            let before: HashSet<String> = from(&a["orphansBefore"])?;
            let plan = plan_orphan_park(&current, &before, a["uiStateRows"].as_i64().unwrap_or(0), a["enabled"] == true);
            let line = format_orphan_park_plan(&plan);
            json!({ "plan": plan, "line": line })
        }
        "nodeRun" => {
            let db = db()?;
            value(sql(list().iter().map(|t| topic_is_node_run(&db, t.as_str())).collect::<rusqlite::Result<Vec<_>>>())?)
        }
        "stayLocal" => {
            let db = db()?;
            value(sql(run_stay_local_sweep(&db, &Writers(&db)))?)
        }
        "silent" => {
            let db = db()?;
            let machines: Vec<SampledMachine> = from(&a["machines"])?;
            let reports = sql(run_silent_node_cure(&db, &Writers(&db), &machines, a["hours"].as_f64().unwrap_or(0.0), now))?;
            json!({ "reports": reports, "notes": sql(paused_board_notes(&db, now))? })
        }
        "uiState" => {
            let db = db()?;
            let orphans = sql(purge_orphan_topic_refs(&db, &Writers(&db)))?;
            let panes = sql(purge_archived_browser_panes(&db, &Writers(&db)))?;
            let filtered = drop_archived_browser_panes_in_db(&db, a["payload"].clone());
            json!({ "orphans": orphans, "panes": panes, "filtered": filtered })
        }
        "orphanRows" => {
            let store = Store(std::sync::Mutex::new(db()?));
            let live: HashSet<String> = from(&a["live"])?;
            let owed = finalize_orphaned_running_tools(&store, &live, None, now);
            value(owed.iter().map(|o| [&o.session_key, &o.tool_call_id]).collect::<Vec<_>>())
        }
        "cacheDir" => value(list().iter().map(|p| usable_cache_dir(text(p), Path::new(text(&a["home"])))).collect::<Vec<_>>()),
        "orphanRounds" => {
            let rounds: Vec<OffloadRound> = from(&a["rounds"])?;
            let lines: Vec<String> = from(&a["lines"])?;
            value(pick_orphans(rounds, &lines, a["now"].as_f64().unwrap_or(0.0), a["afterMin"].as_f64().unwrap_or(0.0)))
        }
        other => return Err(format!("no op {other}")),
    })
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut out = tokio::io::stdout();
    while let Some(line) = lines.next_line().await? {
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(request) => answer(&request).await.unwrap_or_else(|e| json!({ "driverError": e })),
            Err(e) => json!({ "driverError": e.to_string() }),
        };
        out.write_all(format!("{}\n", topics_server_core::js::stringify(&reply)).as_bytes()).await?;
        out.flush().await?;
    }
    Ok(())
}
