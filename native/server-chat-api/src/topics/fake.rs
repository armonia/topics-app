//! Ports over a JSON state, for the unit tests and the parity driver. Every
//! effect is recorded in order; nothing outside the process is touched.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

use serde_json::{json, Value};

use super::{js, ui_state, Request};
use crate::ports::*;

pub struct Fake {
    state: Mutex<Value>,
    effects: Mutex<Vec<Value>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl Fake {
    pub fn new(state: Value) -> Self {
        Self { state: Mutex::new(state), effects: Mutex::default() }
    }

    pub fn effects(&self) -> Vec<Value> {
        lock(&self.effects).clone()
    }

    fn get(&self, key: &str) -> Value {
        lock(&self.state)[key].clone()
    }

    fn flag(&self, key: &str) -> bool {
        js::truthy(&self.get(key))
    }

    fn text(&self, key: &str) -> String {
        self.get(key).as_str().unwrap_or_default().to_string()
    }

    fn listed(&self, key: &str, value: &str) -> bool {
        self.get(key).as_array().is_some_and(|a| a.iter().any(|v| v == value))
    }

    fn list(&self, key: &str) -> Vec<Value> {
        self.get(key).as_array().cloned().unwrap_or_default()
    }

    fn record(&self, effect: Value) {
        lock(&self.effects).push(effect);
    }

    fn put(&self, topic: &Value) {
        let id = js::to_string(&topic["id"]);
        let mut state = lock(&self.state);
        if !state["topics"].is_object() {
            state["topics"] = json!({});
        }
        state["topics"][id.as_str()] = topic.clone();
    }

    fn rows(&self) -> impl Iterator<Item = Value> {
        self.get("topics").as_object().cloned().unwrap_or_default().into_iter().map(|(_, v)| v)
    }
}

impl TopicsPorts for Fake {
    fn now_ms(&self) -> i64 {
        self.get("now").as_i64().unwrap_or(1_767_323_045_000)
    }
    fn new_uuid(&self) -> String {
        "00000000-1111-4222-8333-444444444444".into()
    }
    fn home_dir(&self) -> PathBuf {
        self.text("home").into()
    }
    fn app_data_dir(&self) -> PathBuf {
        self.text("appData").into()
    }
    fn server_cwd(&self) -> String {
        self.text("cwd")
    }
    fn resolve_path(&self, path: &str) -> PathBuf {
        path.into()
    }
    fn broadcast(&self, frame: Value) {
        self.record(json!({ "broadcast": frame }));
    }
    fn topic_by_id(&self, id: &str) -> Option<Value> {
        self.get("topics").get(id).cloned()
    }
    fn topic_by_session_key(&self, key: &str) -> Option<Value> {
        self.rows().find(|t| t["sessionKey"] == key)
    }
    fn load_topics(&self, archived: bool) -> Value {
        Value::Object(self.rows().filter(|t| js::truthy(&t["archived"]) == archived).map(|t| (js::to_string(&t["id"]), t)).collect())
    }
    fn count_topics(&self) -> i64 {
        self.rows().count() as i64
    }
    fn topic_ids_in_project(&self, path: &str) -> Vec<String> {
        self.rows().filter(|t| t["projectPath"] == path).map(|t| js::to_string(&t["id"])).collect()
    }
    fn slugify(&self, name: &str) -> String {
        name.to_lowercase().split(|c: char| !c.is_ascii_alphanumeric()).filter(|p| !p.is_empty()).collect::<Vec<_>>().join("-")
    }
    fn save_topic(&self, topic: &Value) {
        self.put(topic);
        self.record(json!({ "save": topic }));
    }
    fn save_topics(&self, topics: &[Value]) {
        topics.iter().for_each(|t| self.save_topic(t));
    }
    fn create_topic(&self, topic: &Value, _tools: Option<&[String]>) {
        self.save_topic(topic);
    }
    fn create_adopted_topic(&self, topic: &Value, session: &AdoptedSession, messages: &[Value]) -> Result<(), String> {
        self.save_topic(topic);
        self.record(json!({ "session": session, "messages": messages }));
        Ok(())
    }
    fn bind_claude_session(&self, session: &AdoptedSession) {
        self.record(json!({ "session": session }));
    }
    fn drop_evidence(&self, _id: &str) {}
    fn save_topics_and_unread(&self, topics: &[Value], unread: &[String], _now: &str) {
        self.save_topics(topics);
        self.record(json!({ "unread": unread }));
    }
    fn reorder_topics(&self, order: &[Value], _now: &str) {
        self.record(json!({ "reorder": order }));
    }
    fn archive_topic_fully(&self, id: &str) -> ArchiveOutcome {
        let mut topic = self.topic_by_id(id).unwrap_or_default();
        js::set(&mut topic, "archived", Some(Value::Bool(true)));
        self.put(&topic);
        let purge_error = ui_state::purge_topic_from_ui_state(self, id).err();
        self.record(json!({ "archive": id }));
        ArchiveOutcome { topic, purge_error }
    }
    fn reopen_topic_fully(&self, id: &str) -> Option<Value> {
        let mut topic = self.topic_by_id(id)?;
        js::set(&mut topic, "archived", Some(Value::Bool(false)));
        self.put(&topic);
        ui_state::restore_topic_in_ui_state(self, id);
        self.record(json!({ "reopen": id }));
        Some(topic)
    }
    fn rewrite_ui_state(&self, rewrite: &mut dyn FnMut(&str, &str) -> Option<String>) -> Result<Vec<UiStateRow>, String> {
        if self.flag("uiStateFails") {
            return Err("database is locked".into());
        }
        let mut seq = 0;
        let mut out = Vec::new();
        for row in self.list("uiState") {
            let (key, value) = (row[0].as_str().unwrap_or_default(), row[1].as_str().unwrap_or_default());
            if let Some(value) = rewrite(key, value) {
                seq += 1;
                out.push(UiStateRow { key: key.into(), value, server_seq: seq });
            }
        }
        Ok(out)
    }
    fn ui_state_rows(&self) -> Result<Vec<(String, String)>, String> {
        let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
        Ok(self.list("uiState").iter().map(|row| (text(&row[0]), text(&row[1]))).collect())
    }
    fn ui_state_put(&self, key: &str, value: &str) -> Result<i64, String> {
        self.record(json!({ "putUiState": key, "value": value }));
        Ok(1)
    }
    fn ui_state_delete(&self, key: &str) -> Result<(), String> {
        self.record(json!({ "deleteUiState": key }));
        Ok(())
    }
    fn purge_topic_browser_state(&self, id: &str) {
        self.record(json!({ "purgeBrowser": id }));
    }
    fn load_unread(&self) -> Value {
        self.get("unread")
    }
    fn update_unread_count(&self, id: &str) {
        self.record(json!({ "bumpUnread": id }));
    }
    fn local_messages(&self, key: &str) -> Vec<Value> {
        self.get("messages")[key].as_array().cloned().unwrap_or_default()
    }
    fn append_local_message(&self, key: &str, role: &str, content: &str) -> Value {
        self.record(json!({ "append": [key, role, content] }));
        json!({ "id": "stored-1", "role": role, "content": content, "timestamp": "2026-01-02T03:04:05.000Z" })
    }
    fn thread_messages(&self, key: &str, limit: Option<i64>, offset: Option<i64>) -> (Vec<Value>, i64) {
        let all = self.local_messages(key);
        self.record(json!({ "window": [limit, offset] }));
        let total = all.len() as i64;
        (all, total)
    }
    fn message_session_key(&self, id: &str) -> Option<String> {
        self.get("messageSessions")[id].as_str().map(str::to_string)
    }
    fn message_by_id(&self, id: &str) -> Option<Value> {
        self.message_session_key(id).map(|_| json!({ "id": id }))
    }
    fn lean_message(&self, message: Value) -> Value {
        message
    }
    fn search_transcripts(&self, _query: &Value, limit: &Value) -> Vec<Value> {
        self.record(json!({ "searchLimit": limit }));
        self.list("searchRows")
    }
    fn readable_answers(&self, content: &str) -> String {
        content.to_string()
    }
    fn topic_previews(&self, archived: bool) -> Value {
        json!({ "archived": archived })
    }
    fn active_stream_keys(&self) -> Vec<String> {
        self.list("streams").iter().filter_map(|v| v.as_str().map(str::to_string)).collect()
    }
    fn pending_input_since(&self, topic: &Value) -> Option<i64> {
        self.get("pendingInput")[topic["sessionKey"].as_str().unwrap_or_default()].as_i64()
    }
    fn human_hold_age_ms(&self, key: &str) -> Option<i64> {
        self.get("holdAge")[key].as_i64()
    }
    fn latest_row_body(&self, _db: &rusqlite::Connection, key: &str) -> Option<(Option<String>, Option<String>)> {
        self.get("latestRow")[key].as_str().map(|s| (Some(s.to_string()), None))
    }
    fn waiting_ask_started_at(&self, tool_calls: Option<String>, _blocks: Option<String>, _now: i64) -> Option<i64> {
        tool_calls.and_then(|t| t.parse().ok())
    }
    fn with_background_work(&self, sessions: Vec<Value>) -> Vec<Value> {
        sessions
    }
    fn command_services(&self) -> Value {
        json!([])
    }
    fn is_side_question_topic(&self, id: &str) -> bool {
        id.starts_with("side:")
    }
    fn provider_name(&self, topic: &Value) -> Result<String, String> {
        Ok(topic["provider"].as_str().unwrap_or("claude-code").to_string())
    }
    fn declared_provider_name(&self, name: Option<&str>, with_default: bool) -> Option<String> {
        name.map(str::to_string).or_else(|| with_default.then(|| "claude-code".to_string()))
    }
    fn apply_session_defaults(&self, asked: Value, _project: Option<&str>) -> Value {
        asked
    }
    fn requested_chat_tools(&self, tools: Option<&Value>) -> Result<Option<Vec<String>>, ()> {
        match tools {
            None | Some(Value::Null) => Ok(None),
            Some(Value::Array(a)) => {
                let names: Option<Vec<String>> = a.iter().map(|v| v.as_str().map(str::to_string)).collect();
                Ok(Some(names.ok_or(())?).filter(|n| !n.is_empty()))
            }
            Some(_) => Err(()),
        }
    }
    fn send_initial_message(&self, key: &str, content: &str) {
        self.record(json!({ "initialMessage": [key, content] }));
    }
    fn respawn_after_config_change(&self, topic: &Value, _autonomy: &Value, _model: &Value, effort_changed: bool) {
        self.record(json!({ "respawn": [topic["id"], effort_changed] }));
    }
    fn is_interface_request(&self, req: &Request) -> bool {
        req.header("x-topics-action-origin") == Some("interface")
    }
    fn is_verified_person(&self, _req: &Request) -> bool {
        self.flag("person")
    }
    fn person_only_body(&self, what: &str) -> Value {
        match self.get("personBody") {
            Value::Null => json!({ "error": what }),
            body => body,
        }
    }
    fn client_project_path_refused(&self, _req: &Request, path: &str) -> bool {
        self.listed("refusedPaths", path)
    }
    fn client_project_path_error(&self) -> &str {
        "project path refused"
    }
    fn is_global_orchestrator_topic(&self, id: &str) -> bool {
        self.listed("orchestrators", id)
    }
    fn is_global_orchestrator_session(&self, key: &str) -> bool {
        self.listed("orchestratorSessions", key)
    }
    fn is_eligible_orchestrator_session(&self, _key: &str) -> bool {
        self.flag("eligible")
    }
    fn present_orchestrator_topic(&self, topic: Value) -> Value {
        topic
    }
    fn canonical_project_path(&self, path: &str) -> String {
        match path.strip_prefix("~/") {
            Some(rest) => self.home_dir().join(rest).to_string_lossy().into_owned(),
            None => path.to_string(),
        }
    }
    fn projects(&self) -> Vec<ProjectRow> {
        serde_json::from_value(self.get("projects")).unwrap_or_default()
    }
    fn project_by_path(&self, path: &str) -> Option<ProjectRow> {
        self.projects().into_iter().find(|p| p.path == path)
    }
    fn canonical_project_of(&self, dir: &str) -> Option<ProjectRow> {
        self.project_by_path(dir)
    }
    fn match_project_ref_all(&self, reference: &str, candidates: &[(String, Option<String>, Option<String>)]) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for (path, name, slug) in candidates {
            let hit = name.as_deref() == Some(reference) || slug.as_deref() == Some(reference) || path.ends_with(&format!("/{reference}"));
            if hit && !out.contains(path) {
                out.push(path.clone());
            }
        }
        out
    }
    fn project_id_for_path(&self, path: &str) -> String {
        format!("id:{path}")
    }
    fn detect_project_path(&self, _messages: &[Value]) -> Option<String> {
        self.get("detected").as_str().map(str::to_string)
    }
    fn worktree(&self, id: &str) -> Option<Value> {
        self.get("worktrees").get(id).cloned()
    }
    fn worktree_by_abs_path(&self, path: &str) -> Option<Value> {
        self.get("worktrees").as_object()?.values().find(|w| w["absPath"] == path).cloned()
    }
    fn worktree_names(&self, project: &str) -> Vec<String> {
        self.get("worktrees")
            .as_object()
            .map(|m| m.values().filter(|w| w["projectId"] == project).filter_map(|w| w["name"].as_str().map(str::to_string)).collect())
            .unwrap_or_default()
    }
    fn create_worktree(&self, row: NewWorktree) -> String {
        self.record(json!({ "createWorktree": row }));
        "wt-new".into()
    }
    fn set_worktree_ready(&self, id: &str) {
        self.record(json!({ "worktreeReady": id }));
    }
    fn owner_marker(&self, path: &str) -> Option<OwnerMarker> {
        let creator = self.get("markers")[path].as_str()?.to_string();
        Some(OwnerMarker { creator, session_ref: None })
    }
    fn is_inside_worktree_root(&self, path: &str) -> bool {
        let root = self.text("worktreeRoot");
        !root.is_empty() && path.starts_with(&root)
    }
    fn worktree_roots_for(&self, _paths: &[String], known: &[String]) -> Value {
        // `worktreeRoot` names the project every known folder ending in `-wt` belongs to.
        let root = self.text("worktreeRoot");
        Value::Object(known.iter().filter(|p| p.ends_with("-wt")).map(|p| (p.clone(), json!(root))).collect())
    }

