//! `topic-tools.ts`: tabs, chats and projects.

use serde_json::{json, Map, Value};

use crate::http::Tool;
use crate::js;
use crate::server::{fail, Bridge};

fn need<'a>(tool: &str, key: &str, args: &'a Value) -> Tool<&'a str> {
    match js::filled(args, key) {
        Some(v) => Ok(v),
        None => fail(format!("{tool}: '{key}' (string) is required")),
    }
}

/// The call that puts a moved chat back.
fn undo_hint(topic_id: &str, undo: &Value) -> String {
    let mut args = Map::new();
    args.insert("topic_id".into(), json!(topic_id));
    match js::field(undo, "parent") {
        Some(Value::Null) => {
            args.insert("detach".into(), json!(true));
        }
        Some(Value::String(p)) => {
            args.insert("under".into(), json!(p));
        }
        _ => {}
    }
    if let Some(p) = js::string(undo, "projectPath") {
        args.insert("project_path".into(), json!(p));
    }
    let args = js::stringify(&Value::Object(args));
    if js::field(undo, "projectPath") == Some(&Value::Null) {
        format!("move it out of the project from the chat's menu (a project cannot be removed with this tool); {args}")
    } else {
        format!("move_chat({args})")
    }
}

impl Bridge {
    async fn post(&self, rest: &str, body: Value) -> Tool<Value> {
        self.call("POST", &self.session_path(rest), Some(&body)).await
    }

    pub(crate) async fn move_to_project(&self, args: &Value) -> Tool {
        let path = need("move_session_to_project", "project_path", args)?;
        let body = self.post("/move-to-project", json!({ "projectPath": path })).await?;
        Ok(format!("moved {} into project {} (de-duplicated)", js::or(&body, "paneId", "tab"), js::or(&body, "projectPath", path)))
    }

    pub(crate) async fn switch_topic(&self, args: &Value) -> Tool {
        let id = need("switch_topic", "topic_id", args)?;
        let body = self.post("/switch-topic", json!({ "topicId": id })).await?;
        Ok(format!("switched to topic {}", js::or(&body, "toTopicId", id)))
    }

    pub(crate) async fn new_topic(&self, args: &Value) -> Tool {
        let title = need("new_topic", "title", args)?;
        let body = self.post("/new-topic", json!({ "title": title })).await?;
        Ok(format!("created + switched to new topic \"{title}\" (id={})", js::or(&body, "topicId", "?")))
    }

    pub(crate) async fn create_project(&self, args: &Value) -> Tool {
        let name = need("create_project", "name", args)?;
        let body = self.post("/create-project", json!({ "name": name })).await?;
        Ok(format!("created + opened project at {}", js::or(&body, "projectPath", name)))
    }

    pub(crate) async fn open_project(&self, args: &Value) -> Tool {
        let r = need("open_project", "ref", args)?;
        let body = self.post("/open-project", json!({ "ref": r })).await?;
        Ok(format!("opened project at {}", js::or(&body, "projectPath", r)))
    }

    pub(crate) async fn resolve_tab(&self, args: &Value) -> Tool {
        let Some(r) = js::string(args, "ref").map(js::trim).filter(|r| !r.is_empty()) else { return fail("resolve_tab: 'ref' (string) is required") };
        let body = self.get(&format!("/api/tabs/resolve?ref={}", js::encode(r))).await?;
        if js::string(&body, "kind").is_none() {
            return fail("resolve_tab: server did not return a resolved tab");
        }
        Ok(js::pretty(&body))
    }

    pub(crate) async fn move_chat(&self, args: &Value) -> Tool {
        let topic = need("move_chat", "topic_id", args)?;
        let mut payload = Map::new();
        payload.insert("topicId".into(), json!(topic));
        let detach = js::field(args, "detach") == Some(&Value::Bool(true));
        let under = js::filled(args, "under");
        if let Some(under) = under {
            payload.insert("parent".into(), json!(if under == "self" { self.args.session_key.as_str() } else { under }));
        }
        if let Some(p) = js::filled(args, "project_path") {
            payload.insert("projectPath".into(), json!(p));
        }
        if detach {
            payload.insert("parent".into(), Value::Null);
        }
        if detach && under.is_some() {
            return fail("move_chat: pass either 'under' or 'detach', not both");
        }
        if !payload.contains_key("parent") && !payload.contains_key("projectPath") {
            return fail("move_chat: say where: 'under' (a chat's topic id or session key, or \"self\"), 'project_path', or detach:true");
        }
        let payload = Value::Object(payload);
        let body = self.post("/move-chat", payload.clone()).await?;
        let topic_row = js::field(&body, "topic").unwrap_or(&Value::Null);
        let name = js::or(topic_row, "name", topic);
        if js::field(&body, "changed") == Some(&Value::Bool(false)) {
            return Ok(format!("\"{name}\" is already there: nothing moved"));
        }
        let place = if detach {
            "it stands on its own again".to_string()
        } else if let Some(parent) = js::string(&payload, "parent") {
            let under = if parent == self.args.session_key {
                format!("this chat: its results wake this chat when its turns end, and you write to it with send_to_agent(agent_id=\"{}\")", js::or(topic_row, "id", topic))
            } else {
                parent.to_string()
            };
            format!("it is now under {under}")
        } else {
            let fallback = js::text(js::field(&payload, "projectPath"));
            format!("it is now in project {}", js::or(topic_row, "projectPath", &fallback))
        };
        let undo = js::some(&body, "undo").unwrap_or(&Value::Null);
        Ok(format!("moved \"{name}\": {place}. To undo: {}", undo_hint(topic, undo)))
    }
}
