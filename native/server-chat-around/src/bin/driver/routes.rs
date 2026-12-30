//! The "routes" group of the parity driver. Collaborators are a `world` JSON:
//! every port call is logged as `[name, ...args]` and answers
//! `world["name:<first arg>"]`, else `world[name]`, else null.
//! `{"__throw": message}` is a throw.

use std::collections::HashSet;
use std::sync::Mutex;

use serde_json::{json, Map, Value};
use topics_server_chat_around::autoname::{handle_auto_name, run_naming, NamingClaims};
use topics_server_chat_around::browser_bridge::{announce, task_id_prefix_of, Announce, BrowserBridge};
use topics_server_chat_around::claude_pane_args::{claude_pane_args, PaneArgs};
use topics_server_chat_around::clear_policy::clear_action_for;
use topics_server_chat_around::command_routing::*;
use topics_server_chat_around::control_tools::*;
use topics_server_chat_around::env_alias::*;
use topics_server_chat_around::kimi_bin::kimi_bin_spec;
use topics_server_chat_around::live_work::*;
use topics_server_chat_around::outbound::*;
use topics_server_chat_around::person_key::*;
use topics_server_chat_around::ports::*;
use topics_server_chat_around::slash_command_menu::*;
use topics_server_chat_around::subagent_processes::subagent_processes;

#[derive(Default)]
struct Fake {
    world: Value,
    log: Mutex<Vec<Value>>,
    claims: NamingClaims,
}

impl Fake {
    fn new(world: &Value) -> Self {
        Fake { world: world.clone(), log: Mutex::default(), claims: NamingClaims::default() }
    }
    fn log(&self, entry: Value) {
        self.log.lock().unwrap_or_else(|p| p.into_inner()).push(entry);
    }
    fn call(&self, name: &str, args: Value) -> Value {
        let mut entry = vec![Value::from(name)];
        entry.extend(args.as_array().cloned().unwrap_or_default());
        let keyed = args[0].as_str().and_then(|key| self.world.get(format!("{name}:{key}")));
        let answer = keyed.or_else(|| self.world.get(name)).cloned().unwrap_or(Value::Null);
        self.log(Value::Array(entry));
        answer
    }
    fn try_call(&self, name: &str, args: Value) -> Result<Value, String> {
        let answer = self.call(name, args);
        match answer.get("__throw").and_then(Value::as_str) {
            Some(message) => Err(message.to_string()),
            None => Ok(answer),
        }
    }
    fn thrown(&self, name: &str, args: Value) -> Result<Value, Thrown> {
        self.try_call(name, args).map_err(Thrown)
    }
    fn flag(&self, name: &str, args: Value) -> bool {
        truthy(&self.call(name, args))
    }
    fn text(&self, name: &str, args: Value) -> Option<String> {
        self.call(name, args).as_str().map(str::to_string)
    }
    fn some(&self, name: &str, args: Value) -> Option<Value> {
        Some(self.call(name, args)).filter(|v| !v.is_null())
    }
    fn list(&self, name: &str, args: Value) -> Vec<Value> {
        self.call(name, args).as_array().cloned().unwrap_or_default()
    }
    fn strings(&self, name: &str, args: Value) -> Vec<String> {
        self.list(name, args).iter().filter_map(Value::as_str).map(str::to_string).collect()
    }
    fn config(&self, name: &str, args: Value) -> Result<Value, ConfigError> {
        let answer = self.call(name, args);
        if let Some(message) = answer["__config"].as_str() {
            return Err(ConfigError::Config { message: message.into(), variable: answer["variable"].as_str().map(str::to_string) });
        }
        match answer["__throw"].as_str() {
            Some(message) => Err(ConfigError::Thrown(message.into())),
            None => Ok(answer),
        }
    }
    fn route(&self, name: &str, args: Value) -> RouteAnswer {
        let answer = self.call(name, args);
        RouteAnswer { status: answer["status"].as_u64().unwrap_or(200) as u16, body: answer["body"].clone() }
    }
    fn refusal(&self, name: &str, args: Value) -> Result<Value, (String, u16)> {
        let answer = self.call(name, args);
        match answer["error"].as_str() {
            Some(error) => Err((error.into(), answer["status"].as_u64().unwrap_or(400) as u16)),
            None => Ok(answer),
        }
    }
    fn control(&self, name: &str, args: Value) -> Result<Value, ControlToolError> {
        let answer = self.call(name, args);
        match answer["__throw"].as_str() {
            Some(message) => Err(ControlToolError { message: message.into(), code: answer["code"].as_str().map(str::to_string) }),
            None => Ok(answer),
        }
    }
    fn logged(self) -> Value {
        Value::Array(self.log.into_inner().unwrap_or_else(|p| p.into_inner()))
    }
}