    fn registered_projects(&self) -> Vec<(String, bool)> {
        self.list("registered").iter().map(|p| (p["path"].as_str().unwrap_or_default().to_string(), p["standsAlone"] == true)).collect()
    }
    fn restore_archived_worktree(&self, id: &str) -> Result<(), String> {
        self.record(json!({ "restoreWorktree": id }));
        match self.get("restoreFails").as_str() {
            Some(why) => Err(why.to_string()),
            None => Ok(()),
        }
    }
    fn list_topic_in_project(&self, topic: &mut Value, gesture: bool) -> bool {
        let change = gesture && topic["listed"] != true;
        if change {
            js::set(topic, "listed", Some(Value::Bool(true)));
        }
        change
    }
    fn move_topic_pane_to_project(&self, id: &str, context: &str, project: &str) {
        self.record(json!({ "movePane": [id, context, project] }));
    }
    fn move_terminal_pane_to_project(&self, terminal: &Value, project: &str) -> (String, String) {
        self.record(json!({ "moveTerminal": [terminal["id"], project] }));
        ("pane-1".into(), "membership-1".into())
    }
    fn terminal_session(&self, id: &str) -> Option<Value> {
        self.get("terminals").get(id).cloned()
    }
    fn drop_turn_checkpoints(&self, project: &str, key: &str) {
        self.record(json!({ "dropCheckpoints": [project, key] }));
    }
    fn stop_topic_processes(&self, id: &str) {
        self.record(json!({ "stopProcesses": id }));
    }
    fn stop_session_processes(&self, key: &str) {
        self.record(json!({ "stopSessionProcesses": key }));
    }
    fn park_topic_session(&self, key: &str) {
        self.record(json!({ "park": key }));
    }
    fn record_retirement(&self, id: &str, _at: &str, why: &str) {
        self.record(json!({ "retire": [id, why] }));
    }
    fn clear_retirement(&self, id: &str) {
        self.record(json!({ "unretire": id }));
    }
    fn set_topic_closed(&self, id: &str, closed: bool) {
        self.record(json!({ "closed": [id, closed] }));
    }
    fn parse_transcript_facts(&self, text: &str) -> TranscriptFacts {
        let cwd = text.lines().find_map(|l| serde_json::from_str::<Value>(l).ok()?["cwd"].as_str().map(str::to_string));
        TranscriptFacts { cwd, ..Default::default() }
    }
    fn parse_transcript_messages(&self, text: &str) -> Vec<Value> {
        text.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).collect()
    }
    fn resolve_adopted_checkout(&self, cwd: &str) -> AdoptedCheckout {
        match self.get("checkout") {
            Value::Null => AdoptedCheckout { project_dir: cwd.to_string(), ..Default::default() },
            c => AdoptedCheckout {
                project_dir: c["projectDir"].as_str().unwrap_or(cwd).to_string(),
                worktree_dir: c["worktreeDir"].as_str().map(str::to_string),
                worktree_name: c["worktreeName"].as_str().map(str::to_string),
            },
        }
    }
    /// `policies`: the policy in force for a chat in that project, by path; `""` is no project.
    fn effective_policy(&self, topic: &Value) -> Option<&'static str> {
        let policy = self.get("policies")[topic["projectPath"].as_str().unwrap_or("")].as_str()?.to_string();
        ["ask", "review", "auto-apply", "yolo"].into_iter().find(|p| **p == policy)
    }
    fn autonomy_for_permission_mode(&self, _mode: Option<&str>) -> Option<String> {
        None
    }
    fn resumable_claude_sessions(&self, project: &str, owned: &HashSet<String>, before: Option<&str>) -> Value {
        let mut owned: Vec<&String> = owned.iter().collect();
        owned.sort();
        json!({ "project": project, "owned": owned, "before": before })
    }
    fn is_valid_slash_command_name(&self, name: &str) -> bool {
        !name.contains('/')
    }
    fn slash_command_source(&self, name: &str, cwd: &str) -> Option<Value> {
        (name == "known").then(|| json!({ "name": name, "cwd": cwd }))
    }
    fn slash_menu_entries(&self, provider: Option<&str>, key: Option<&str>, project: Option<&str>, cwd: &str) -> Value {
        json!({ "provider": provider, "sessionKey": key, "projectPath": project, "cwd": cwd })
    }
    fn task_for_topic(&self, id: &str) -> Option<Value> {
        self.get("tasks").get(id).cloned()
    }
    fn topic_changes(&self, inputs: &TopicChangeInputs) -> Value {
        json!(inputs)
    }
    fn resolve_change_target(&self, _inputs: &TopicChangeInputs) -> Option<DiffTarget> {
        let target = self.get("diffTarget");
        (!target.is_null()).then_some(DiffTarget(target))
    }
    fn diff_stat(&self, target: &DiffTarget) -> Vec<Value> {
        target.0["stat"].as_array().cloned().unwrap_or_default()
    }
    fn diff_file_patch(&self, _t: &DiffTarget, file: &str, full: bool, original: Option<&str>) -> Option<Value> {
        (file != "bad").then(|| json!({ "file": file, "full": full, "orig": original }))
    }
    fn diff_bundle(&self, target: &DiffTarget) -> (Value, Value) {
        (json!({ "stat": target.0["stat"] }), json!(null))
    }
    fn serve_diff_blob(&self, _t: &DiffTarget, file: &str, blob: &str) -> (u16, Vec<(String, String)>, Vec<u8>) {
        (200, Vec::new(), format!("{file}:{blob}").into_bytes())
    }
    fn can_start_chat_preview(&self) -> bool {
        self.flag("preview")
    }
    fn start_chat_preview(&self, id: &str) {
        self.record(json!({ "preview": id }));
    }
}
