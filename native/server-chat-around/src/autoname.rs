//! `POST /api/topics/:id/auto-name` (`server/routes/autoname.ts`): find the
//! project of a chat and, when a name is owed (`shared/chat-name.ts`), give it one.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_shared::shared::chat_name::{chat_name_due, next_name_rounds};

use crate::chat_name::{chat_name_prompt, is_long_talk, read_chat_name};
use crate::command_routing::utf16_head;
use crate::ports::{match_route, truthy, AutoNameHost, Request, RouteAnswer, Thrown};

/// The chats whose name is being asked. Every open window asks at the end of the
/// same turn: one call is enough.
#[derive(Debug, Clone, Default)]
pub struct NamingClaims(Arc<Mutex<HashSet<String>>>);

impl NamingClaims {
    fn claim(&self, topic_id: &str) -> Option<NamingClaim> {
        let fresh = self.0.lock().unwrap_or_else(|p| p.into_inner()).insert(topic_id.to_string());
        fresh.then(|| NamingClaim { claims: self.clone(), topic_id: topic_id.to_string() })
    }
}

/// Held by the job, given back when it is dropped, however it ended.
#[derive(Debug)]
pub struct NamingClaim {
    claims: NamingClaims,
    topic_id: String,
}

impl Drop for NamingClaim {
    fn drop(&mut self) {
        self.claims.0.lock().unwrap_or_else(|p| p.into_inner()).remove(&self.topic_id);
    }
}

/// The background half: the model is asked for a name once the answer has left.
#[derive(Debug)]
pub struct NamingJob {
    pub topic_id: String,
    pub session_key: String,
    /// The one user message sent to the model.
    pub prompt: String,
    /// `nameRounds` when the model was asked.
    round: i64,
    long_talk: bool,
    _claim: NamingClaim,
}

/// `None` when the route is not this one. The caller spawns the job, if any.
pub fn handle_auto_name(request: &Request, host: &impl AutoNameHost) -> Result<Option<(RouteAnswer, Option<NamingJob>)>, Thrown> {
    let Some(params) = match_route(&request.path, "/api/topics/:id/auto-name")? else { return Ok(None) };
    if request.method != "POST" {
        return Ok(None);
    }
    let id = params.first().cloned().unwrap_or_default();
    let done = |status: u16, body: Value| Ok(Some((RouteAnswer { status, body }, None)));
    let Some(topic) = host.topic_by_id(&id) else { return done(404, json!({ "error": "not found" })) };
    let topic_id = topic["id"].as_str().unwrap_or_default();
    let answer = |suggested: Option<String>| {
        let mut body = serde_json::Map::new();
        if let Some(name) = topic.get("name") {
            body.insert("title".into(), name.clone());
        }
        if let Some(icon) = topic.get("icon") {
            body.insert("icon".into(), icon.clone());
        }
        body.insert("suggestedProject".into(), suggested.into());
        Value::Object(body)
    };
    // The coordinator has a server-owned identity: no project, no provider call.
    if host.is_orchestrator_topic(topic_id) {
        return done(200, answer(None));
    }
    let session_key = topic["sessionKey"].as_str().unwrap_or_default().to_string();
    let messages = host.local_messages(&session_key)?;
    if messages.len() < 2 {
        return done(400, json!({ "error": "Not enough messages yet" }));
    }
    let detected = host.detect_project_path(&messages).filter(|p| !p.is_empty());
    let suggested = detected.filter(|_| !truthy(&topic["projectPath"]));
    if let Some(path) = &suggested {
        // Read again, so two concurrent runs do not both write.
        if let Some(fresh) = host.topic_by_id(&id) {
            if !truthy(&fresh["projectPath"]) && !host.is_orchestrator_topic(fresh["id"].as_str().unwrap_or_default()) {
                host.bind_topic_to_project(fresh, path)?;
            }
        }
    }
    // In the background: the window that asked has its project already.
    let claim = chat_name_due(&topic, &messages).then(|| host.naming_claims().claim(topic_id)).flatten();
    let job = claim.map(|claim| {
        let round = topic["nameRounds"].as_i64().unwrap_or(0);
        let current = topic["name"].as_str().filter(|_| round > 0);
        let prompt = chat_name_prompt(&messages, current, |content| host.readable_answers(content));
        NamingJob { topic_id: id, session_key, prompt, round, long_talk: is_long_talk(&messages), _claim: claim }
    });
    Ok(Some((RouteAnswer { status: 200, body: answer(suggested) }, job)))
}

/// Asks the model and writes where the chat stands, with the name when it gave one.
pub async fn run_naming(job: NamingJob, host: &impl AutoNameHost) {
    let name = match host.complete(&job.topic_id, &job.prompt).await {
        Ok(content) => {
            let name = read_chat_name(&content);
            if name.is_none() && job.round <= 0 {
                eprintln!("[AutoName] no usable name: {}", utf16_head(&content, 100));
            }
            name
        }
        Err(error) => {
            eprintln!("[AutoName] AI call failed: {error}");
            None
        }
    };
    let slug = name.as_deref().map(|name| host.slugify(name));
    let rounds = next_name_rounds(job.round, name.is_some(), job.long_talk);
    let round = job.round;
    // Read again as it is written: in the seconds of the call the person may
    // have named it, and their name wins.
    let written = host.rewrite_topic(&job.topic_id, move |mut topic| {
        if topic["nameSource"] != "auto" || topic["nameRounds"].as_i64().unwrap_or(0) != round {
            return None;
        }
        topic["nameRounds"] = rounds.into();
        if let (Some(name), Some(slug)) = (name, slug) {
            topic["name"] = name.into();
            topic["slug"] = slug.into();
        }
        Some(topic)
    });
    match written {
        Ok(Some(topic)) => host.broadcast(json!({ "type": "topic:updated", "topic": topic })),
        Ok(None) => {}
        Err(error) => eprintln!("[AutoName] could not save the name: {}", error.0),
    }
}