impl PaneHost for Fake {
    fn agent_system_prompt(&self) -> String {
        self.text("systemPrompt", json!([])).unwrap_or_default()
    }
    fn pane_settings(&self) -> Value {
        self.call("paneSettings", json!([]))
    }
    fn launch_args(&self, launch: &Value) -> Vec<String> {
        self.strings("launchArgs", json!([launch]))
    }
}

impl SlashHost for Fake {
    fn command_files(&self, home: &str, cwd: &str) -> Vec<CommandFile> {
        let field = |v: &Value, k: &str| v[k].as_str().unwrap_or_default().to_string();
        self.list("commandFiles", json!([home, cwd])).iter().map(|f| CommandFile { name: field(f, "name"), file: field(f, "file"), kind: field(f, "kind") }).collect()
    }
    fn disabled_skills(&self, home: &str, cwd: &str) -> HashSet<String> {
        self.strings("disabledSkills", json!([home, cwd])).into_iter().collect()
    }
    fn engine_commands(&self, session_key: Option<&str>, provider: &str, project_path: Option<&str>) -> Option<EngineList> {
        let answer = self.some("engineCommands", json!([session_key, provider, project_path]))?;
        Some(EngineList { commands: answer["commands"].as_array().cloned().unwrap_or_default(), from: answer["from"].as_str().unwrap_or_default().into() })
    }
    fn native_skills(&self, home: &str, cwd: &str) -> Vec<(String, String)> {
        let field = |v: &Value, k: &str| v[k].as_str().unwrap_or_default().to_string();
        self.list("nativeSkills", json!([home, cwd])).iter().map(|s| (field(s, "name"), field(s, "description"))).collect()
    }
}

impl ControlHost for Fake {
    fn switch_topic(&self, _from: &Value, target: &str) -> Result<String, ControlToolError> {
        let answer = self.control("switchTopic", json!([target]))?;
        if let Some(message) = answer["__fail"].as_str() {
            return Err(ControlToolError { message: message.into(), code: answer["code"].as_str().map(str::to_string) });
        }
        Ok(answer.as_str().unwrap_or_default().into())
    }
    fn create_topic(&self, _from: &Value, title: &str) -> Result<String, ControlToolError> {
        Ok(self.control("createTopic", json!([title]))?.as_str().unwrap_or_default().into())
    }
    fn resolve_project_ref(&self, reference: &str) -> Option<String> {
        self.text("resolveProjectRef", json!([reference]))
    }
    fn bind_topic_to_project(&self, topic_id: &str, dir: &str) -> Result<(), ControlToolError> {
        self.control("bind", json!([topic_id, dir])).map(drop)
    }
    fn list_project_dirs(&self) -> Option<Vec<String>> {
        self.some("listProjectDirs", json!([])).map(|v| v.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect())
    }
    fn scaffold_project(&self, name: &str, known: &[String]) -> Result<(String, bool), ControlToolError> {
        let answer = self.control("scaffold", json!([name, known]))?;
        Ok((answer["dir"].as_str().unwrap_or_default().into(), truthy(&answer["exists"])))
    }
    fn project_created(&self, topic: &Value, dir: &str) -> Result<(), ControlToolError> {
        self.control("projectCreated", json!([topic["id"], dir])).map(drop)
    }
    fn resolve_tab(&self, reference: &str) -> Option<Option<Value>> {
        let answer = self.call("resolveTab", json!([reference]));
        (answer != "unwired").then_some(Some(answer).filter(|v| !v.is_null()))
    }
}

