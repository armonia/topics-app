//! Parity operations of the `external` modules. The ports are faked from the
//! arguments of each call.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use crate::close_state::phrase;
use crate::external::request_audit::{card_request_sources, ChatRequestAudit, Judged};
use crate::external::verbatim_asks::with_person_asks;
use crate::external::{
    archive_topic, client_chat, bridge_topic_map, chat_fork, chat_fork_store, chat_move, chat_tools, chat_turn_origin, claude_transcript_path as tpath,
    claude_transcript_title::TitleScanner, external_jcode_sessions as jcode, external_sessions, external_sessions_registry as registry,
    finished_session_archive as finished, opencode_session, orphan_sessions, shared_chat_find, shared_chat_fork, shared_chat_move::ChatDestination,
    thread_skeleton, topic_browser_teardown, topic_changes, transcript_fork, transcript_keeper, transcript_retention, watched_chat,
};
use crate::ports::{
    AdoptedChat, ArchiveHost, ChangesGit, ChatMoveHost, ClientHub, DiffStatEntry, DirectProviders, ExternalSession, MachineMarks, Numstat, ScanOptions,
    SessionProjects, SubagentRow, TaskDiffRange, TaskRangeQuery, ToolDetails,
};

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("")
}

fn o<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v[k].as_str()
}

fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn strings(v: &Value) -> Vec<String> {
    list(v).iter().filter_map(|x| x.as_str().map(str::to_string)).collect()
}

fn open(args: &Value) -> Result<Connection, String> {
    Connection::open(s(args, "db")).map_err(|e| e.to_string())
}

fn say(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn to_json(v: impl serde::Serialize) -> Result<Value, String> {
    serde_json::to_value(v).map_err(say)
}

struct Fake<'a>(&'a Value);

impl MachineMarks for Fake<'_> {
    fn has_machine_mark(&self, blocks: Option<&Value>) -> bool {
        let kinds = ["goal-nudge", "hook-nudge", "goal-stop", "dispatched-envelope", "machine-stop", "background-notice", "process-exit", "subagent-result", "scheduled-job", "card-born", "request-audit"];
        blocks.is_some_and(|b| list(b).iter().any(|b| kinds.contains(&s(b, "kind"))))
    }
}

impl DirectProviders for Fake<'_> {
    fn is_direct_provider_name(&self, name: &str) -> bool {
        strings(&self.0["direct"]).iter().any(|d| name.starts_with(d.as_str()))
    }
}

impl SessionProjects for Fake<'_> {
    fn owning_project(&self, cwd: &str, candidates: &[String]) -> Option<String> {
        candidates
            .iter()
            .filter(|c| topics_server_core::paths::is_inside(Path::new(cwd), Path::new(c)))
            .max_by_key(|c| c.len())
            .cloned()
    }
    fn project_id(&self, path: &str) -> String {
        format!("p:{path}")
    }
    fn is_alive(&self, pid: f64) -> bool {
        list(&self.0["alive"]).iter().any(|p| p.as_f64() == Some(pid))
    }
}

impl ClientHub for Fake<'_> {
    fn is_client_folder(&self, folder: Option<&str>) -> bool {
        folder.is_some_and(|f| strings(&self.0["clientFolders"]).iter().any(|c| c == f))
    }
    fn is_client_token(&self, token: &str) -> bool {
        strings(&self.0["clientTokens"]).iter().any(|m| token.contains(m.as_str()))
    }
}

struct MoveWorld {
    topics: RefCell<Vec<Value>>,
    rows: RefCell<Vec<Value>>,
    log: RefCell<Vec<Value>>,
    coordinator: String,
}

impl MoveWorld {
    fn find(&self, key: &str, value: &str) -> Option<Value> {
        self.topics.borrow().iter().find(|t| s(t, key) == value).cloned()
    }
}

