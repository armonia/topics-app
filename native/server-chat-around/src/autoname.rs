//! `POST /api/topics/:id/auto-name` (`server/routes/autoname.ts`).

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Value};

use crate::command_routing::utf16_head;
use crate::ports::{match_route, truthy, AutoNameHost, Request, RouteAnswer, Thrown};

/// The background half: the model is asked for a title once the answer has left.
#[derive(Debug, Clone)]
pub struct NamingJob {
    pub topic_id: String,
    pub session_key: String,
    /// The one user message sent to the model.
    pub prompt: String,
}

static JSON_OBJECT: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"\{[^}]+\}").ok());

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
        if let Some(mut fresh) = host.topic_by_id(&id) {
            if !truthy(&fresh["projectPath"]) && !host.is_orchestrator_topic(fresh["id"].as_str().unwrap_or_default()) {
                fresh["projectPath"] = path.clone().into();
                fresh["updatedAt"] = topics_server_core::js::iso_time(host.now_ms()).into();
                host.save_topic(&fresh)?;
                host.broadcast(json!({ "type": "topic:updated", "topic": fresh }));
            }
        }
    }
    let recent = &messages[messages.len().saturating_sub(4)..];
    let summary: Vec<String> = recent
        .iter()
        .map(|m| {
            let who = if m["role"] == "user" { "User" } else { "Assistant" };
            let text = host.readable_answers(m["content"].as_str().unwrap_or_default());
            format!("{who}: {}", utf16_head(&text, 150))
        })
        .collect();
    let prompt = format!(
        "Suggest a short title (3-5 words) and one emoji icon for this conversation. Reply ONLY with valid JSON, nothing else: {{\"title\": \"...\", \"icon\": \"...\"}}\n\nConversation:\n{}",
        summary.join("\n")
    );
    let job = NamingJob { topic_id: id, session_key, prompt };
    Ok(Some((RouteAnswer { status: 200, body: answer(suggested) }, Some(job))))
}

/// Asks the model and names the topic, unless somebody named it meanwhile.
pub async fn run_naming(job: NamingJob, host: &impl AutoNameHost) {
    let content = match host.complete(&job.topic_id, &job.prompt).await {
        Ok(content) => content,
        Err(error) => {
            eprintln!("[AutoName] AI call failed: {error}");
            return;
        }
    };
    let Some(found) = JSON_OBJECT.as_ref().and_then(|re| re.find(&content)) else {
        eprintln!("[AutoName] AI did not return JSON");
        return;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(found.as_str()) else {
        eprintln!("[AutoName] AI call failed: unreadable JSON");
        return;
    };
    if !truthy(&parsed["title"]) {
        return;
    }
    let Some(mut topic) = host.topic_by_id(&job.topic_id) else { return };
    let still_default = topic["name"].as_str().is_some_and(|n| n == "New Chat" || n.starts_with("New "));
    // A title that is not text makes Bun's `slugify` throw: nothing is saved.
    let (true, Some(title)) = (still_default, parsed["title"].as_str()) else { return };
    topic["name"] = title.into();
    if truthy(&parsed["icon"]) {
        topic["icon"] = parsed["icon"].clone();
    }
    topic["slug"] = host.slugify(title).into();
    topic["updatedAt"] = topics_server_core::js::iso_time(host.now_ms()).into();
    if let Err(error) = host.save_topic(&topic) {
        eprintln!("[AutoName] AI call failed: {}", error.0);
        return;
    }
    host.broadcast(json!({ "type": "topic:updated", "topic": topic }));
}