impl AutoNameHost for Fake {
    fn topic_by_id(&self, id: &str) -> Option<Value> {
        self.some("topicById", json!([id]))
    }
    fn is_orchestrator_topic(&self, id: &str) -> bool {
        self.flag("orchestratorTopic", json!([id]))
    }
    fn local_messages(&self, session_key: &str) -> Result<Vec<Value>, Thrown> {
        Ok(self.thrown("messages", json!([session_key]))?.as_array().cloned().unwrap_or_default())
    }
    fn detect_project_path(&self, _messages: &[Value]) -> Option<String> {
        self.text("detectProjectPath", json!([]))
    }
    fn bind_topic_to_project(&self, topic: Value, dir: &str) -> Result<(), Thrown> {
        self.thrown("bind", json!([topic["id"], dir])).map(drop)
    }
    fn readable_answers(&self, content: &str) -> String {
        content.to_string()
    }
    fn slugify(&self, name: &str) -> String {
        name.to_ascii_lowercase().replace(' ', "-")
    }
    fn save_topic(&self, topic: &Value) -> Result<(), Thrown> {
        let mut shown = topic.clone();
        shown["updatedAt"] = "<now>".into();
        self.thrown("saveTopic", json!([shown])).map(drop)
    }
    fn naming_claims(&self) -> &NamingClaims {
        &self.claims
    }
    fn broadcast(&self, frame: Value) {
        let mut shown = frame;
        if shown["topic"].is_object() {
            shown["topic"]["updatedAt"] = "<now>".into();
        }
        self.call("broadcast", json!([shown]));
    }
    fn now_ms(&self) -> i64 {
        1_700_000_000_000
    }
    async fn complete(&self, _topic_id: &str, prompt: &str) -> Result<String, String> {
        Ok(self.try_call("complete", json!([prompt]))?.as_str().unwrap_or_default().into())
    }
}

impl PersonKeyHost for Fake {
    fn signer_is_human(&self, _request: &Request) -> bool {
        self.flag("signerHuman", json!([]))
    }
    fn is_paired_owner_device(&self, _request: &Request) -> bool {
        self.flag("pairedOwner", json!([]))
    }
    fn has_root_anchor(&self) -> bool {
        self.flag("rootAnchor", json!([]))
    }
    fn approve_key(&self, fingerprint: &str) {
        self.call("approve", json!([fingerprint]));
    }
    async fn send_code(&self) -> Result<(), (String, u16)> {
        self.refusal("sendCode", json!([])).map(drop)
    }
    fn passkeys(&self) -> Vec<Value> {
        self.list("passkeys", json!([]))
    }
    fn parse_passkey(&self, body: Value) -> Result<(Value, String), (String, u16)> {
        let found = self.refusal("parsePasskey", json!([body]))?;
        Ok((body, found["fingerprint"].as_str().unwrap_or_default().into()))
    }
    async fn install_passkey(&self, passkey: Value) -> Result<String, (String, u16)> {
        Ok(self.refusal("registerPasskey", json!([passkey]))?["fingerprint"].as_str().unwrap_or_default().into())
    }
    fn consume_approval(&self, approval: &str) -> bool {
        self.flag("approved", json!([approval]))
    }
    fn ask_passkey_approval(&self, fingerprint: &str) {
        self.call("askPasskey", json!([fingerprint]));
    }
    async fn key_status(&self) -> Map<String, Value> {
        self.call("keyStatus", json!([])).as_object().cloned().unwrap_or_default()
    }
    async fn is_verified_person(&self, _request: &Request) -> bool {
        self.flag("verifiedPerson", json!([]))
    }
    async fn enroll_key(&self, public_key: Option<&Value>, replace_signature: Option<&Value>, code: Option<&Value>) -> Result<bool, (String, u16)> {
        Ok(truthy(&self.refusal("enroll", json!([public_key, replace_signature, code]))?["replaced"]))
    }
    fn broadcast(&self, frame: Value) {
        self.call("broadcast", json!([frame]));
    }
    fn push_to_phone(&self, title: &str, body: &str, tag: &str) {
        self.call("push", json!([{ "title": title, "body": body, "tag": tag }]));
    }
}

