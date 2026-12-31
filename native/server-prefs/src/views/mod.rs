//! Generative views (`server/routes/views.ts`): one JSON file per view in the
//! data folder, written once and read by id.

pub mod format;
pub mod html;

use std::path::Path;

use serde_json::{json, Map, Value};

use crate::js;
use html::Language;
use topics_server_shared::shared::views::{normalize_view_spec, parse_view_spec};

/// Hard cap on the request body: a view is data, not a page.
pub const MAX_BODY_BYTES: u64 = 256 * 1024;

/// Why there is no answer: Bun gives it. A photo of this computer goes inside
/// the document only after the file routes' allow list, which Bun keeps; a file
/// this cannot read, too.
#[derive(Debug, PartialEq)]
pub struct NotOurs;

pub fn view_path(id: &str) -> String {
    format!("/v/{id}")
}

fn valid_id(id: &str) -> bool {
    id.len() == 16 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub struct Stored {
    /// The file's object, its `spec` cleaned by the schema.
    raw: Map<String, Value>,
}

impl Stored {
    pub fn json(&self) -> Value {
        Value::Object(self.raw.clone())
    }

    fn spec(&self) -> &Value {
        self.raw.get("spec").unwrap_or(&Value::Null)
    }
}

/// `readStoredView`; `Ok(None)` is "view not found".
pub fn read(dir: &Path, id: &str) -> Result<Option<Stored>, NotOurs> {
    if !valid_id(id) {
        return Ok(None);
    }
    let Ok(bytes) = std::fs::read(dir.join(format!("{id}.json"))) else { return Ok(None) };
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| NotOurs)?;
    let Value::Object(mut raw) = value else { return Ok(None) };
    let Some(spec) = raw.get("spec").and_then(parse_view_spec) else { return Ok(None) };
    raw.insert("spec".into(), spec);
    Ok(Some(Stored { raw }))
}

/// `GET /api/views`: the newest views.
pub fn list(dir: &Path, limit: Option<&str>) -> Result<Value, NotOurs> {
    let asked = js::to_number(limit.unwrap_or(""));
    let asked = if asked == 0.0 || asked.is_nan() { 20.0 } else { asked };
    let limit = asked.clamp(1.0, 100.0) as usize;
    // In the order the folder gives them, as Bun takes them: views of one instant keep it.
    let names: Vec<String> = match std::fs::read_dir(dir) {
        Ok(entries) => entries.filter_map(|e| e.ok()?.file_name().into_string().ok()).filter_map(|n| n.strip_suffix(".json").map(str::to_string)).collect(),
        Err(_) => Vec::new(),
    };
    let mut views = Vec::new();
    for name in names {
        if let Some(view) = read(dir, &name)? {
            let created = view.raw.get("createdAt").and_then(Value::as_str).ok_or(NotOurs)?.to_string();
            views.push((created, view));
        }
    }
    views.sort_by(|a, b| b.0.cmp(&a.0));
    let views: Vec<Value> = views
        .iter()
        .take(limit)
        .map(|(created, view)| {
            let mut out = Map::new();
            if let Some(id) = view.raw.get("id") {
                out.insert("id".into(), id.clone());
            }
            out.insert("title".into(), view.spec()["title"].clone());
            out.insert("view".into(), view.spec()["view"].clone());
            out.insert("createdAt".into(), Value::from(created.as_str()));
            Value::Object(out)
        })
        .collect();
    Ok(json!({ "views": views }))
}

/// What an MCP Apps host needs to show a view: the document (or the bare markup)
/// and the origins its photos come from.
fn app(id: &str, spec: &Value, origin: &str, language: Language, fragment: bool, local: Option<&mut html::LocalImage<'_>>) -> Result<Value, NotOurs> {
    let (markup, domains) = html::fragment(spec, language, &format!("{origin}{}", view_path(id)), local)?;
    let html = if fragment { markup } else { html::document(spec["title"].as_str().unwrap_or(""), language, &markup) };
    Ok(json!({
        "uri": format!("ui://topics/view/{id}"),
        "mimeType": "text/html;profile=mcp-app",
        "html": html,
        "resourceDomains": domains,
    }))
}

/// `GET /api/views/:id/app`.
pub fn app_of(view: &Stored, origin: &str, language: Language, local: Option<&mut html::LocalImage<'_>>) -> Result<Value, NotOurs> {
    let id = view.raw.get("id").and_then(Value::as_str).ok_or(NotOurs)?;
    app(id, view.spec(), origin, language, false, local)
}

pub struct Published {
    pub status: u16,
    pub body: Value,
}

/// `POST /api/sessions/:sessionKey/views`, the body already parsed.
#[allow(clippy::too_many_arguments)]
pub fn publish(dir: &Path, body: &Value, topic_id: Option<&str>, origin: &str, language: Language, now: i64, local: Option<&mut html::LocalImage<'_>>) -> Result<Published, NotOurs> {
    let spec = match normalize_view_spec(body).map_err(|_| NotOurs)? {
        Ok(spec) => spec,
        Err(errors) => {
            return Ok(Published { status: 400, body: json!({ "error": format!("invalid view: {}", errors.join("; ")), "errors": errors }) });
        }
    };
    let mut random = [0u8; 8];
    getrandom::fill(&mut random).map_err(|_| NotOurs)?;
    let id: String = random.iter().map(|b| format!("{b:02x}")).collect();
    // Drawn before it is written: what cannot be drawn here is Bun's to store.
    let drawn = app(&id, &spec, origin, language, true, local)?;
    let mut stored = Map::new();
    stored.insert("id".into(), Value::from(id.as_str()));
    stored.insert("spec".into(), spec.clone());
    if let Some(topic) = topic_id.filter(|t| !t.is_empty()) {
        stored.insert("topicId".into(), Value::from(topic));
    }
    stored.insert("createdAt".into(), Value::from(js::iso(now as f64).ok_or(NotOurs)?));
    std::fs::create_dir_all(dir).map_err(|_| NotOurs)?;
    std::fs::write(dir.join(format!("{id}.json")), js::stringify(&Value::Object(stored))).map_err(|_| NotOurs)?;
    Ok(Published { status: 201, body: json!({ "id": id, "path": view_path(&id), "spec": spec, "app": drawn }) })
}