impl ChatMoveHost for MoveWorld {
    fn topic_by_id(&self, id: &str) -> Option<Value> {
        self.find("id", id)
    }
    fn topic_by_session_key(&self, key: &str) -> Option<Value> {
        self.find("sessionKey", key)
    }
    fn save_topic(&self, topic: &Value) -> Result<(), String> {
        for t in self.topics.borrow_mut().iter_mut().filter(|t| t["id"] == topic["id"]) {
            *t = topic.clone();
        }
        self.log.borrow_mut().push(json!(["save", topic["id"]]));
        Ok(())
    }
    fn reopen(&self, id: &str) {
        for t in self.topics.borrow_mut().iter_mut().filter(|t| s(t, "id") == id) {
            t["archived"] = false.into();
        }
        self.log.borrow_mut().push(json!(["reopen", id]));
    }
    fn announce(&self, id: &str) {
        self.log.borrow_mut().push(json!(["announce", id]));
    }
    fn is_global_coordinator(&self, key: &str) -> bool {
        key == self.coordinator
    }
    fn cwd_of(&self, _topic: &Value) -> String {
        "/cwd".into()
    }
    fn list_if_only_project_chat(&self, _topic: &mut Value) {}
    fn parent_of(&self, key: &str) -> Option<String> {
        let rows = self.rows.borrow();
        let row = rows.iter().find(|r| s(r, "id") == key).or_else(|| rows.iter().find(|r| s(r, "sessionKey") == key))?;
        Some(s(row, "parent").to_string())
    }
    fn subagent_row(&self, key: &str) -> Option<SubagentRow> {
        let rows = self.rows.borrow();
        let row = rows.iter().find(|r| s(r, "sessionKey") == key)?;
        Some(SubagentRow { id: s(row, "id").into(), parent_session_key: s(row, "parent").into(), state: s(row, "state").into() })
    }
    fn pending_results(&self, id: &str) -> usize {
        self.rows.borrow().iter().find(|r| s(r, "id") == id).map_or(0, |r| r["pending"].as_u64().unwrap_or(0) as usize)
    }
    fn release_subagent(&self, id: &str) -> Result<(), String> {
        self.rows.borrow_mut().retain(|r| s(r, "id") != id);
        Ok(())
    }
    fn reparent_subagent(&self, id: &str, parent: &str) -> Result<(), String> {
        for r in self.rows.borrow_mut().iter_mut().filter(|r| s(r, "id") == id) {
            r["parent"] = parent.into();
        }
        Ok(())
    }
    fn adopt_chat(&self, chat: &AdoptedChat) -> bool {
        self.rows.borrow_mut().push(json!({ "id": chat.id, "sessionKey": chat.session_key, "parent": chat.parent_session_key, "state": "retired", "pending": 0 }));
        true
    }
}

struct ArchiveWorld<'a> {
    args: &'a Value,
    log: RefCell<Vec<Value>>,
}

impl ArchiveWorld<'_> {
    fn note(&self, v: Value) {
        self.log.borrow_mut().push(v);
    }
}

impl ArchiveHost for ArchiveWorld<'_> {
    fn topic_by_id(&self, id: &str) -> Option<Value> {
        list(&self.args["topics"]).iter().find(|t| s(t, "id") == id).cloned()
    }
    fn save_topic(&self, topic: &Value) -> Result<(), String> {
        self.note(json!(["save", topic["id"], topic["archived"]]));
        Ok(())
    }
    fn unread_count(&self, id: &str) -> f64 {
        self.args["unread"][id].as_f64().unwrap_or(0.0)
    }
    fn save_unread(&self, id: &str, _at: &str, count: u32) -> Result<(), String> {
        self.note(json!(["unread", id, count]));
        Ok(())
    }
    fn broadcast(&self, frame: Value) {
        self.note(json!(["broadcast", frame["type"]]));
    }
    fn purge_from_ui_state(&self, id: &str) -> Result<(), String> {
        self.note(json!(["purge", id]));
        match o(self.args, "purgeError") {
            Some(e) => Err(e.into()),
            None => Ok(()),
        }
    }
    fn drop_evidence(&self, id: &str) {
        self.note(json!(["evidence", id]));
    }
    fn restore_in_ui_state(&self, id: &str) {
        self.note(json!(["restore", id]));
    }
    fn park_claude_session(&self, key: &str) {
        self.note(json!(["park", key]));
    }
    fn stop_processes(&self, id: &str) {
        self.note(json!(["stop", id]));
    }
    fn record_retirement(&self, id: &str, _at: &str) {
        self.note(json!(["retire", id]));
    }
    fn clear_retirement(&self, id: &str) {
        self.note(json!(["clearRetirement", id]));
    }
    fn cancel_pending_ask(&self, key: &str, reason: &str) {
        self.note(json!(["cancelAsk", key, reason]));
    }
    fn set_attention_closed(&self, _id: &str, _archived: bool) {}
}