impl LiveWorkHost for Fake {
    fn live_cli_children(&self, parent_key: &str) -> Vec<Value> {
        self.list("cliChildren", json!([parent_key]))
    }
    fn running_subagents(&self, parent_key: Option<&str>) -> Vec<Value> {
        self.list("running", json!([parent_key]))
    }
    fn ended_subagents(&self, parent_key: &str) -> Vec<Value> {
        self.list("ended", json!([parent_key]))
    }
    fn child_phase(&self, id: &str) -> Option<String> {
        self.text("phase", json!([id]))
    }
    fn has_unreported_turn(&self, id: &str) -> bool {
        self.some("unreportedTurn", json!([id])).is_some()
    }
    fn subagent(&self, id: &str) -> Option<Value> {
        self.some("subagent", json!([id]))
    }
    fn live_commands(&self, topic_id: &str) -> Value {
        self.call("commands", json!([topic_id]))
    }
    fn lean_messages(&self, session_key: &str) -> Result<Vec<Value>, Thrown> {
        Ok(self.thrown("leanMessages", json!([session_key]))?.as_array().cloned().unwrap_or_default())
    }
    fn hydrate_message(&self, message: &mut Value) -> Result<(), Thrown> {
        self.thrown("hydrate", json!([message["id"]])).map(drop)
    }
    fn summarize_tool_input(&self, name: &str, input: &Value) -> String {
        self.text("summarize", json!([name, input])).unwrap_or_default()
    }
    fn live_work_rows(&self, input: Value) -> Vec<Value> {
        self.log(json!(["liveWorkRows", input]));
        self.world["rows"].as_array().cloned().unwrap_or_default()
    }
    fn native_child_weight(&self, child: &Value) -> Option<Value> {
        self.some("nativeWeight", json!([child["id"]]))
    }
    fn cli_child_weight(&self, child: &Value) -> Option<Value> {
        self.some("cliWeight", json!([child["id"]]))
    }
    fn subagent_plan(&self, id: &str) -> Option<Value> {
        self.some("plan", json!([id]))
    }
    fn topic_by_session_key(&self, session_key: &str) -> Option<Value> {
        self.some("topicBySession", json!([session_key]))
    }
}

impl BrowserHost for Fake {
    fn has_service(&self) -> bool {
        self.world["service"] != false
    }
    fn is_orchestrator_session(&self, session_key: &str) -> bool {
        self.flag("orchestratorSession", json!([session_key]))
    }
    fn is_orchestrator_topic(&self, topic_id: &str) -> bool {
        self.flag("orchestratorTopic", json!([topic_id]))
    }
    fn topic_by_id(&self, id: &str) -> Option<Value> {
        self.some("topicById", json!([id]))
    }
    fn topic_by_session_key(&self, session_key: &str) -> Option<Value> {
        self.some("topicBySession", json!([session_key]))
    }
    fn terminal_session(&self, id: &str) -> Option<TerminalRef> {
        let t = self.some("terminal", json!([id]))?;
        let field = |k: &str| t[k].as_str().unwrap_or_default().to_string();
        Some(TerminalRef { id: field("id"), name: field("name"), cwd: field("cwd") })
    }
    fn context_id_for_topic(&self, topic: &Value) -> String {
        self.text("contextIdForTopic", json!([topic["id"]])).unwrap_or_default()
    }
    fn task_for_topic(&self, topic_id: &str) -> Option<String> {
        self.text("taskForTopic", json!([topic_id]))
    }
    fn task_tab_context_id(&self, task_id: &str, topic_id: &str, name: Option<&str>) -> String {
        let head = |s: &str| s.chars().take(8).collect::<String>();
        let slug = self.slug(name.unwrap_or_default());
        if slug.is_empty() { format!("task-{}-a{}", head(task_id), head(topic_id)) } else { format!("task-{}-n{slug}", head(task_id)) }
    }
    fn slug_tab_name(&self, name: &str) -> String {
        self.slug(name)
    }
    fn is_agent_owned(&self, topic: &Value) -> bool {
        truthy(&topic["subagentOf"]) || truthy(&topic["parentId"]) || topic["mcpPolicy"] == "bridge-only"
    }
    fn browser_host_topic_of(&self, topic: &Value) -> Option<String> {
        self.text("hostTopic", json!([topic["id"]]))
    }
    fn mark_navigated(&self, topic_id: &str) {
        self.log(json!(["navigated", topic_id]));
    }
    fn save_topic(&self, topic: &Value) -> Result<(), Thrown> {
        self.thrown("saveTopic", json!([topic])).map(drop)
    }
    fn persist_task_tab(&self, task_id: &str, context_id: &str, url: &str, title: &str) {
        self.call("persistTaskTab", json!([task_id, context_id, url, title]));
    }
    fn attach_login_handle(&self, context_id: &str, handle: &str) {
        self.call("attachLogin", json!([context_id, handle]));
    }
    fn broadcast(&self, frame: Value) {
        self.call("broadcast", json!([frame]));
    }
    fn now_ms(&self) -> i64 {
        1_700_000_000_000
    }
    fn pane_attached(&self, context_id: &str) -> bool {
        self.flag("paneAttached", json!([context_id]))
    }
    fn native_pane(&self, context_id: &str) -> bool {
        self.flag("nativePane", json!([context_id]))
    }
    fn resolve_agent_url(&self, url: &str) -> Result<String, String> {
        Ok(self.try_call("resolveUrl", json!([url]))?.as_str().unwrap_or(url).to_string())
    }
    async fn open_pane(&self, request: OpenPaneRequest) -> Result<OpenPaneOutcome, Thrown> {
        let mut shown = Map::new();
        shown.insert("contextId".into(), request.context_id.clone().into());
        shown.insert("url".into(), request.url.clone().into());
        if let Some(title) = &request.title {
            shown.insert("title".into(), title.clone().into());
        }
        shown.insert("projectPath".into(), request.project_path.clone().unwrap_or(Value::Null));
        if let Some(surface) = request.surface {
            shown.insert("surface".into(), surface.into());
        }
        if let Some(force) = request.force_open {
            shown.insert("forceOpen".into(), force.into());
        }
        if let Some(fatal) = request.navigation_fatal {
            shown.insert("navigationFatal".into(), fatal.into());
        }
        self.log(json!(["openPane", shown]));
        announce(&request.announce, &request.url, self);
        let answer = self.world["openPane"].clone();
        if let Some(message) = answer["__throw"].as_str() {
            return Err(Thrown(message.into()));
        }
        Ok(OpenPaneOutcome {
            answer: RouteAnswer { status: answer["status"].as_u64().unwrap_or(200) as u16, body: answer["body"].clone() },
            thrown: answer["thrown"].as_str().map(str::to_string),
        })
    }
    async fn focus_pane(&self, context_id: &str) -> Result<bool, Thrown> {
        Ok(truthy(&self.thrown("focusPane", json!([context_id]))?))
    }
    async fn destroy_context(&self, context_id: &str) -> Result<(), String> {
        self.try_call("destroyContext", json!([context_id])).map(drop)
    }
    fn bridged_tool(&self, endpoint: &str) -> Option<String> {
        self.world["bridged"][endpoint].as_str().map(str::to_string)
    }
    async fn dispatch_tool(&self, tool: &str, args: Value, context_id: &str) -> Result<Value, String> {
        self.try_call("dispatch", json!([tool, args, context_id]))
    }
    async fn auto_open_for_page_op(&self, tool: &str, _topic: &Value, context_id: &str, is_task_topic: bool, last_attempt: Option<i64>, _announce: Announce) -> Result<Option<i64>, Thrown> {
        self.log(json!(["autoOpen", tool, context_id, is_task_topic, last_attempt.is_some()]));
        Ok(self.world["autoOpen"].as_i64())
    }
    fn live_context_ids(&self) -> Vec<String> {
        self.strings("liveIds", json!([]))
    }
    async fn list_tabs(&self, own: Option<&str>) -> Result<Value, String> {
        self.try_call("listTabs", json!([own]))
    }
    fn token_ok(&self, _request: &Request) -> bool {
        self.world["token"] != false
    }
    fn announce_login_request(&self, context_id: &str, detached: bool, topic_id: Option<&str>, session_key: Option<&str>) -> Result<(), Thrown> {
        self.thrown("loginRequest", json!([context_id, detached, topic_id, session_key])).map(drop)
    }
    async fn login_done(&self, request: &Request) -> Result<Option<RouteAnswer>, Thrown> {
        self.log(json!(["loginDone", request.path]));
        Ok(None)
    }
    fn warn(&self, tool: &str, context_id: &str, status: u16, reason: &str) {
        self.call("warn", json!([tool, context_id, status, reason]));
    }
}

