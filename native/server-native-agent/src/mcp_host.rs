//! [`Ports`] answered by the crates of the port that own each function, for the
//! server without Bun. What the running server has to provide (the daemon token
//! check, the writer of `messages`) comes in as closures.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use topics_server_landing::records::feedback::{pick_feedback, ThreadComment};
use async_trait::async_trait;
use axum::http::HeaderMap;
use serde_json::{json, Map, Value};
use crate::mcp::{connect_mcp_server, McpConnection as Child};
use crate::ports::{McpChildEnv, TopicsHandlers};
use crate::tools::topics::TopicsArgs;
use crate::api::ToolSpec;
use topics_server_system_around::product::ports::ViewsShared;

use topics_server_mcp::api::BridgeArgs;
use topics_server_mcp::ports::{CookieScan, McpConnection, Ports, RoutePorts, ViewSummary};
use topics_server_mcp::server::{node_platform, Bridge, Progress};
use topics_server_mcp::{catalog, extras};

/// `withoutGatewayToken()` of `scripts/lib/bridge/child-env.ts`.
pub struct ChildEnv;

impl McpChildEnv for ChildEnv {
    fn vars(&self) -> Vec<(OsString, OsString)> {
        std::env::vars_os().filter(|(name, _)| name != "GATEWAY_TOKEN" && name != "TOPICS_SECRET_AGE_IDENTITY").collect()
    }
}

/// The server-rendered view needs only the escaping; the empty app draws nothing else.
struct Shell;

impl ViewsShared for Shell {
    fn escape_html(&self, text: &str) -> String {
        text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
    }
    fn rank_metrics(&self, _: &Value) -> Vec<Value> {
        Vec::new()
    }
    fn metric_labels_in_order(&self, _: &Value) -> Vec<String> {
        Vec::new()
    }
    fn rank_columns(&self, _: &Value) -> Vec<Vec<Value>> {
        Vec::new()
    }
    fn group_steps_by_day(&self, _: &Value) -> Vec<Value> {
        Vec::new()
    }
    fn cell_text(&self, _: &Value, _: &Value, _: &str) -> Option<String> {
        None
    }
    fn format_price(&self, _: &Value, _: &Value, _: &str) -> String {
        String::new()
    }
    fn format_price_note(&self, _: &Value, _: &str) -> String {
        String::new()
    }
    fn word(&self, _: &str, _: &str) -> Option<String> {
        None
    }
}

/// A connected child with its tools already listed.
struct Mounted {
    conn: Arc<dyn Child>,
    tools: Vec<Value>,
}

#[async_trait]
impl McpConnection for Mounted {
    fn tools(&self) -> Vec<Value> {
        self.tools.clone()
    }

    async fn call(&self, tool: &str, args: Value) -> Result<Value, String> {
        let args: Map<String, Value> = args.as_object().cloned().unwrap_or_default();
        let answer = self.conn.call_tool(tool, &args, None).await.map_err(|e| e.to_string())?;
        let mut out = json!({ "content": answer.content });
        if let Some(images) = answer.images {
            out["images"] = serde_json::to_value(images).map_err(|e| e.to_string())?;
        }
        out["isError"] = Value::Bool(answer.is_error);
        Ok(out)
    }

    fn close(&self) {
        self.conn.close();
    }
}

/// The folders and variables the ports read.
pub struct HostPorts {
    /// The checkout or bundle the server runs from.
    pub root: PathBuf,
    pub home: PathBuf,
}

#[async_trait]
impl Ports for HostPorts {
    fn comment_author_label(&self, author: Option<&Value>) -> String {
        topics_server_tasks::pure::comment_author::comment_author_label(author.and_then(Value::as_str)).label
    }
    fn unclear_ask(&self, task: &Value) -> Option<String> {
        topics_server_tasks::unclear_ask(task, topics_server_core::js::now_ms())
    }
    fn acceptance_bar_line(&self, bar: &Value) -> String {
        topics_server_tasks::pure::board_base::acceptance_bar_line(bar.as_str().unwrap_or(""))
    }
    fn feedback_tags(&self, comments: &[Value]) -> Vec<(String, String)> {
        let thread: Vec<ThreadComment> = comments
            .iter()
            .map(|c| {
                let text = |key: &str| c[key].as_str().unwrap_or_default().to_string();
                let optional = |key: &str| c[key].as_str().map(str::to_string);
                ThreadComment { id: text("id"), author: text("author"), content: text("content"), kind: optional("kind"), origin: optional("origin"), created_at: text("createdAt") }
            })
            .collect();
        pick_feedback(&thread).into_iter().map(|f| (f.comment_id, f.tag)).collect()
    }
    fn archived_sentence(&self, comments: Option<&Value>) -> String {
        extras::archived_sentence(comments)
    }
    fn question_asks_human(&self, options: &[String]) -> bool {
        topics_server_tasks::pure::board_questions::question_asks_human(Some(options))
    }
    fn is_board_action_label(&self, text: &str) -> bool {
        topics_server_tasks::pure::board_parking::is_board_action_label(Some(text))
    }
    fn land_action_label(&self) -> String {
        topics_server_tasks::pure::board_parking::LAND_ACTION_LABEL.into()
    }
    fn parked_waited_out(&self) -> String {
        topics_server_tasks::pure::board_base::PARKED_WAITED_OUT.into()
    }
    fn has_code_to_land(&self, card: &Value) -> bool {
        let evidence = serde_json::from_value(card.clone()).unwrap_or_default();
        topics_server_tasks::pure::board::has_code_to_land(&evidence)
    }
    fn checks_leg_ms(&self) -> u64 {
        // `DELIVERY_ANSWER_LEG_MS`: a red that shows at once still reaches the
        // agent in this turn, and the answer stays within 5 s.
        1_500
    }
    fn subagent_wake_text(&self, result: &Value) -> String {
        use topics_server_agents_around::agents::subagent_exit::{format_sub_agent_exit_body, ReportLanguage};
        let info = json!({ "outcome": result, "childId": result.get("agentId") });
        let body = format_sub_agent_exit_body(&info, ReportLanguage::En);
        topics_server_chat_around::subagent_wake::subagent_wake_text(std::slice::from_ref(result), &[body])
    }

