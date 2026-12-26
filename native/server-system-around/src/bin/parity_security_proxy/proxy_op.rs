//! The `proxy` op: the model proxy on its own listener, over a scripted upstream.

use std::sync::{Arc, Mutex};

use futures_util::future::BoxFuture;
use futures_util::{FutureExt, StreamExt};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use topics_server_system_around::security::model_proxy::{listen, ModelProxy, RejectStale};
use topics_server_system_around::security::ports::{bytes_type::Bytes, ModelUpstream, UpstreamResponse};

struct Scripted {
    script: Value,
    sent: Mutex<Vec<Value>>,
}

impl ModelUpstream for Scripted {
    fn messages_url(&self) -> String {
        self.script["url"].as_str().unwrap_or("").into()
    }
    fn beta_header(&self) -> String {
        self.script["beta"].as_str().unwrap_or("").into()
    }
    fn access_token(&self) -> BoxFuture<'_, Option<String>> {
        async { self.script["access"].as_str().map(str::to_string) }.boxed()
    }
    fn recover_after_401(&self, _stale: String) -> BoxFuture<'_, Option<String>> {
        async { self.script["renewed"].as_str().map(str::to_string) }.boxed()
    }
    fn send(&self, url: String, headers: Vec<(String, String)>, body: Bytes) -> BoxFuture<'_, Result<UpstreamResponse, String>> {
        async move {
            let at = {
                let mut sent = self.sent.lock().unwrap_or_else(|p| p.into_inner());
                let headers: serde_json::Map<String, Value> = headers.into_iter().map(|(k, v)| (k, v.into())).collect();
                sent.push(json!({ "url": url, "headers": headers, "body": String::from_utf8_lossy(&body) }));
                sent.len() - 1
            };
            let list = self.script["answers"].as_array().cloned().unwrap_or_default();
            let step = list.get(at).or(list.last()).cloned().unwrap_or_default();
            if let Some(error) = step["throw"].as_str() {
                return Err(error.to_string());
            }
            Ok(UpstreamResponse {
                status: step["status"].as_u64().unwrap_or(200) as u16,
                headers: step["headers"].as_object().into_iter().flatten().map(|(k, v)| (k.clone(), v.as_str().unwrap_or("").to_string())).collect(),
                body: body_of(&step),
            })
        }
        .boxed()
    }
    fn machine_exists(&self, id: &str) -> bool {
        self.script["machines"].as_array().is_some_and(|a| a.iter().any(|m| m == id))
    }
}

/// The body whole, or `chunks` sent `gapMs` apart.
fn body_of(step: &Value) -> axum::body::Body {
    let Some(chunks) = step["chunks"].as_array() else { return axum::body::Body::from(step["body"].as_str().unwrap_or("").to_string()) };
    let gap = std::time::Duration::from_millis(step["gapMs"].as_u64().unwrap_or(0));
    let chunks: Vec<String> = chunks.iter().filter_map(|c| c.as_str().map(str::to_string)).collect();
    axum::body::Body::from_stream(futures_util::stream::iter(chunks.into_iter().enumerate()).then(move |(i, chunk)| async move {
        if i > 0 {
            tokio::time::sleep(gap).await;
        }
        Ok::<_, std::io::Error>(chunk)
    }))
}

pub async fn run(a: &Value) -> Value {
    let upstream = Arc::new(Scripted { script: a["script"].clone(), sent: Mutex::default() });
    let proxy = ModelProxy {
        state_dir: a["stateDir"].as_str().unwrap_or("").into(),
        upstream: upstream.clone(),
        max_body_bytes: a["cap"].as_u64().unwrap_or(1024) as usize,
        reject_stale: a["script"]["staleBelow"].as_u64().map(|current| -> RejectStale {
            Arc::new(move |headers| {
                let epoch = headers.get("x-epoch")?.to_str().ok()?.parse::<u64>().ok()?;
                (epoch < current).then(|| {
                    let mut response = axum::response::Response::new(axum::body::Body::from("stale"));
                    *response.status_mut() = hyper::StatusCode::CONFLICT;
                    response.headers_mut().insert("content-type", hyper::header::HeaderValue::from_static("text/plain"));
                    response
                })
            })
        }),
    };
    let Ok((port, server)) = listen(0, proxy).await else { return json!("no listener") };
    let client = hyper_util::client::legacy::Client::builder(hyper_util::rt::TokioExecutor::new()).build_http::<axum::body::Body>();
    let mut request = hyper::Request::builder().method(a["method"].as_str().unwrap_or("POST")).uri(format!("http://127.0.0.1:{port}{}", a["path"].as_str().unwrap_or("/")));
    for (k, v) in a["headers"].as_object().into_iter().flatten() {
        request = request.header(k, v.as_str().unwrap_or(""));
    }
    let Ok(request) = request.body(axum::body::Body::from(a["body"].as_str().unwrap_or("").to_string())) else { return json!("bad request") };
    let answer = client.request(request).await;
    server.abort();
    let Ok(answer) = answer else { return json!("no answer") };
    let status = answer.status().as_u16();
    let headers: serde_json::Map<String, Value> = answer
        .headers()
        .iter()
        .filter(|(k, _)| !["date", "content-length", "transfer-encoding", "connection"].contains(&k.as_str()))
        .map(|(k, v)| (k.to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned().into()))
        .collect();
    // The time between the first and the last piece: kept apart only if not buffered.
    let mut stream = answer.into_body();
    let (mut all, mut first, mut last) = (Vec::new(), None, std::time::Instant::now());
    while let Some(Ok(frame)) = stream.frame().await {
        if let Ok(data) = frame.into_data() {
            last = std::time::Instant::now();
            first.get_or_insert(last);
            all.extend_from_slice(&data);
        }
    }
    let spread = first.map_or(0, |f| last.duration_since(f).as_millis() as u64);
    let body = String::from_utf8_lossy(&all).into_owned();
    let sent = upstream.sent.lock().unwrap_or_else(|p| p.into_inner()).clone();
    json!({ "status": status, "headers": headers, "body": body, "sent": sent, "incremental": a["timed"].as_bool().map(|_| spread > 400) })
}
