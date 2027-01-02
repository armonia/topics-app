//! The parity operations of the context area, over fake ports.

use std::cell::RefCell;
use std::collections::HashMap;

use serde::Deserialize;
use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use super::inline_sent::{hash_slot, inline_scope, InlineSent};
use super::snapshots::Snapshots;
use crate::api::*;
use crate::ports::{ContextPorts, SourceFile, TopicView};

/// Fake ports: the values Bun's own functions answered, given by the test.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct World {
    pub topics: Vec<TopicView>,
    pub cwds: HashMap<String, String>,
    pub registered: Vec<String>,
    pub eligible: Vec<String>,
    pub limited: Vec<String>,
    pub goals: HashMap<String, String>,
    pub goals_fail: bool,
    pub open_questions: HashMap<String, String>,
    pub goal_hint: String,
    pub language: String,
    pub native_cwd: String,
    pub memory_index: Option<SourceFile>,
    pub user_rules: Option<SourceFile>,
    pub skills: String,
    pub skill_dir: Option<String>,
    pub memory_dir: String,
    pub declared: HashMap<String, u64>,
    pub home: String,
    /// Topic id to the folder `evidenceFolderOfChat` answered.
    pub evidence_dirs: HashMap<String, String>,
    #[serde(skip)]
    pub browser_states: RefCell<Vec<(String, Value)>>,
}

impl ContextPorts for World {
    fn topic_by_session_key(&self, session_key: &str) -> Option<TopicView> {
        self.topics.iter().find(|t| t.session_key == session_key).cloned()
    }
    fn topic_by_id(&self, id: &str) -> Option<TopicView> {
        self.topics.iter().find(|t| t.id == id).cloned()
    }
    fn resolve_topic_cwd(&self, topic: &TopicView) -> Option<String> {
        self.cwds.get(&topic.id).cloned()
    }
    fn evidence_folder(&self, topic_id: &str, _session_key: &str) -> String {
        self.evidence_dirs.get(topic_id).cloned().unwrap_or_default()
    }
    fn set_topic_browser_state(&self, topic_id: &str, state: &Value) -> Result<(), String> {
        self.browser_states.borrow_mut().push((topic_id.to_string(), state.clone()));
        Ok(())
    }
    fn is_global_orchestrator(&self, session_key: &str) -> bool {
        self.registered.iter().any(|k| k == session_key)
    }
    fn is_limited_chat(&self, session_key: &str) -> bool {
        self.limited.iter().any(|k| k == session_key)
    }
    fn is_eligible_global_orchestrator(&self, session_key: &str) -> bool {
        self.eligible.iter().any(|k| k == session_key)
    }
    fn active_goal_context(&self, topic_id: &str) -> Result<Option<String>, String> {
        if self.goals_fail {
            return Err("no such table: topic_goals".into());
        }
        Ok(self.goals.get(topic_id).cloned())
    }
    fn open_questions_context(&self, topic_id: &str) -> Result<Option<String>, String> {
        Ok(self.open_questions.get(topic_id).cloned())
    }
    fn goal_tools_hint(&self) -> String {
        self.goal_hint.clone()
    }
    fn language_directive(&self) -> String {
        self.language.clone()
    }
    fn native_working_dir(&self, topic_cwd: Option<&str>) -> String {
        topic_cwd.filter(|c| !c.is_empty()).map(str::to_string).unwrap_or_else(|| self.native_cwd.clone())
    }
    fn claude_memory_index(&self, _cwd: &str) -> Option<SourceFile> {
        self.memory_index.clone()
    }
    fn user_rules(&self) -> Option<SourceFile> {
        self.user_rules.clone()
    }
    fn skills_block(&self) -> String {
        self.skills.clone()
    }
    fn first_skill_dir(&self) -> Option<String> {
        self.skill_dir.clone()
    }
    fn topic_memory_dir(&self) -> String {
        self.memory_dir.clone()
    }
    fn declared_window(&self, model: Option<&str>) -> Option<u64> {
        model.and_then(|m| self.declared.get(m)).copied()
    }
    fn home_dir(&self) -> String {
        self.home.clone()
    }
}

fn read<T: serde::de::DeserializeOwned + Default>(args: &Value, key: &str) -> Result<T, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(T::default()),
        Some(value) => T::deserialize(value).map_err(|e| format!("{key}: {e}")),
    }
}

fn open(args: &Value) -> Result<Connection, String> {
    match args["db"].as_str() {
        Some(path) => Connection::open(path),
        None => Connection::open_in_memory(),
    }
    .map_err(|e| e.to_string())
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}

fn to_value(data: impl serde::Serialize) -> Result<Value, String> {
    serde_json::to_value(data).map_err(|e| e.to_string())
}

