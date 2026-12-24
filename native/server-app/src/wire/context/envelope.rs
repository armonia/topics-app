//! `GET /api/context/live` and `/analyze` of `server/routes/context.ts`, and the
//! preview and snapshot routes of `context-preview.ts`.

use std::sync::Arc;

use axum::response::Response;
use serde_json::{json, Map, Value};
use topics_server_chat::checks::global_orchestrator_session::is_global_orchestrator_topic;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::Reply;
use topics_server_db::session_context::get_session_context;
use topics_server_metering::money::context::{classify_context, context_update_from_usage, window_for_measure, DeclaredWindows};
use topics_server_metering::money::ports::{ContextLevel, ContextTable, ContextWindow};
use topics_server_prompt::service::PromptService;
use topics_server_prompt::{adapt_envelope, assemble_topic_context, AdaptOptions, AssembleArgs, ContextEnvelope, ProviderContextStrategy};
use topics_server_providers::registry::snapshot::SnapshotManager;
use topics_server_providers::registry::Registry as Providers;
use topics_server_providers::{Capability, ContextStrategy, Provider};

use crate::App;

/// `CONTEXT_PREVIEW_CHARS` of `shared/context-layers.ts`, in UTF-16 units.
const PREVIEW_CHARS: usize = 200;

/// `url.searchParams.get(name)`.
fn param(query: &Option<String>, name: &str) -> Option<String> {
    fn decode(part: &str) -> String {
        let bytes = part.as_bytes();
        let mut out = Vec::with_capacity(bytes.len());
        let mut i = 0;
        while i < bytes.len() {
            let hex = |at: usize| bytes.get(at).and_then(|b| (*b as char).to_digit(16));
            match bytes[i] {
                b'+' => out.push(b' '),
                b'%' => match (hex(i + 1), hex(i + 2)) {
                    (Some(hi), Some(lo)) => {
                        out.push((hi * 16 + lo) as u8);
                        i += 2;
                    }
                    _ => out.push(b'%'),
                },
                other => out.push(other),
            }
            i += 1;
        }
        String::from_utf8_lossy(&out).into_owned()
    }
    query.as_deref()?.split('&').filter(|p| !p.is_empty()).find_map(|pair| {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        (decode(key) == name).then(|| decode(value))
    })
}

struct Table;

fn level(level: topics_server_prompt::ContextLevel) -> ContextLevel {
    match level {
        topics_server_prompt::ContextLevel::Ok => ContextLevel::Ok,
        topics_server_prompt::ContextLevel::Warn => ContextLevel::Warn,
        topics_server_prompt::ContextLevel::Critical => ContextLevel::Critical,
    }
}

impl ContextTable for Table {
    fn context_window_for(&self, model: Option<&str>, declared: Option<f64>) -> ContextWindow {
        let window = topics_server_prompt::context_window(model, declared.map(|d| d as u64));
        ContextWindow { tokens: window.tokens as f64, known: window.known }
    }
    fn window_covering_measure(&self, window: ContextWindow, model: Option<&str>, used_tokens: f64) -> ContextWindow {
        let own = topics_server_prompt::ContextWindow { tokens: window.tokens as u64, known: window.known };
        let covered = topics_server_prompt::window_covering_measure(own, model, used_tokens);
        ContextWindow { tokens: covered.tokens as f64, known: covered.known }
    }
    fn window_model_for(&self, per_call: Option<&str>, requested: Option<&str>) -> Option<String> {
        topics_server_prompt::window_model_for(per_call, requested)
    }
    fn default_context_window(&self) -> f64 {
        topics_server_prompt::DEFAULT_CONTEXT_WINDOW as f64
    }
    fn level_from_percent(&self, percent: f64) -> ContextLevel {
        level(topics_server_prompt::level_from_percent(percent))
    }
    fn level_from_tokens(&self, used: f64) -> ContextLevel {
        level(topics_server_prompt::level_from_tokens(used))
    }
}

/// The provider of a chat, or the default one.
fn provider(app: &App, name: Option<&str>) -> Result<Option<Arc<dyn Provider>>, &'static str> {
    let providers = app.services.find::<Providers>().ok_or("not wired: server-providers::Registry")?;
    Ok(match name {
        Some(name) => providers.get(Some(name)).ok(),
        None => providers.default_provider().ok(),
    })
}

/// `getProviderStrategy`.
fn strategy(provider: &dyn Provider) -> ProviderContextStrategy {
    match provider.context_strategy() {
        Some(ContextStrategy::InlineSystem) => ProviderContextStrategy::InlineSystem,
        Some(ContextStrategy::HistoryAware) => ProviderContextStrategy::HistoryAware,
        None if provider.capabilities().contains(&Capability::History) => ProviderContextStrategy::HistoryAware,
        None => ProviderContextStrategy::InlineSystem,
    }
}