/// Git run for real, with a minimal reading of its two `-z` formats.
struct GitFake;

/// Git for real, the helpers of other crates answered as the case says (what Bun's own gave).
struct Canned<'a>(&'a Value);

impl ToolDetails for Canned<'_> {
    fn derive_tool_detail(&self, name: &str, args: Option<&Value>) -> Value {
        GitFake.derive_tool_detail(name, args)
    }
}

impl ChangesGit for Canned<'_> {
    fn git(&self, cwd: &str, args: &[&str]) -> (i32, String) {
        GitFake.git(cwd, args)
    }
    fn parse_porcelain_z(&self, text: &str) -> Vec<(String, String)> {
        GitFake.parse_porcelain_z(text)
    }
    fn parse_numstat_z(&self, text: &str) -> Vec<Numstat> {
        GitFake.parse_numstat_z(text)
    }
    fn diff_stat(&self, _cwd: &str, _range: &str, _untracked: bool, _cap: Option<usize>) -> Vec<DiffStatEntry> {
        serde_json::from_value(self.0["stat"].clone()).unwrap_or_default()
    }
    fn task_diff_range(&self, _query: &TaskRangeQuery) -> Option<TaskDiffRange> {
        serde_json::from_value(self.0["range"].clone()).ok()
    }
    fn revs_of_range(&self, _cwd: &str, _range: &str, _live: bool) -> Value {
        self.0["revs"].clone()
    }
}

impl ToolDetails for GitFake {
    fn derive_tool_detail(&self, name: &str, args: Option<&Value>) -> Value {
        if name == "TodoWrite" || name == "todo_write" {
            return json!({ "type": "todo", "items": args.map(|a| a["todos"].clone()).unwrap_or(Value::Null) });
        }
        json!({ "type": "unknown" })
    }
}

impl ChangesGit for GitFake {
    fn git(&self, cwd: &str, args: &[&str]) -> (i32, String) {
        match std::process::Command::new("git").args(args).current_dir(cwd).output() {
            Ok(out) => (out.status.code().unwrap_or(1), String::from_utf8_lossy(&out.stdout).into_owned()),
            Err(_) => (1, String::new()),
        }
    }
    fn parse_porcelain_z(&self, text: &str) -> Vec<(String, String)> {
        text.split('\0').filter(|e| e.len() > 3).map(|e| (e[3..].to_string(), e[..2].to_string())).collect()
    }
    fn parse_numstat_z(&self, text: &str) -> Vec<Numstat> {
        let mut parts = text.split('\0');
        let mut out = Vec::new();
        while let Some(entry) = parts.next() {
            let mut cols = entry.splitn(3, '\t');
            let (Some(a), Some(r), Some(path)) = (cols.next(), cols.next(), cols.next()) else { continue };
            // `--no-index` names both sides after an empty path.
            let path = if path.is_empty() { parts.next().and(parts.next()).unwrap_or("") } else { path };
            out.push(Numstat { path: path.into(), added: a.parse().unwrap_or(0.0), removed: r.parse().unwrap_or(0.0), binary: a == "-" });
        }
        out
    }
    fn diff_stat(&self, _cwd: &str, _range: &str, _untracked: bool, _cap: Option<usize>) -> Vec<DiffStatEntry> {
        Vec::new()
    }
    fn task_diff_range(&self, _query: &TaskRangeQuery) -> Option<TaskDiffRange> {
        None
    }
    fn revs_of_range(&self, _cwd: &str, _range: &str, _live: bool) -> Value {
        Value::Null
    }
}

fn titles() -> &'static TitleScanner {
    static SCANNER: OnceLock<TitleScanner> = OnceLock::new();
    SCANNER.get_or_init(TitleScanner::default)
}

struct Census {
    sessions: Vec<ExternalSession>,
}

impl external_sessions::CensusHost for Census {
    fn known_session_ids(&self) -> Result<Vec<String>, String> {
        Ok(Vec::new())
    }
    fn candidate_paths(&self) -> Result<Vec<String>, String> {
        Ok(Vec::new())
    }
    fn project_id(&self, path: &str) -> String {
        format!("p:{path}")
    }
    fn scan(&self, _opts: &ScanOptions) -> Result<Vec<ExternalSession>, String> {
        Ok(self.sessions.clone())
    }
}