fn adapt(envelope: &ContextEnvelope, args: &Value) -> Result<Value, String> {
    let already: Option<Vec<InlineSlot>> = read(args, "alreadySent")?;
    let commands: Option<Vec<String>> = read(args, "commands")?;
    let known = |name: &str| commands.as_ref().is_some_and(|c| c.iter().any(|x| x == name));
    let opts = AdaptOptions {
        already_sent: already.as_deref(),
        is_slash_command: commands.is_some().then_some(&known as &dyn Fn(&str) -> bool),
        pinned_context: args["pinned"].as_str(),
    };
    to_value(adapt_envelope(envelope, &opts))
}

/// One instance of each in-memory state, driven by a list of steps.
fn states(args: &Value) -> Result<Value, String> {
    let inline = InlineSent::new();
    let snapshots = Snapshots::new();
    let mut rollbacks = Vec::new();
    let mut out = Vec::new();
    for step in args["steps"].as_array().into_iter().flatten() {
        let (key, scope) = (text(step, "key"), text(step, "scope"));
        let topic = step["topic"].as_str();
        out.push(match text(step, "do") {
            "scope" => json!(inline_scope(step["session"].as_str(), step["count"].as_i64().unwrap_or(0), step["epoch"].as_i64())),
            "hash" => json!(hash_slot(text(step, "text"))),
            "sent" => to_value(inline.sent(key, scope))?,
            "pinned" => json!(inline.pinned(key, scope)),
            "mark" => {
                let slots: Vec<InlineSlot> = read(step, "slots")?;
                rollbacks.push(inline.mark(key, scope, &slots, step["pinned"].as_str()));
                Value::Null
            }
            "rollback" => {
                if let Some(rollback) = rollbacks.pop() {
                    inline.rollback(rollback);
                }
                Value::Null
            }
            "rekey" => {
                inline.rekey(key, text(step, "from"), text(step, "to"));
                Value::Null
            }
            "push" => {
                snapshots.push(ContextEnvelope::deserialize(&step["envelope"]).map_err(|e| e.to_string())?);
                Value::Null
            }
            "get" => to_value(snapshots.get(topic.unwrap_or_default()))?,
            "clear" => json!(snapshots.clear(topic)),
            "latest" => to_value(snapshots.latest())?,
            "tools" => {
                snapshots.record_turn_tools(topic.unwrap_or_default(), step["tools"].as_array().map(Vec::as_slice).unwrap_or_default());
                Value::Null
            }
            "toolsSize" => json!(snapshots.turn_tools_size(topic.unwrap_or_default())),
            other => return Err(format!("unknown step {other}")),
        });
    }
    Ok(Value::Array(out))
}

pub fn drive(op: &str, args: &Value) -> Result<Value, String> {
    let world: World = read(args, "world")?;
    let sql = |e: topics_server_core::rusqlite::Error| e.to_string();
    match op {
        "assemble" => {
            let assemble: AssembleArgs = read(args, "args")?;
            let envelope = assemble_topic_context(&open(args)?, &world, &assemble).map_err(sql)?;
            let mut payloads = Vec::new();
            for variant in args["adapt"].as_array().into_iter().flatten() {
                let mut shaped = envelope.clone();
                shaped.provider_name = text(variant, "providerName").to_string();
                shaped.provider_strategy = ProviderContextStrategy::deserialize(&variant["providerStrategy"]).map_err(|e| e.to_string())?;
                payloads.push(adapt(&shaped, variant)?);
            }
            Ok(json!({ "envelope": envelope, "messages": compose_system_messages(&envelope.system_blocks), "payloads": payloads }))
        }
        "adapt" => adapt(&ContextEnvelope::deserialize(&args["envelope"]).map_err(|e| e.to_string())?, args),
        "turn" => {
            let turn = &args["turn"];
            let input = TurnInput {
                session_key: text(turn, "sessionKey").into(),
                has_topic: turn["hasTopic"].as_bool().unwrap_or(false),
                topic_fast_mode: turn["topicFastMode"].as_bool().unwrap_or(false),
                turn_user_content: text(turn, "content").into(),
                last_user_message_id: turn["lastUserMessageId"].as_str().map(str::to_string),
                carried_row_ids: read(turn, "carried")?,
                plan_mode: turn["planMode"].as_bool().unwrap_or(false),
                body_fast_mode: turn["bodyFastMode"].as_bool().unwrap_or(false),
                body_lean: turn["bodyLean"].as_bool().unwrap_or(false),
                messages: read(turn, "messages")?,
            };
            let (envelope, messages) = assemble_turn_context(&open(args)?, &world, &input).map_err(sql)?;
            Ok(json!({ "envelope": envelope, "finalMessages": messages }))
        }
        "resolve" => {
            let found = resolve_context_topic(&open(args)?, &world, text(args, "contextId")).map_err(sql)?;
            Ok(json!(found.map(|t| t.id)))
        }
        "navigate" => {
            persist_navigation(&open(args)?, &world, text(args, "contextId"), text(args, "url"), &args["viewport"]);
            to_value(world.browser_states.into_inner())
        }
        "cap" => Ok(json!(cap_memory_index(text(args, "content"), text(args, "path")))),
        "states" => states(args),
        _ => Err(format!("unknown op {op}")),
    }
}