impl Fake {
    fn slug(&self, name: &str) -> String {
        let lower = name.to_ascii_lowercase();
        let parts: Vec<&str> = lower.split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit())).filter(|p| !p.is_empty()).collect();
        parts.join("-").chars().take(32).collect::<String>().trim_end_matches('-').to_string()
    }
}

impl OutboundHost for Fake {
    fn is_orchestrator_session(&self, session_key: &str) -> bool {
        self.flag("orchestratorSession", json!([session_key]))
    }
    fn topic_by_session_key(&self, session_key: &str) -> Option<Value> {
        self.some("topicBySession", json!([session_key]))
    }
    fn streaming(&self, session_key: &str) -> Option<Value> {
        self.some("streaming", json!([session_key]))
    }
    fn broadcast(&self, frame: Value) {
        self.call("broadcast", json!([frame]));
    }
    fn update_tool_call(&self, session_key: &str, tool_call_id: &str, fields: Value, row_id: &str) {
        self.call("updateToolCall", json!([session_key, tool_call_id, fields, row_id]));
    }
    fn flush_turn_body(&self, session_key: &str) {
        self.call("flush", json!([session_key]));
    }
    fn recent_message_rows(&self, session_key: &str, _limit: usize) -> Result<Vec<Value>, Thrown> {
        Ok(self.thrown("rows", json!([session_key]))?.as_array().cloned().unwrap_or_default())
    }
    fn is_waiting_tool_row(&self, row: &Value, _tool_name: &str) -> bool {
        truthy(&row["waiting"])
    }
    fn card_of_session(&self, session_key: &str) -> Option<(String, String)> {
        let card = self.some("card", json!([session_key]))?;
        Some((card["taskId"].as_str().unwrap_or_default().into(), card["projectId"].as_str().unwrap_or_default().into()))
    }
    fn write_comment(&self, comment: &CardComment, message_id: Option<&str>) -> Result<Option<String>, Thrown> {
        let written = self.thrown("comment", json!([comment.task_id, comment.project_id, comment.content, comment.options, message_id, comment.quiet]))?;
        Ok(written.as_str().map(str::to_string))
    }
    fn task(&self, task_id: &str, _project_id: &str) -> Result<Option<Value>, Thrown> {
        Ok(Some(self.thrown("task", json!([task_id]))?).filter(|v| !v.is_null()))
    }
    async fn confirm(&self, request: ConfirmRequest) -> Result<ConfirmOutcome, String> {
        let shown = json!({ "sessionKey": request.session_key, "toolName": request.tool_name, "header": request.header, "summary": request.summary, "digest": request.digest, "legMs": request.leg_ms, "hold": request.hold });
        let answer = self.try_call("confirm", json!([shown]))?;
        let text = |k: &str| answer[k].as_str().map(str::to_string);
        Ok(match answer["state"].as_str() {
            Some("pending") => ConfirmOutcome::Pending { hold: text("hold"), ask_id: text("askId"), tool_call_id: text("toolCallId") },
            Some("refused") => ConfirmOutcome::Refused { reason: text("reason").unwrap_or_default() },
            _ => ConfirmOutcome::Confirmed,
        })
    }
    fn delivery_key(&self, raw: Option<&Value>) -> Option<String> {
        raw.and_then(Value::as_str).filter(|k| !k.is_empty()).map(str::to_string)
    }
    fn ledger_state(&self, key: &str) -> Option<String> {
        self.text("ledgerState", json!([key]))
    }
    fn ledger_payload(&self, key: &str) -> Option<Value> {
        self.some("ledgerPayload", json!([key]))
    }
    fn ledger_hold(&self, key: &str, payload: &Value) -> bool {
        self.flag("ledgerHold", json!([key, payload]))
    }
    fn ledger_update_payload(&self, key: &str, payload: &Value) {
        self.call("ledgerUpdate", json!([key, payload]));
    }
    fn ledger_drop(&self, key: &str, reason: &str) -> bool {
        self.flag("ledgerDrop", json!([key, reason]))
    }
    fn ledger_start(&self, key: &str) -> bool {
        self.flag("ledgerStart", json!([key]))
    }
    fn answer_known(&self, key: &str, hold: Option<&str>) -> RouteAnswer {
        self.route("answerKnown", json!([key, hold]))
    }
    async fn send_confirmed(&self, payload: &Value, account: &Value, key: Option<&str>) -> RouteAnswer {
        self.route("sendConfirmed", json!([payload, account, key]))
    }
    fn mail_roster(&self) -> Result<Value, ConfigError> {
        self.config("mailRoster", json!([]))
    }
    fn pick_account(&self, _roster: &Value, requested: Option<&str>) -> Result<Value, ConfigError> {
        self.config("pickAccount", json!([requested]))
    }
    fn freeze_attachments(&self, session_key: &str, files: &[(std::path::PathBuf, String)]) -> Result<Value, ConfigError> {
        let shown: Vec<Value> = files.iter().map(|(path, name)| json!({ "path": path, "name": name })).collect();
        self.config("freeze", json!([session_key, shown]))
    }
    fn discard_staging(&self, dir: &str) {
        self.call("discard", json!([dir]));
    }
    fn short_subject(&self, subject: &str) -> String {
        subject.to_string()
    }
    fn announced_cut(&self, text: &str, _max_chars: usize) -> String {
        text.to_string()
    }
    fn gmail_sends_mail(&self, _service: &str, _resource: &str, _subresource: &str, method: &str) -> bool {
        method == "send"
    }
    fn decode_raw_mail(&self, body: Option<&Value>) -> Option<Value> {
        body.and_then(|b| b.get("mail")).cloned()
    }
    fn google_write_summary(&self, call: &str, params: Option<&str>, body: Option<&str>, _body_value: Option<&Value>, max_chars: usize) -> String {
        format!("{call}|{}|{}|{max_chars}", params.unwrap_or("null"), body.unwrap_or("null"))
    }
    fn google_config(&self) -> Result<GoogleConfig, ConfigError> {
        let c = self.config("googleConfig", json!([]))?;
        let field = |k: &str| c[k].as_str().unwrap_or_default().to_string();
        Ok(GoogleConfig { config_dir: field("configDir"), client_secret_file: field("clientSecretFile"), cli: c["cli"].as_str().map(str::to_string) })
    }
    fn google_client(&self, file: &str) -> Result<GoogleClient, ConfigError> {
        let c = self.config("googleClient", json!([file]))?;
        let field = |k: &str| c[k].as_str().unwrap_or_default().to_string();
        Ok(GoogleClient { client_id: field("clientId"), client_secret: field("clientSecret") })
    }
    fn resolve_google_cli(&self, cli: Option<&str>) -> Result<String, ConfigError> {
        Ok(self.config("resolveCli", json!([cli]))?.as_str().unwrap_or_default().into())
    }
    async fn run_cli(&self, file: &str, argv: &[String], extra_env: Vec<(String, String)>, timeout_ms: u64) -> Result<CliRun, Thrown> {
        let env: Map<String, Value> = extra_env.into_iter().map(|(k, v)| (k, v.into())).collect();
        let run = self.thrown("runCli", json!([file, argv, env, timeout_ms]))?;
        let field = |k: &str| run[k].as_str().unwrap_or_default().to_string();
        Ok(CliRun { timed_out: truthy(&run["timedOut"]), exit_code: run["exitCode"].as_i64(), stdout: field("stdout"), stderr: field("stderr") })
    }
}