/// The session key, model and provider of a chat.
struct Topic {
    session_key: String,
    model: Option<String>,
    provider: Option<String>,
}

async fn topic(app: &App, column: &'static str, value: String) -> Result<Option<Topic>, Response> {
    app.ctx
        .db
        .read(move |db| {
            db.query_row(&format!("SELECT session_key, model, provider FROM topics WHERE {column} = ? LIMIT 1"), [value], |r| {
                let text = |i: usize| Ok::<_, topics_server_core::rusqlite::Error>(r.get::<_, Option<String>>(i)?.filter(|v| !v.is_empty()));
                Ok(Topic { session_key: r.get::<_, Option<String>>(0)?.unwrap_or_default(), model: text(1)?, provider: text(2)? })
            })
            .optional()
        })
        .await
        .map_err(|e| Reply::error(500, &e.to_string()))
}

/// The routes of the context refuse with `ctx.json`, not `errorResponse`: never stored either.
fn refuse(status: u16, message: &str) -> Response {
    Reply::json_status(status, json!({ "error": message }))
}

pub(super) async fn live(app: Arc<App>, query: Option<String>) -> Response {
    let Some(session) = param(&query, "sessionKey").filter(|s| !s.is_empty()) else { return refuse(400, "sessionKey required") };
    let key = session.clone();
    let row = match app.ctx.db.read(move |db| Ok(get_session_context(db, &key).map_err(|e| e.to_string()))).await {
        Ok(Ok(row)) => row,
        Ok(Err(error)) => return Reply::error(500, &error),
        Err(error) => return Reply::error(500, &error.to_string()),
    };
    let Some(row) = row else { return Reply::json(json!({ "context": null })) };
    let topic = match topic(&app, "session_key", session).await {
        Ok(topic) => topic,
        Err(response) => return response,
    };
    // The chat's own model, else the default of its provider: the model it runs on.
    let model = match topic.as_ref().and_then(|t| t.model.clone()) {
        Some(model) => Some(model),
        None => match provider(&app, topic.as_ref().and_then(|t| t.provider.as_deref())) {
            Ok(provider) => provider.and_then(|p| p.default_model()),
            Err(error) => return Reply::error(501, error),
        },
    };
    let mut declared = DeclaredWindows::default();
    if let Some(snapshots) = app.services.find::<SnapshotManager>() {
        for entry in snapshots.snapshot()["providers"].as_array().into_iter().flatten() {
            declared.publish(entry["provider"].as_str().or(entry["name"].as_str()).unwrap_or_default(), entry["modelContextWindows"].as_object());
        }
    }
    let window = window_for_measure(&Table, &declared, row.model.as_deref(), row.window_tokens, row.estimated, row.used_tokens, model.as_deref());
    let usage = classify_context(&Table, row.used_tokens, window);
    let mut update = context_update_from_usage(&usage, row.model.as_deref(), &Value::Null);
    if let Some(update) = update.as_object_mut() {
        update.insert("measuredAt".into(), row.measured_at.into());
    }
    Reply::json(json!({ "context": update }))
}

/// `assembleTopicContext`, off the async threads: it reads files and asks git.
async fn assemble(app: &Arc<App>, args: AssembleArgs) -> Result<ContextEnvelope, Response> {
    let service = app.services.get::<PromptService>();
    let db = app.ctx.db.clone();
    match tokio::task::spawn_blocking(move || db.read_blocking(|db| assemble_topic_context(db, service.context_ports(), &args))).await {
        Ok(Ok(envelope)) => Ok(envelope),
        Ok(Err(error)) => Err(Reply::error(500, &error.to_string())),
        Err(error) => Err(Reply::error(500, &error.to_string())),
    }
}

const LAYERS: [&str; 6] = ["base", "rules", "agent", "tools", "memory", "turn"];

/// `layerOfSource` of `shared/context-layers.ts`, as an index into [`LAYERS`].
fn layer(id: &str) -> usize {
    match id {
        "synthetic:skills" => 3,
        "user:MEMORY.md" => 4,
        "prompt:system" => 2,
        "project:awareness" | "template:project-awareness" => 0,
        "user:CLAUDE.md" => 1,
        _ if id.starts_with("memory:") => 4,
        _ if id.starts_with("template:") => 1,
        _ if id.starts_with("file:") || id.starts_with("pinned:") => 5,
        _ => 0,
    }
}