    fn clean_image_ref(&self, value: Option<&Value>) -> Option<String> {
        extras::clean_image_ref(value)
    }
    fn clean_image_refs(&self, value: Option<&Value>) -> Vec<String> {
        extras::clean_image_refs(value)
    }
    fn question_image_refs(&self, questions: &Value) -> Vec<String> {
        extras::question_image_refs(questions)
    }
    fn ask_image_path(&self, reference: &str) -> String {
        extras::ask_image_path(reference)
    }
    fn talks_about_pictures(&self, texts: &[Value]) -> bool {
        extras::talks_about_pictures(texts)
    }

    fn view_summary(&self, spec: &Value) -> Option<ViewSummary> {
        extras::view_summary(spec)
    }
    fn view_app_shell(&self) -> String {
        topics_server_system_around::product::view_html::render_view_app_shell("it", &Shell)
    }
    fn is_view_id(&self, id: &str) -> bool {
        extras::is_view_id(id)
    }

    fn session_headers(&self, topics_home: &Path, session_key: &str) -> Vec<(String, String)> {
        use topics_server_metering::machine::session_token::{read_session_token, session_headers};
        read_session_token(topics_home, session_key)
            .map(|token| session_headers(&token, session_key).into_iter().map(|(k, v)| (k.to_string(), v)).collect())
            .unwrap_or_default()
    }
    fn agent_type_description(&self) -> String {
        extras::agent_type_description(&self.home, std::env::current_dir().ok().as_deref())
    }

    async fn scan_browser_cookies(&self, domains: &[String]) -> Result<Vec<CookieScan>, String> {
        let (domains, home) = (domains.to_vec(), self.home.to_string_lossy().into_owned());
        let found = tokio::task::spawn_blocking(move || topics_server_agents_around::machine::chrome_cookies::scan_browsers_for_domains(&domains, None, &home))
            .await
            .map_err(|e| e.to_string())?;
        Ok(found
            .into_iter()
            .map(|row| CookieScan {
                label: row["label"].as_str().unwrap_or("").to_string(),
                profile: row["profile"].clone(),
                browser: row["browser"].clone(),
                auth_cookies: row["authCookies"].as_f64().unwrap_or(0.0),
            })
            .collect())
    }

    async fn phone_test(&self, request: Value) -> Result<String, String> {
        use topics_server_relay::phone::{phone_test, Action, Params, RealPhoneEnv};
        let text = |k: &str| request.get(k).and_then(Value::as_str).map(str::to_string);
        let params = Params {
            action: text("action").and_then(|a| Action::parse(&a)),
            url: text("url"),
            device: text("device"),
            backend: text("backend"),
            seconds: request.get("seconds").and_then(Value::as_f64),
        };
        let playwright = Some(self.root.join("node_modules").join("playwright")).filter(|p| p.exists());
        let env = RealPhoneEnv { base: topics_server_core::dirs::app_data_dir(), playwright: playwright.map(|p| p.to_string_lossy().into_owned()) };
        tokio::task::spawn_blocking(move || phone_test(&env, &params).map_err(|e| e.to_string())).await.map_err(|e| e.to_string())?
    }

    async fn mcp_connect(&self, name: &str, def: Value) -> Result<Box<dyn McpConnection>, String> {
        let conn = connect_mcp_server(name, &def, None, &ChildEnv).await.map_err(|e| e.to_string())?;
        let listed = match conn.list_tools().await {
            Ok(listed) => listed,
            Err(e) => {
                conn.close();
                return Err(e.to_string());
            }
        };
        let tools = listed
            .into_iter()
            .map(|t| {
                let mut tool = json!({ "name": t.name });
                if let Some(description) = t.description {
                    tool["description"] = Value::from(description);
                }
                if let Some(schema) = t.input_schema {
                    tool["inputSchema"] = schema;
                }
                tool
            })
            .collect();
        Ok(Box::new(Mounted { conn, tools }))
    }