fn request(value: &Value) -> Request {
    let body = value["body"].as_str().unwrap_or_default().as_bytes().to_vec();
    Request { method: value["method"].as_str().unwrap_or("POST").into(), path: value["path"].as_str().unwrap_or_default().into(), headers: Vec::new(), body }
}

fn shown(answer: Option<RouteAnswer>) -> Value {
    answer.map_or(Value::Null, |a| json!({ "status": a.status, "body": a.body }))
}

fn outcome(result: Result<Option<RouteAnswer>, Thrown>) -> Value {
    match result {
        Ok(answer) => json!({ "answer": shown(answer) }),
        Err(_) => json!({ "thrown": true }),
    }
}

pub fn call(name: &str, args: &[Value]) -> Result<Value, String> {
    let arg = |i: usize| args.get(i).cloned().unwrap_or(Value::Null);
    let text = |i: usize| args.get(i).and_then(Value::as_str);
    let runtime = tokio::runtime::Builder::new_current_thread().enable_time().build().map_err(|e| e.to_string())?;
    let logged = |mut out: Value, fake: Fake| {
        out["log"] = fake.logged();
        out
    };
    Ok(match name {
        "declaredProviderName" => json!(declared_provider_name(text(0), text(1))),
        "reasoningElsewhereMessage" => json!(reasoning_elsewhere_message(text(0))),
        "fallbackModelFor" => json!(fallback_model_for(text(0), text(1), |n| arg(2)[n].as_str().map(str::to_string))),
        "clearActionFor" => json!({ "kind": clear_action_for(truthy(&arg(0)), truthy(&arg(1))).kind() }),
        "warnDeprecatedEnv" => json!(warn_deprecated_env(text(0).unwrap_or_default(), text(1).unwrap_or_default())),
        "resetEnv" => {
            reset_deprecated_env_warnings();
            Value::Null
        }
        "kimiSpec" => {
            let s = kimi_bin_spec(text(0).unwrap_or_default(), text(1).unwrap_or_default());
            json!({ "agentId": s.agent_id, "binary": s.binary, "envVar": s.env_var, "windowsDirs": s.windows_dirs, "posixPaths": s.posix_paths })
        }
        "subagentProcesses" => {
            let now = text(1).unwrap_or_default().to_string();
            Value::Array(subagent_processes(arg(0).as_array().map(Vec::as_slice).unwrap_or_default(), || now.clone()))
        }
        "claudePaneArgs" => {
            let (input, fake) = (arg(0), Fake::new(&arg(1)));
            let field = |k: &str| input[k].as_str().map(str::to_string);
            let o = PaneArgs {
                resume: field("resume"),
                session_id: field("sessionId"),
                skip_permissions: truthy(&input["skipPermissions"]),
                launch: input.get("launch").cloned(),
                effort: field("effort"),
                mcp: input["mcp"].as_object().map(|m| (m["path"].as_str().unwrap_or_default().to_string(), truthy(&m["strict"]))),
            };
            json!(claude_pane_args(&o, &fake))
        }
        "humanBytes" => json!(human_bytes(arg(0).as_u64().unwrap_or_default())),
        "gate" => {
            let fake = Fake::new(&arg(0));
            let unattended = gate_unattended(&fake, "s1");
            let row = gate_last_tool_row(&fake, "s1", "tool").map(|r| r["id"].clone());
            gate_paint(&fake, "s1", "tc", &json!({ "q": 1 }), text(1));
            let commented = add_comment(&fake, CardComment { task_id: "t".into(), project_id: "p".into(), content: "c".into(), options: vec!["y".into()], session_key: Some("s1".into()), quiet: false });
            logged(json!({ "unattended": unattended, "row": row, "commented": commented }), fake)
        }
        "googleCallWrites" => json!(google_call_writes(text(0).unwrap_or_default())),
        "payloadDigest" => json!(payload_digest(&arg(0))),
        "describeSlashFile" => json!(describe_slash_file(std::path::Path::new(text(0).unwrap_or_default()))),
        "controlSpecs" => json!({ "specs": control_tool_specs(), "tools": control_tools(), "is": [is_control_tool("new_topic"), is_control_tool("nope")] }),
        "taskIdPrefix" => json!(task_id_prefix_of(text(0).unwrap_or_default())),
        "control" => {
            let fake = Fake::new(&arg(0));
            let out = match dispatch_control_tool_call(text(1).unwrap_or_default(), &arg(2), &arg(3), &fake) {
                Ok(said) => json!({ "ok": said }),
                Err(error) => json!({ "message": error.message, "code": error.code }),
            };
            logged(out, fake)
        }
        "slashMenu" => {
            let (fake, q) = (Fake::new(&arg(0)), arg(1));
            let field = |k: &str| q[k].as_str().map(str::to_string);
            let query = SlashMenuQuery { provider: field("provider"), session_key: field("sessionKey"), project_path: field("projectPath"), cwd: field("cwd").unwrap_or_default(), home: field("home").unwrap_or_default() };
            let entries = slash_menu_entries(&query, &fake);
            logged(json!({ "entries": entries }), fake)
        }
        "autoName" => {
            let fake = Fake::new(&arg(0));
            let out = match handle_auto_name(&request(&arg(1)), &fake) {
                Ok(Some((answer, job))) => {
                    if let Some(job) = job {
                        runtime.block_on(run_naming(job, &fake));
                    }
                    json!({ "answer": shown(Some(answer)) })
                }
                Ok(None) => json!({ "answer": null }),
                Err(_) => json!({ "thrown": true }),
            };
            logged(out, fake)
        }
        "personKey" => {
            let fake = Fake::new(&arg(0));
            let answer = runtime.block_on(handle_person_key(&request(&arg(1)), &fake));
            logged(json!({ "answer": shown(answer) }), fake)
        }
        "personKeyEvents" => {
            let fake = Fake::new(&arg(0));
            person_key_changed(arg(1), &fake);
            person_key_enroll_requested(text(2).unwrap_or_default(), None, &fake);
            logged(json!({}), fake)
        }
        "liveWork" => {
            let (fake, topic) = (Fake::new(&arg(0)), arg(1));
            let work = live_work_of(topic["id"].as_str().unwrap_or_default(), topic["sessionKey"].as_str().unwrap_or_default(), &fake);
            logged(json!({ "work": work }), fake)
        }
        "liveChildren" => {
            let fake = Fake::new(&arg(0));
            let work = live_children_of(&fake);
            logged(json!({ "work": work }), fake)
        }
        "browser" => {
            let fake = Fake::new(&arg(0));
            let mut bridge = BrowserBridge::default();
            bridge.task_browser_disabled = truthy(&fake.world["taskBrowserOff"]);
            let answers: Vec<Value> = arg(1).as_array().into_iter().flatten().map(|r| outcome(runtime.block_on(bridge.handle(&request(r), &fake)))).collect();
            logged(json!({ "answers": answers }), fake)
        }
        "outbound" => {
            let fake = Fake::new(&arg(0));
            let out = outcome(runtime.block_on(handle_outbound(&request(&arg(1)), &fake)));
            logged(out, fake)
        }
        other => return Err(format!("unknown function {other}")),
    })
}
