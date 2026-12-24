//! `server/routes/readable-view.ts`: the model's layout of a tool result nobody
//! knows, the phrase of a tool name nobody knows, and their switch. The model
//! and whether it is asked come from the server's settings, never the request.

use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Extension, Request};
use axum::http::{header, HeaderValue, Method};
use axum::response::Response;
use axum::routing::any;
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::Ctx;
use topics_server_prefs::readable_view as view;
use topics_server_providers::registry::Registry;
use topics_server_providers::{ChatMessage, ChatRole, CompletionOptions, Provider};

use super::http;
use crate::App;

pub fn router() -> Router<Ctx> {
    Router::new()
        .route("/api/readable-view", any(layout))
        .route("/api/readable-view/settings", any(settings))
        .route("/api/tool-phrase", any(phrase))
}

/// The default provider with the settings' model.
struct Model {
    provider: Arc<dyn Provider>,
    model: String,
}

impl Model {
    /// `None` when switched off or without a default provider.
    fn of(app: &App, settings: view::Settings) -> Option<Self> {
        if !settings.fallback_enabled {
            return None;
        }
        let Some(registry) = app.services.find::<Registry>() else {
            eprintln!("[solo] not wired: server-providers::Registry::default_provider");
            return None;
        };
        let model = if settings.model.is_empty() { view::MODEL.to_string() } else { settings.model };
        registry.default_provider().ok().map(|provider| Self { provider, model })
    }

    /// `None` when the provider failed: nothing was answered, nothing is cached.
    async fn complete(&self, prompt: String) -> Option<String> {
        let messages = vec![ChatMessage { role: ChatRole::User, content: prompt }];
        let options = CompletionOptions { purpose: Some(view::PURPOSE.into()), model: Some(self.model.clone()), ..Default::default() };
        // As Bun: an answer that carries `error` is still read, only a throw is a failure.
        self.provider.complete(messages, options).await.ok().map(|answer| answer.content)
    }
}

async fn body_of(request: Request) -> Result<Option<Value>, Response> {
    let (_, bytes) = http::read(request, http::BODY_CAP).await?;
    Ok(http::parse(&bytes))
}

async fn read_settings(ctx: &Ctx) -> Result<view::Settings, Response> {
    ctx.db.read(|db| view::read_settings(db)).await.map_err(http::db_failed)
}

async fn settings(ctx: Ctx, request: Request) -> Response {
    if request.method() == Method::GET {
        return read_settings(&ctx).await.map_or_else(|refusal| refusal, |found| http::ok(found.to_json()));
    }
    if request.method() != Method::PUT {
        return http::unmatched().await;
    }
    let patch = match body_of(request).await {
        Ok(patch) => patch.unwrap_or(Value::Null),
        Err(refusal) => return refusal,
    };
    match ctx.db.write(move |db| view::write_settings(db, &patch)).await {
        Ok(Some(saved)) => http::ok(saved.to_json()),
        Ok(None) => http::error(400, "invalid settings"),
        Err(error) => http::db_failed(error),
    }
}

/// `toolName`: a string of 1 to 200 characters.
fn tool_name(body: Option<&Value>) -> Option<String> {
    body?.get("toolName")?.as_str().filter(|name| !name.is_empty() && view::length(name) <= 200).map(str::to_string)
}

async fn phrase(Extension(app): Extension<Arc<App>>, ctx: Ctx, request: Request) -> Response {
    if request.method() != Method::POST {
        return http::unmatched().await;
    }
    let body = match body_of(request).await {
        Ok(body) => body,
        Err(refusal) => return refusal,
    };
    let Some(tool) = tool_name(body.as_ref()) else { return http::error(400, "toolName is required") };
    let keys: Vec<String> = body
        .as_ref()
        .and_then(|b| b.get("argKeys"))
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(Value::as_str).take(20).map(str::to_string).collect())
        .unwrap_or_default();
    let model = match read_settings(&ctx).await {
        Ok(settings) => Model::of(&app, settings),
        Err(refusal) => return refusal,
    };
    let answer = |phrase: Option<Value>| http::ok(json!({ "phrase": phrase }));
    let Some(model) = model else { return answer(None) };
    let asked = tool.clone();
    match ctx.db.read(move |db| view::cached_phrase(db, &asked)).await {
        Ok(Some(cached)) => return answer(cached),
        Ok(None) => {}
        Err(error) => return http::db_failed(error),
    }
    let Some(text) = model.complete(view::phrase_prompt(&tool, &keys)).await else { return answer(None) };
    let found = view::answered_phrase(&text);
    let stored = found.clone();
    match ctx.db.write(move |db| view::store_phrase(db, &tool, stored.as_ref())).await {
        Ok(()) => answer(found),
        Err(error) => http::db_failed(error),
    }
}

fn ndjson(lines: Vec<Value>) -> Response {
    let mut response = Response::new(Body::from_stream(view::ndjson(lines)));
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/x-ndjson; charset=utf-8"));
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// The view of a value through the cache first and the model on a miss.
async fn resolved(ctx: &Ctx, model: &Model, tool: String, value: Value) -> Result<Option<Value>, Response> {
    let signature = format!("{tool}::{}", view::shape_signature(&value));
    let asked = signature.clone();
    let cached = ctx.db.read(move |db| Ok(view::cached_spec(db, &asked))).await.map_err(http::db_failed)?;
    if let Some(spec) = cached.map_err(|why| http::failed("readable view cache", why))? {
        return Ok(spec.and_then(|spec| view::resolve_spec(&spec, &value)));
    }
    let Some(text) = model.complete(view::fallback_prompt(&tool, &value)).await else { return Ok(None) };
    let spec = view::answered_spec(&text);
    let stored = spec.clone();
    ctx.db.write(move |db| view::store_spec(db, &signature, &tool, stored.as_ref())).await.map_err(http::db_failed)?;
    Ok(spec.and_then(|spec| view::resolve_spec(&spec, &value)))
}

async fn layout(Extension(app): Extension<Arc<App>>, ctx: Ctx, request: Request) -> Response {
    if request.method() != Method::POST {
        return http::unmatched().await;
    }
    let body = match body_of(request).await {
        Ok(body) => body,
        Err(refusal) => return refusal,
    };
    let (Some(tool), Some(value)) = (tool_name(body.as_ref()), body.as_ref().and_then(|b| b.get("value")).cloned()) else {
        return http::error(400, "toolName and value are required");
    };
    let done = vec![json!({ "done": true })];
    if view::length(&http::stringify(&value)) > view::MAX_VALUE_CHARS {
        return ndjson(done);
    }
    let model = match read_settings(&ctx).await {
        Ok(settings) => Model::of(&app, settings),
        Err(refusal) => return refusal,
    };
    let Some(model) = model else { return ndjson(done) };
    match resolved(&ctx, &model, tool, value).await {
        Ok(found) => {
            let mut lines: Vec<Value> = found.map(view::view_chunks).unwrap_or_default().into_iter().map(|chunk| json!({ "view": chunk })).collect();
            lines.extend(done);
            ndjson(lines)
        }
        Err(refusal) => refusal,
    }
}