    fn reachable_from_network(&self, host: &str) -> bool {
        extras::reachable_from_network(host)
    }
    fn listen_url(&self, host: &str, port: u32) -> String {
        extras::listen_url(host, port)
    }
    fn record_spawn(&self, kind: &str, cause: &str) {
        topics_server_fleet::processes::misc::record_server_spawn(kind, cause, None);
    }
    fn parse_codex_rollout(&self, text: &str) -> Vec<Value> {
        topics_server_providers::codex::import::parse_rollout(text, None)
    }
}

pub type AuthCheck = Arc<dyn Fn(&HeaderMap) -> bool + Send + Sync>;
/// `saveLocalMessages`: replaces what the session key holds.
pub type MessageWriter = Arc<dyn Fn(&str, Vec<Value>) -> Result<(), String> + Send + Sync>;

pub struct HostRoutes {
    pub auth: AuthCheck,
    pub writer: MessageWriter,
}

#[async_trait]
impl RoutePorts for HostRoutes {
    fn agent_auth_ok(&self, headers: &HeaderMap) -> bool {
        (self.auth)(headers)
    }

    async fn save_local_messages(&self, session_key: &str, messages: Vec<Value>) -> Result<(), String> {
        let (writer, key) = (self.writer.clone(), session_key.to_string());
        tokio::task::spawn_blocking(move || writer(&key, messages)).await.map_err(|e| e.to_string())?
    }
}

/// The Topics tools in the native agent's hands (`TOOL_HANDLERS` of
/// `server/mcp/topics-mcp-server.ts`): each call is a bridge of its session.
pub struct TopicsTable {
    pub ports: Arc<HostPorts>,
}

#[async_trait]
impl TopicsHandlers for TopicsTable {
    fn tools_for_profile(&self, profile: Option<&str>, cwd: Option<&str>) -> Vec<ToolSpec> {
        let listed = catalog::tools_for_profile(profile, node_platform(), || extras::agent_type_description(&self.ports.home, cwd.map(Path::new)));
        listed
            .into_iter()
            .map(|t| ToolSpec {
                name: t["name"].as_str().unwrap_or("").to_string(),
                description: t["description"].as_str().unwrap_or("").to_string(),
                input_schema: t["inputSchema"].clone(),
                eager_input_streaming: false,
            })
            .collect()
    }

    fn tool_names(&self) -> Vec<String> {
        let table = catalog::catalog();
        let mut names: Vec<String> = table.tools.iter().filter_map(|t| t["name"].as_str().map(str::to_string)).collect();
        for name in table.bridged.values() {
            if !names.contains(name) {
                names.push(name.clone());
            }
        }
        names
    }

    fn is_allowed_for_profile(&self, profile: Option<&str>, name: &str) -> bool {
        catalog::is_tool_allowed_for_profile(profile, name)
    }

    async fn call(&self, name: &str, args: TopicsArgs, input: &Map<String, Value>) -> Result<String, String> {
        let context = args.context;
        let bridge = Bridge::new(
            BridgeArgs {
                base_url: context.base_url,
                session_key: context.session_key,
                topics_home: context.topics_home.map(PathBuf::from),
                profile: context.profile,
                call_id: context.call_id,
            },
            self.ports.clone(),
        );
        let quiet = |_: Value| {};
        let input = Value::Object(input.clone());
        let progress = Progress::silent(&quiet);
        let run = bridge.call_tool(name, &input, &progress);
        tokio::pin!(run);
        let answer = match args.turn_signal {
            None => run.await,
            Some(signal) => tokio::select! {
                answer = &mut run => answer,
                // The turn's Stop: the call is told and finishes by itself.
                _ = signal.cancelled() => { bridge.stop(); run.await }
            },
        };
        match answer {
            None => Err(format!("tool sconosciuto: {name}")), // allow-italian: text the model reads
            Some(answer) => answer.map_err(|e| e.message),
        }
    }
}

#[cfg(test)]
mod feedback_tag_tests {
    use serde_json::json;

    use super::*;

    /// The kickoff names tags: `get_task` has to print them next to their text (#5774).
    #[test]
    fn a_comment_of_the_person_carries_its_tag_and_a_machine_note_none() {
        let ports = HostPorts { root: PathBuf::new(), home: PathBuf::new() };
        let comments = [
            json!({ "id": "570a40-x", "author": "user", "content": "the header overlaps", "kind": "comment", "createdAt": "1" }),
            json!({ "id": "a", "author": "user", "content": "Smistamento 10/12: moved here", "origin": "api", "createdAt": "2" }),
            json!({ "id": "b", "author": "agent:x", "content": "working on the header", "createdAt": "3" }),
        ];
        assert_eq!(ports.feedback_tags(&comments), [("570a40-x".to_string(), "f:570a40".to_string())]);
    }
}