fn run(op: &str, a: &Value) -> Option<Result<Value, String>> {
    let home = PathBuf::from(s(a, "home"));
    Some(match op {
        "find" => {
            let mut result = shared_chat_find::ChatFindResult::default();
            let max = a["maxHits"].as_u64().map(|n| n as usize);
            shared_chat_find::append_chat_find(&mut result, list(&a["messages"]), s(a, "query"), a["matchCase"] == true, max);
            to_json(result)
        }
        "forkMode" => Ok(json!([shared_chat_fork::fork_mode_for(o(a, "name"), &Fake(a)), shared_chat_fork::is_side_question_topic_id(s(a, "id"))])),
        "forkPoint" => Ok(json!(chat_fork::fork_point_index(list(&a["thread"]), &Fake(a)).map_or(-1, |i| i as i64))),
        "copyThread" => chat_fork::copy_thread_for_fork(list(&a["rows"])).map(Value::from),
        "lastMain" => chat_fork::last_main_assistant(s(a, "jsonl")).and_then(to_json),
        "mainForText" => chat_fork::main_assistant_for_text(s(a, "jsonl"), s(a, "text")).and_then(to_json),
        "forkBlocker" => {
            let point: Option<chat_fork::TranscriptPoint> = serde_json::from_value(a["transcript"]["last"].clone()).ok();
            let transcript = a.get("transcript").map(|_| point.as_ref());
            Ok(json!(chat_fork::cli_fork_blocker(list(&a["thread"]), a["point"].as_u64().unwrap_or(0) as usize, transcript)))
        }
        "forkStart" => {
            let origin: Option<chat_fork::ForkOrigin> = serde_json::from_value(a["origin"].clone()).ok();
            to_json(chat_fork::fork_start_for(origin.as_ref(), s(a, "id"), a["exists"] == true))
        }
        "forkStore" => (|| {
            let db = open(a)?;
            let key = s(a, "sessionKey");
            if let Some(row) = a.get("insert") {
                let opt = |k: &str| o(row, k).map(str::to_string);
                chat_fork_store::insert_chat_fork(&db, &chat_fork_store::ChatForkRow {
                    session_key: s(row, "sessionKey").into(), parent_topic_id: s(row, "parentTopicId").into(), parent_name: s(row, "parentName").into(),
                    fork_point_message_id: s(row, "forkPointMessageId").into(), runtime: s(row, "runtime").into(), parent_ref: opt("parentRef"),
                    parent_at: opt("parentAt"), branch_ref: opt("branchRef"), created_at: s(row, "createdAt").into(),
                }).map_err(say)?;
            }
            if a["consume"] == true {
                chat_fork_store::consume_fork(&db, key).map_err(say)?;
            }
            let origin = chat_fork_store::read_fork_origin(&db, key).map_err(say)?;
            let mut pending: Vec<String> = chat_fork_store::pending_fork_sessions(&db).map_err(say)?.into_iter().collect();
            pending.sort();
            Ok(json!({ "origin": origin, "pending": pending }))
        })(),
        "chatTools" => (|| {
            let db = if a.get("db").is_some() { Some(open(a)?) } else { None };
            if let (Some(db), Some(tools)) = (&db, a.get("insert")) {
                chat_tools::insert_chat_tools(db, s(a, "sessionKey"), &strings(tools), "2026-01-01").map_err(say)?;
            }
            let tools = chat_tools::read_chat_tools(db.as_ref(), s(a, "sessionKey")).map_err(say)?;
            let mut keys: Vec<String> = chat_tools::limited_chat_keys(db.as_ref()).map_err(say)?.into_iter().collect();
            keys.sort();
            Ok(json!({ "tools": tools, "keys": keys }))
        })(),
        "requestedTools" => Ok(match chat_tools::requested_chat_tools(a.get("raw")) {
            Ok(tools) => json!({ "tools": tools }),
            Err(()) => json!({ "invalid": true }),
        }),
        "origin" => {
            let body = &a["body"];
            let origin = chat_turn_origin::chat_turn_origin(&chat_turn_origin::ChatTurnInput {
                internal: a["internal"] == true, sent_by_agent: a["sentByAgent"] == true, channel_sender: a["channelSender"] == true, body,
            });
            let origin = match origin {
                chat_turn_origin::ChatOrigin::Person => json!({ "kind": "person" }),
                chat_turn_origin::ChatOrigin::Automation(source) => json!({ "kind": "automation", "source": source }),
            };
            Ok(json!({
                "origin": origin, "machine": chat_turn_origin::is_machine_body(body), "person": chat_turn_origin::is_person_sender(body),
                "wake": chat_turn_origin::is_automatic_wake(body), "nudge": chat_turn_origin::is_nudge(body),
            }))
        }
        "steered" => {
            let mut top = a["top"].clone();
            let into = o(a, "into");
            chat_turn_origin::attended_by_steer(Some(&mut top), into, a.get("replay"));
            Ok(json!({ "mark": chat_turn_origin::steered_mark(into, a.get("replay"), a.get("route")), "top": top }))
        }
        "move" => (|| {
            let db = open(a)?;
            let world = MoveWorld {
                topics: RefCell::new(list(&a["topics"]).to_vec()),
                rows: RefCell::new(list(&a["rows"]).to_vec()),
                log: RefCell::default(),
                coordinator: s(a, "coordinator").into(),
            };
            if let Some(key) = o(a, "grant") {
                chat_move::set_move_grant(&db, key, true, "me", "2026-01-01").map_err(say)?;
            }
            let actor = match o(&a["actor"], "sessionKey") {
                Some(key) => chat_move::MoveActor::Agent { session_key: key.into() },
                None => chat_move::MoveActor::Person { label: s(&a["actor"], "label").into() },
            };
            let answer = chat_move::move_chat(&db, &world, &actor, s(a, "topicId"), &ChatDestination::from_json(&a["to"]), false, "NOW");
            let answer = match answer {
                Ok(m) => json!({ "ok": true, "topic": m.topic, "undo": m.undo.to_json(), "changed": m.changed }),
                Err(e) => json!({ "ok": false, "status": e.status, "error": e.error, "code": e.code }),
            };
            Ok(json!({ "answer": answer, "rows": *world.rows.borrow(), "log": *world.log.borrow() }))
        })(),
        "dirName" => Ok(json!(tpath::claude_project_dir_name(s(a, "cwd")))),
        "transcript" => {
            let (cwd, id) = (s(a, "cwd"), s(a, "id"));
            let text = |p: PathBuf| p.to_string_lossy().into_owned();
            let orphaned = tpath::is_transcript_orphaned(&tpath::OrphanCheck {
                home: &home, cwd: o(a, "cwd"), claude_session_id: o(a, "id"),
                updated_at_ms: a["updatedAtMs"].as_f64().unwrap_or(0.0), now_ms: a["nowMs"].as_f64().unwrap_or(0.0), grace_ms: a["graceMs"].as_f64().unwrap_or(0.0),
                transcript_exists: &|p| p.exists(),
                find_anywhere: Some(&|id| tpath::find_claude_transcript(&home, cwd, id).is_some()),
            });
            Ok(json!({
                "candidates": tpath::claude_transcript_candidates(&home, cwd, id).into_iter().map(text).collect::<Vec<_>>(),
                "path": text(tpath::claude_transcript_path(&home, cwd, id)),
                "found": tpath::find_claude_transcript(&home, cwd, id).map(text),
                "orphaned": orphaned,
            }))
        }
        "title" => Ok(json!(titles().title(Path::new(s(a, "path"))))),
        "jcode" => to_json(jcode::JcodeScanner::default().scan(
            &jcode::JcodeScan {
                sessions_dir: s(a, "dir").into(), now_ms: a["now"].as_f64().unwrap_or(0.0), active_ms: a["activeMs"].as_f64(),
                window_ms: a["windowMs"].as_f64(), limit: a["limit"].as_u64().map(|n| n as usize), candidate_paths: strings(&a["candidatePaths"]),
                ..Default::default()
            },
            &Fake(a),
        )),
        "scanAll" => {
            let providers: Vec<registry::SessionProvider> = list(&a["providers"])
                .iter()
                .map(|p| {
                    let found: Result<Vec<ExternalSession>, String> = serde_json::from_value(p["sessions"].clone()).map_err(say);
                    let found = if p["fails"] == true { Err("boom".to_string()) } else { found };
                    registry::SessionProvider { name: "fake", scan: Box::new(move |_| found.clone()) }
                })
                .collect();
            let opts = ScanOptions { known_session_ids: strings(&a["known"]).into_iter().collect(), ..Default::default() };
            to_json(registry::scan_all_external_sessions(&providers, &opts, &|_, _| {}))
        }
        "census" => (|| {
            let sessions: Vec<ExternalSession> = serde_json::from_value(a["sessions"].clone()).map_err(say)?;
            let service = external_sessions::ExternalSessionsService::new(
                Box::new(Census { sessions }),
                external_sessions::CensusOptions { projects_dir: s(a, "projectsDir").into(), worktree_root: s(a, "worktreeRoot").into(), ..Default::default() },
            );
            let at = s(a, "path");
            Ok(json!({
                "list": service.list(false), "byProject": service.by_project(),
                "activeAt": service.active_at(at), "activeInside": service.active_inside(at),
            }))
        })(),
        "opencode" => {
            let path = Path::new(s(a, "db"));
            Ok(json!([
                opencode_session::discover_opencode_session_id(path, s(a, "cwd"), a["sinceMs"].as_f64().unwrap_or(0.0), a["skewMs"].as_f64()),
                opencode_session::derive_opencode_session_title(path, s(a, "id")),
            ]))
        }
        "orphans" => {
            let set = |k: &str| strings(&a[k]).into_iter().collect::<HashSet<_>>();
            to_json(orphan_sessions::scan_orphan_sessions(&orphan_sessions::OrphanScanInput {
                live_session_ids: strings(&a["liveSessionIds"]), referenced_ids: set("referencedIds"),
                attached_ids: set("attachedIds"), sub_agent_ids: set("subAgentIds"),
            }))
        }
        "referenced" => Ok(json!(orphan_sessions::referenced_session_ids_in(s(a, "value")))),
        "skeleton" => (|| {
            let rows: Vec<thread_skeleton::SkeletonRow> = serde_json::from_value(a["rows"].clone()).map_err(say)?;
            let active: HashMap<String, i64> = serde_json::from_value(a["active"].clone()).map_err(say)?;
            let mut warnings = Vec::new();
            let thread = thread_skeleton::walk_active_thread(&rows, &|k| active.get(k).copied(), &mut |w| warnings.push(w));
            let thread: Vec<Value> = thread
                .iter()
                .map(|n| json!([rows.get(n.row).map(|r| r.id.as_str()), n.sibling_count, n.active_branch_index]))
                .collect();
            Ok(json!({ "thread": thread, "warnings": warnings }))
        })(),
        "fork" => (|| {
            let taken = strings(&a["taken"]);
            let result = transcript_fork::find_fork_continuation(&transcript_fork::FindForkOptions {
                current_path: Path::new(s(a, "currentPath")), consumed_bytes: a["consumedBytes"].as_u64().unwrap_or(0),
                is_path_taken: Some(&|p| taken.iter().any(|t| t == p)), skip: None,
                max_candidates: a["maxCandidates"].as_u64().map(|n| n as usize), max_scan_bytes: a["maxScanBytes"].as_u64(),
                divergence_run: a["divergenceRun"].as_u64().map(|n| n as usize),
            })?;
            to_json(result)
        })(),
        "keep" => (|| {
            let db = open(a)?;
            let pass = transcript_keeper::keep_live_transcripts(&home, &db);
            let restored = match (o(a, "cwd"), o(a, "id"), transcript_keeper::keeper_dir_for(&db)) {
                (Some(cwd), Some(id), Some(dir)) => {
                    if let Some(remove) = o(a, "remove") {
                        std::fs::remove_file(remove).map_err(say)?;
                    }
                    transcript_keeper::restore_transcript(&home, &dir, cwd, id).map_err(say)?
                }
                _ => None,
            };
            Ok(json!({ "pass": pass, "restored": restored }))
        })(),
        "compressDays" => Ok(json!(transcript_retention::transcript_compress_days(o(a, "value")))),
        "toCompress" => serde_json::from_value::<Vec<transcript_retention::TranscriptFileStat>>(a["files"].clone())
            .map_err(say)
            .map(|files| json!(transcript_retention::files_to_compress(&files, a["now"].as_f64().unwrap_or(0.0), a["days"].as_f64().unwrap_or(0.0)))),
        "readJsonl" => transcript_retention::read_transcript_jsonl(Path::new(s(a, "path")), &|b| Ok(b.to_vec())).map(|t| json!(t)),
        "watched" => {
            let windows: Vec<watched_chat::Window> = list(&a["windows"])
                .iter()
                .map(|w| watched_chat::Window {
                    open: w["readyState"] == 1, open_topic_ids: strings(&w["open"]).into_iter().collect(),
                    presence_topic_ids: strings(&w["presence"]), focused_topic_id: o(w, "focused").map(str::to_string),
                })
                .collect();
            Ok(json!(watched_chat::chat_is_open_in_a_window(&windows, o(a, "topicId"))))
        }
        "bridge" => {
            let path = Path::new(s(a, "path"));
            let map = bridge_topic_map::BridgeTopicMap::default();
            Ok(json!({ "ids": map.ids_of_topic(s(a, "ref"), path), "key": bridge_topic_map::session_key_of_bridge_thread(s(a, "thread"), path) }))
        }
        "teardown" => (|| {
            let db = open(a)?;
            let frames = RefCell::new(Vec::new());
            let destroyed = RefCell::new(Vec::new());
            let report = topic_browser_teardown::purge_topic_browser_state(&db, &strings(&a["ids"]), &|f| frames.borrow_mut().push(f), &|c| {
                destroyed.borrow_mut().push(c.to_string())
            });
            Ok(json!({ "report": report, "frames": *frames.borrow(), "destroyed": *destroyed.borrow() }))
        })(),
        "finishedText" => {
            let phrases = phrase::parse_phrases(o(a, "phrases"));
            let text = s(a, "text");
            let said = phrase::read_close_phrase(text, &phrases);
            let refs: Vec<Value> = said.refs.iter().map(|r| match r {
                phrase::TextRef::Pr { repo, number } => json!({ "kind": "pr", "repo": repo, "prNumber": number }),
                phrase::TextRef::Card(id) => json!({ "kind": "card", "id": id }),
            }).collect();
            let verdict = said.verdict.map(|v| if v == phrase::Said::Closable { "closable" } else { "keep-open" });
            Ok(json!({ "phrases": phrases, "said": { "verdict": verdict, "asks": said.asks, "questions": said.questions, "reason": said.reason, "refs": refs, "onlyRefs": said.only_refs } }))
        }
        "finishedSweep" => (|| {
            let db = open(a)?;
            let phrases = strings(&a["phrases"]);
            let live = strings(&a["live"]);
            let done = finished::sweep_finished_sessions(
                &db, &phrases, &strings(&a["archivable"]).into_iter().collect(), a["now"].as_i64().unwrap_or(0), &|k| live.iter().any(|l| l == k),
                &|id| if id == s(a, "fail") { Err("no".into()) } else { Ok(()) }, &|_| {},
            )
            .map_err(say)?;
            let todos = finished::has_open_todos(&db, s(a, "todoKey"), &GitFake).map_err(say)?;
            Ok(json!({ "done": done, "todos": todos }))
        })(),
        "requestAudit" => (|| {
            let db = open(a)?;
            let card = card_request_sources(&db, s(a, "taskId")).map_err(say)?;
            let mut audit = ChatRequestAudit::default();
            let (prompts, said) = (RefCell::new(Vec::new()), RefCell::new(Vec::new()));
            let answers = strings(&a["answers"]);
            let turn = Cell::new(0);
            let judge = |prompt: &str, _: &str| {
                prompts.borrow_mut().push(prompt.to_string());
                let answer = answers[turn.replace(turn.get() + 1) % answers.len()].as_str();
                // `missing:<quote>|<quote>:<line>` or `ok:<line>|<line>`
                match answer.strip_prefix("missing:").and_then(|rest| rest.split_once(':')) {
                    Some((quotes, why)) => Judged::Missing {
                        why: why.to_string(),
                        missing: quotes.split('|').filter(|q| !q.is_empty()).map(str::to_string).collect(),
                        // A list with a line for every message of the case.
                        requests: (1..=40).map(|n| format!("#{n} all: missing")).collect(),
                    },
                    None => match answer.strip_prefix("ok:") {
                        Some(lines) => Judged::Ok(lines.split('|').map(str::to_string).collect()),
                        None => Judged::Unmeasured(answer.to_string()),
                    },
                }
            };
            let key = s(a, "sessionKey").to_string();
            let held: Vec<bool> = (0..a["passes"].as_u64().unwrap_or(0))
                .map(|_| audit.held(&db, std::slice::from_ref(&key), &|| Some("n1".into()), &judge, &|_, line| said.borrow_mut().push(line.to_string()), &|_| {}).contains(&key))
                .collect();
            let asks: Vec<(String, Option<String>)> = serde_json::from_value(a["asks"].clone()).map_err(|e| e.to_string())?;
            let quoted: Vec<String> = asks
                .iter()
                .map(|(key, task)| with_person_asks(&db, key, s(a, "mandate"), a["now"].as_i64().unwrap_or(0), task.as_deref()).map_err(say))
                .collect::<Result<_, _>>()?;
            Ok(json!({ "card": card, "held": held, "prompts": prompts.into_inner(), "said": said.into_inner(), "quoted": quoted }))
        })(),
        "archive" => (|| {
            let world = ArchiveWorld { args: a, log: RefCell::default() };
            let id = s(a, "topicId");
            let result = if a["reopen"] == true {
                let topic = archive_topic::reopen_topic_fully(&world, id, "NOW")?;
                json!(topic)
            } else {
                let r = archive_topic::archive_topic_fully(&world, id, "NOW")?;
                let mut out = json!({ "ok": r.ok });
                if r.not_found {
                    out["notFound"] = true.into();
                } else {
                    out["alreadyArchived"] = r.already_archived.into();
                    out["repaired"] = r.repaired.into();
                    if let Some(e) = r.purge_error {
                        out["purgeError"] = e.into();
                    }
                    out["topic"] = r.topic.unwrap_or(Value::Null);
                }
                out
            };
            Ok(json!({ "result": result, "log": *world.log.borrow() }))
        })(),
        "rangeFiles" => (|| {
            let stat: Vec<DiffStatEntry> = serde_json::from_value(a["stat"].clone()).map_err(say)?;
            let touched: Vec<topic_changes::TouchedFile> = serde_json::from_value(a["touched"].clone()).map_err(say)?;
            let tree = match (o(&a["tree"], "path"), o(&a["tree"], "name")) {
                (Some(p), _) => Some(topic_changes::TaskTree::Path(p.into())),
                (None, Some(n)) => Some(topic_changes::TaskTree::Name(n.into())),
                _ => None,
            };
            let (files, rest) = topic_changes::range_files(&stat, &touched, tree.as_ref());
            Ok(json!({ "files": files, "rest": rest }))
        })(),
        "aggregate" => to_json(topic_changes::aggregate_touched_files(list(&a["messages"]), &GitFake)),
        "refineKind" => Ok(json!(topic_changes::refine_kind(s(a, "kind"), o(a, "xy")))),
        "pathInTree" => Ok(json!(topic_changes::path_in_tree(Path::new(s(a, "root")), Path::new(s(a, "target"))))),
        "changes" => {
            let anchors: Option<topic_changes::TopicRangeAnchors> = serde_json::from_value(a["anchors"].clone()).ok();
            to_json(topic_changes::compute_topic_changes(&Canned(&a["canned"]), o(a, "cwd"), list(&a["messages"]), anchors.as_ref()))
        }
        "clientChats" => {
            let facts: HashMap<String, Value> = list(&a["chats"]).iter().map(|c| (s(c, "sessionKey").to_string(), c.clone())).collect();
            let of = |key: &str| {
                facts.get(key).map(|c| client_chat::ChatFacts { session_key: key.into(), project_path: o(c, "projectPath").map(str::to_string), topic_id: o(c, "topicId").map(str::to_string) })
            };
            let ids = |r: &str| strings(&a["ids"][r]);
            let cards = strings(&a["cards"]);
            let each: Vec<bool> = list(&a["chats"]).iter().filter_map(|c| of(s(c, "sessionKey"))).map(|c| client_chat::is_client_chat(&c, &Fake(a), &ids)).collect();
            let keys: Vec<String> = list(&a["chats"]).iter().map(|c| s(c, "sessionKey").to_string()).collect();
            let any = client_chat::any_live_client_chat(&keys, &of, &|k| cards.iter().any(|c| c == k), &Fake(a), &ids);
            Ok(json!({ "each": each, "any": any }))
        }
        _ => return None,
    })
}

pub fn dispatch(op: &str, args: &Value) -> Option<Result<Value, String>> {
    run(op, args)
}