pub(super) async fn analyze(app: Arc<App>, query: Option<String>) -> Response {
    let Some(id) = param(&query, "topicId").filter(|s| !s.is_empty()) else { return refuse(400, "topicId parameter required") };
    let topic = match topic(&app, "id", id).await {
        Ok(Some(topic)) => topic,
        Ok(None) => return refuse(404, "Topic not found"),
        Err(response) => return response,
    };
    let provider = match provider(&app, topic.provider.as_deref()) {
        Ok(provider) => provider,
        Err(error) => return Reply::error(501, error),
    };
    let args = AssembleArgs {
        session_key: topic.session_key,
        provider_name: topic.provider.unwrap_or_else(|| "(default)".into()),
        provider_strategy: provider.as_deref().map_or(ProviderContextStrategy::HistoryAware, strategy),
        include_last_user_in_history: true,
        ..AssembleArgs::default()
    };
    let envelope = match assemble(&app, args).await {
        Ok(envelope) => envelope,
        Err(response) => return response,
    };
    let mut totals = [0u64; 6];
    let sources: Vec<Value> = envelope
        .system_blocks
        .iter()
        .map(|b| {
            let category = serde_json::to_value(b.category).ok().and_then(|c| c.as_str().map(str::to_string)).unwrap_or_default();
            let legacy = if b.id == "template:project-awareness" { "project:awareness" } else { b.id.as_str() };
            let layer = layer(legacy);
            if b.count_in_budget && b.enabled {
                totals[layer] += b.tokens;
            }
            let mut source = json!({
                "id": legacy, "label": b.label, "category": category, "layer": LAYERS[layer],
                "tokens": b.tokens, "enabled": b.enabled, "editable": b.editable,
            });
            if let Some(source) = source.as_object_mut() {
                if !b.content.is_empty() {
                    let head: Vec<u16> = b.content.encode_utf16().take(PREVIEW_CHARS).collect();
                    source.insert("preview".into(), String::from_utf16_lossy(&head).into());
                }
                source.insert("countInBudget".into(), b.count_in_budget.into());
            }
            source
        })
        .collect();
    let d = &envelope.diagnostics;
    let layers: Map<String, Value> = LAYERS.iter().zip(totals).map(|(name, tokens)| (name.to_string(), tokens.into())).collect();
    Reply::json(json!({
        "sources": sources,
        "layers": layers,
        "totalTokens": d.total_tokens,
        "budgetLimit": d.budget_limit,
        "budgetPercent": d.budget_percent,
        "warnings": d.warnings,
    }))
}

/// The chat of a preview or snapshot route, refused for the global coordinator.
async fn guarded(app: &Arc<App>, id: &str, what: &str) -> Result<Topic, Response> {
    let topic = topic(app, "id", id.to_string()).await?.ok_or_else(|| refuse(404, "Topic not found"))?;
    let chat = id.to_string();
    let coordinator = app.ctx.db.read(move |db| Ok(is_global_orchestrator_topic(db, &chat))).await.map_err(|e| Reply::error(500, &e.to_string()))?;
    if coordinator {
        return Err(Reply::json_status(403, json!({ "error": format!("context {what} unavailable for the global coordinator"), "code": "orchestrator_topic_invariant" })));
    }
    Ok(topic)
}

pub(super) async fn preview(app: Arc<App>, id: String, query: Option<String>) -> Response {
    let topic = match guarded(&app, &id, "preview is").await {
        Ok(topic) => topic,
        Err(response) => return response,
    };
    let requested = param(&query, "provider").map(|p| js_trim(&p)).filter(|p| !p.is_empty()).or(topic.provider);
    let mut name = requested.clone().unwrap_or_else(|| "(default)".into());
    let found = match provider(&app, requested.as_deref()) {
        Ok(Some(found)) => Some(found),
        Ok(None) => provider(&app, None).ok().flatten(),
        Err(error) => return Reply::error(501, error),
    };
    let mut shape = ProviderContextStrategy::HistoryAware;
    if let Some(found) = found {
        name = found.name().to_string();
        shape = strategy(&*found);
    }
    let args = AssembleArgs { session_key: topic.session_key, provider_name: name, provider_strategy: shape, include_last_user_in_history: true, ..AssembleArgs::default() };
    match assemble(&app, args).await {
        Ok(envelope) => {
            let payload = adapt_envelope(&envelope, &AdaptOptions::default());
            Reply::json(json!({ "envelope": envelope, "payload": payload }))
        }
        Err(response) => response,
    }
}

fn js_trim(text: &str) -> String {
    text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}').to_string()
}

pub(super) async fn snapshots(app: Arc<App>, id: String) -> Response {
    match guarded(&app, &id, "snapshots are").await {
        Ok(_) => Reply::json(json!({ "snapshots": app.services.get::<PromptService>().snapshots.get(&id) })),
        Err(response) => response,
    }
}

pub(super) async fn clear_snapshots(app: Arc<App>, id: String) -> Response {
    match guarded(&app, &id, "snapshots are").await {
        Ok(_) => Reply::json(json!({ "ok": true, "removed": app.services.get::<PromptService>().snapshots.clear(Some(&id)) })),
        Err(response) => response,
    }
}

