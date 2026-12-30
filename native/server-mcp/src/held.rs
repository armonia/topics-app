//! `POST /api/topics-tools/call`: one Topics tool for a turn in another process,
//! its answer held open with spaces while the tool waits.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::http::{header, HeaderValue};
use axum::response::Response;
use base64::Engine;
use serde_json::{json, Map, Value};
use tokio::sync::mpsc;

use crate::server::{Bridge, Progress};
use crate::{catalog, js};

/// `SSE_PING_MS`.
const PING: Duration = Duration::from_secs(20);

/// The path a `browser_screenshot` answered with, read back as an image.
fn inline_screenshot(text: &str) -> Option<Value> {
    let body: Value = serde_json::from_str(text).ok()?;
    let media = match body.get("format")?.as_str()? {
        "png" => "image/png",
        "jpeg" => "image/jpeg",
        _ => return None,
    };
    let path = body.get("path")?.as_str()?;
    let data = base64::engine::general_purpose::STANDARD.encode(std::fs::read(path).ok()?);
    Some(json!([{ "mediaType": media, "data": data, "label": path }]))
}

/// `executeTopicsTool`: what a handler throws becomes an error result.
pub async fn execute_topics_tool(bridge: &Bridge, name: &str, input: &Value) -> Value {
    let profile = bridge.args.profile.as_deref();
    // The schemas are only a hint to the model: the profile is enforced again here.
    if !catalog::is_tool_allowed_for_profile(profile, name) {
        return json!({ "content": format!("tool not available in this session profile: {name}"), "isError": true });
    }
    let quiet = |_: Value| {};
    let progress = Progress::silent(&quiet);
    match bridge.call_tool(name, input, &progress).await {
        None => json!({ "content": format!("tool sconosciuto: {name}"), "isError": true }), // allow-italian: text the model reads
        Some(Err(e)) => json!({ "content": e.message, "isError": true }),
        Some(Ok(text)) => {
            let mut out = Map::new();
            let images = (name == "browser_screenshot" && input.get("inline") == Some(&Value::Bool(true))).then(|| inline_screenshot(&text)).flatten();
            out.insert("content".into(), Value::from(text));
            if let Some(images) = images {
                out.insert("images".into(), images);
            }
            Value::Object(out)
        }
    }
}

struct Held {
    lines: mpsc::Receiver<Bytes>,
    /// Stopped when the caller goes; a call that is not a Topics tool runs to its end.
    bridge: Option<Arc<Bridge>>,
}

impl futures_core::Stream for Held {
    type Item = Result<Bytes, std::convert::Infallible>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        self.lines.poll_recv(cx).map(|line| line.map(Ok))
    }
}

/// The caller closing the request stops the tool.
impl Drop for Held {
    fn drop(&mut self) {
        if let Some(bridge) = &self.bridge {
            bridge.stop();
        }
    }
}

/// A JSON answer that may take minutes: one space every `ping` until `run` is done.
fn held_every(ping: Duration, bridge: Arc<Bridge>, run: impl Future<Output = Value> + Send + 'static) -> Response {
    let (send, lines) = mpsc::channel::<Bytes>(2);
    held(ping, Held { lines, bridge: Some(bridge) }, send, run)
}

/// The same answer for a call that says how it goes: each text is a line of its
/// own before the value, `{"progress": text}`. Only for a caller that asked.
pub fn call_with_progress<F: Future<Output = Value> + Send + 'static>(run: impl FnOnce(Arc<dyn Fn(&str) + Send + Sync>) -> F) -> Response {
    let (send, lines) = mpsc::channel::<Bytes>(8);
    let told = send.clone();
    // A full channel is a caller that is not reading: the next text replaces this one.
    let say = Arc::new(move |text: &str| {
        let _ = told.try_send(Bytes::from(js::stringify(&json!({ "progress": text })) + "\n"));
    });
    held(PING, Held { lines, bridge: None }, send, run(say))
}

fn held(ping: Duration, body: Held, send: mpsc::Sender<Bytes>, run: impl Future<Output = Value> + Send + 'static) -> Response {
    tokio::spawn(async move {
        tokio::pin!(run);
        let mut clock = tokio::time::interval_at(tokio::time::Instant::now() + ping, ping);
        loop {
            tokio::select! {
                value = &mut run => {
                    let _ = send.send(Bytes::from(js::stringify(&value))).await;
                    return;
                }
                _ = clock.tick() => {
                    // A full channel is a caller that is not reading: nothing to add.
                    let _ = send.try_send(Bytes::from_static(b" "));
                }
            }
        }
    });
    let mut response = Response::new(Body::from_stream(body));
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    response
}

pub fn call_topics_tool(bridge: Arc<Bridge>, name: String, input: Value) -> Response {
    let running = bridge.clone();
    held_every(PING, bridge, async move { json!({ "result": execute_topics_tool(&running, &name, &input).await }) })
}
