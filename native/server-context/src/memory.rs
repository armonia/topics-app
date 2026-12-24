//! `server/routes/memory.ts`: the memory file of each topic.

use std::path::{Component, PathBuf};

use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::{fail, js, ok, Host, Reply, Request, State};

const MAX_TOPIC_MEMORY_BYTES: usize = 10 * 1024;

fn retired() -> Reply {
    Reply {
        status: 410,
        body: json!({ "error": "global memory is retired: shared rules live in ~/.agents/AGENTS.md", "code": "gone" }),
    }
}

/// Raw registry lookup: a lookup that fails is "no role", as in Bun.
fn is_coordinator(db: &Connection, topic: &str) -> bool {
    db.query_row(
        "SELECT 1 FROM global_orchestrator_sessions WHERE scope = 'global' AND topic_id = ?1 LIMIT 1",
        [topic],
        |_| Ok(()),
    )
    .optional()
    .ok()
    .flatten()
    .is_some()
}

/// The topic's memory file, or the refusal. `None`: Bun answers (no database).
fn target<H: Host>(host: &H, id: &str) -> Option<Result<(String, PathBuf), Reply>> {
    if id.is_empty() {
        return Some(Err(fail(404, "topic not found")));
    }
    let found = host.read(|db| {
        let topic: Option<String> = db
            .query_row("SELECT id FROM topics WHERE id = ?1", [id], |r| r.get(0))
            .optional()
            .ok()?;
        Some(topic.filter(|t| t == id).map(|t| (is_coordinator(db, &t), t)))
    })??;
    let Some((coordinator, topic)) = found else {
        return Some(Err(fail(404, "topic not found")));
    };
    if coordinator {
        let body = json!({ "error": "the global coordinator cannot use topic memory", "code": "orchestrator_topic_invariant" });
        return Some(Err(Reply { status: 403, body }));
    }
    let name = format!("{topic}.md");
    // One plain file name under the memory folder, never a path.
    let plain = topic != "_global"
        && !topic.contains(['/', '\\', '\0'])
        && matches!(PathBuf::from(&name).components().collect::<Vec<_>>()[..], [Component::Normal(_)]);
    if !plain {
        return Some(Err(fail(400, "invalid topic id")));
    }
    Some(Ok((topic, host.paths().state_dir.join("memory").join(name))))
}

fn changed<H: Host>(host: &H, topic: &str) {
    host.publish(json!({ "type": "memory:updated", "scope": "topic", "topicId": topic }));
}

/// `typeof body.content === "string"`.
fn content(req: &Request) -> Option<String> {
    req.json()?.get("content").and_then(Value::as_str).map(str::to_string)
}

/// A failed file operation is Bun's uncaught throw.
fn broken(error: std::io::Error) -> Reply {
    fail(500, error.to_string())
}

pub fn handle<H: Host>(state: &State, host: &H, req: &Request) -> Option<Reply> {
    let (path, method) = (req.path.as_str(), req.method.as_str());
    if (path == "/api/memory" && matches!(method, "GET" | "PUT")) || (path == "/api/memory/global" && method == "DELETE") {
        return Some(retired());
    }
    let topic_of = |raw: &str| js::decode(raw);

    if let (Some(params), "DELETE") = (js::route(path, "/api/memory/topic/:topicId"), method) {
        let (topic, file) = match target(host, &topic_of(params[0])?)? {
            Ok(found) => found,
            Err(refusal) => return Some(refusal),
        };
        let _lock = state.memory_writes.lock().unwrap_or_else(|e| e.into_inner());
        if file.exists() {
            if let Err(error) = std::fs::remove_file(&file) {
                return Some(broken(error));
            }
        }
        changed(host, &topic);
        return Some(ok(json!({ "ok": true })));
    }

    if let (Some(params), "GET" | "PUT") = (js::route(path, "/api/memory/:topicId"), method) {
        let (topic, file) = match target(host, &topic_of(params[0])?)? {
            Ok(found) => found,
            Err(refusal) => return Some(refusal),
        };
        if method == "GET" {
            let text = std::fs::read(&file)
                .map(|b| String::from_utf8_lossy(&b).into_owned())
                .unwrap_or_default();
            return Some(ok(
                json!({ "topicContent": text, "topicId": topic, "maxTopicBytes": MAX_TOPIC_MEMORY_BYTES }),
            ));
        }
        let Some(text) = content(req) else {
            return Some(fail(400, "content required"));
        };
        if text.len() > MAX_TOPIC_MEMORY_BYTES {
            return Some(fail(413, "Topic memory exceeds 10KB limit"));
        }
        let _lock = state.memory_writes.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(error) = write(&file, &text) {
            return Some(broken(error));
        }
        changed(host, &topic);
        return Some(ok(json!({ "ok": true })));
    }

    if let (Some(params), "POST") = (js::route(path, "/api/memory/:topicId/append"), method) {
        let (topic, file) = match target(host, &topic_of(params[0])?)? {
            Ok(found) => found,
            Err(refusal) => return Some(refusal),
        };
        let Some(text) = content(req) else {
            return Some(fail(400, "content required"));
        };
        let _lock = state.memory_writes.lock().unwrap_or_else(|e| e.into_inner());
        let existing = std::fs::read(&file)
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default();
        let stamp = js::iso(js::now_ms())[..16].replace('T', " ");
        let next = format!("{existing}\n\n- [{stamp}] {text}");
        if next.len() > MAX_TOPIC_MEMORY_BYTES {
            return Some(fail(413, "Topic memory would exceed 10KB limit"));
        }
        if let Err(error) = write(&file, &next) {
            return Some(broken(error));
        }
        changed(host, &topic);
        return Some(ok(json!({ "ok": true })));
    }
    None
}

/// The folder is made by Bun at boot; a state folder that moved since still gets it.
fn write(file: &std::path::Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(file, text)
}
