//! fake-anthropic --port N: a stand-in for api.anthropic.com and the OAuth endpoint, for the R4 bench. Nothing real
//! is ever called. The bearer token decides the answer:
//!   tok-limited*  -> 429 retry-after 3600            tok-dead*  -> 401 (until refreshed)
//!   tok-nocredit* -> 400 "credit balance is too low"   tok-badreq* -> 400 invalid_request_error (not credit)
//!   tok-unpaid*   -> 403 oauth_not_allowed_for_organization (invoice not paid)
//!   *no5h*        -> rate-limit headers without the 5h window
//!   anything else -> 200, JSON or SSE when the body asks for "stream": true
//! `x-fake-delay-ms` delays the answer, `x-fake-chunk-ms` spaces the SSE frames. Every request is recorded: GET /_log, POST /_reset.
//! POST /v1/oauth/token counts the calls (GET /_oauth_calls); refresh token "rt-bad" answers invalid_grant.
use axum::Router;
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{HeaderValue, Response, StatusCode};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Default)]
struct Fake {
    log: Mutex<Vec<Value>>,
    oauth: AtomicU64,
}

fn rl_headers(r: &mut Response<Body>, no5h: bool) {
    let h = r.headers_mut();
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let mut put = |k: &'static str, v: String| {
        h.insert(k, HeaderValue::from_str(&v).unwrap_or(HeaderValue::from_static("0")));
    };
    put("anthropic-ratelimit-unified-status", "allowed".into());
    put("anthropic-ratelimit-unified-7d-utilization", "0.2".into());
    put("anthropic-ratelimit-unified-7d-status", "allowed".into());
    put("anthropic-ratelimit-unified-7d-reset", format!("{}", now + 3 * 86400));
    put("anthropic-ratelimit-unified-fallback-percentage", "0.5".into());
    put("anthropic-ratelimit-unified-overage-status", "rejected".into());
    put("anthropic-ratelimit-unified-overage-disabled-reason", "org_level_disabled_until".into());
    if !no5h {
        put("anthropic-ratelimit-unified-5h-utilization", "0.1".into());
        put("anthropic-ratelimit-unified-5h-status", "allowed".into());
        put("anthropic-ratelimit-unified-5h-reset", format!("{}", now + 3600));
    }
}

fn json_resp(status: u16, v: Value) -> Response<Body> {
    let mut r = Response::new(Body::from(v.to_string()));
    *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::OK);
    r.headers_mut().insert("content-type", HeaderValue::from_static("application/json"));
    r
}

const SSE: [&str; 6] = [
    "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_test\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"claude-sonnet-4-5\",\"content\":[],\"stop_reason\":null,\"usage\":{\"input_tokens\":8,\"cache_read_input_tokens\":2,\"output_tokens\":1}}}\n\n",
    "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"ci\"}}\n\n",
    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"ao\"}}\n\n",
    "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":2}}\n\n",
    "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
];

async fn handle(State(f): State<Arc<Fake>>, req: Request) -> Response<Body> {
    let (parts, body) = req.into_parts();
    let path = parts.uri.path().to_string();
    let body = axum::body::to_bytes(body, 64 * 1024 * 1024).await.unwrap_or_default();
    match path.as_str() {
        "/_log" => return json_resp(200, Value::Array(f.log.lock().unwrap().clone())),
        "/_reset" => {
            f.log.lock().unwrap().clear();
            f.oauth.store(0, Ordering::SeqCst);
            return json_resp(200, json!({"ok": true}));
        }
        "/_oauth_calls" => return json_resp(200, json!({"calls": f.oauth.load(Ordering::SeqCst)})),
        _ => {}
    }
    let headers: serde_json::Map<String, Value> = parts.headers.iter().map(|(k, v)| (k.as_str().to_string(), json!(String::from_utf8_lossy(v.as_bytes())))).collect();
    let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    f.log.lock().unwrap().push(json!({"method": parts.method.as_str(), "path": parts.uri.to_string(), "headers": headers, "body": parsed}));
    if let Some(ms) = parts.headers.get("x-fake-delay-ms").and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u64>().ok()) {
        tokio::time::sleep(Duration::from_millis(ms)).await;
    }
    if path == "/v1/oauth/token" {
        let n = f.oauth.fetch_add(1, Ordering::SeqCst) + 1;
        tokio::time::sleep(Duration::from_millis(300)).await;
        if parsed["refresh_token"] == json!("rt-bad") {
            return json_resp(400, json!({"error": "invalid_grant", "error_description": "Refresh token expired"}));
        }
        return json_resp(200, json!({"access_token": format!("tok-new-{n}"), "refresh_token": format!("rt-new-{n}"), "expires_in": 28800}));
    }
    let auth = parts.headers.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or("").trim_start_matches("Bearer ").to_string();
    if path.starts_with("/v1/messages/count_tokens") {
        return json_resp(200, json!({"input_tokens": 8}));
    }
    if auth.starts_with("tok-limited") {
        let mut r = json_resp(429, json!({"type": "error", "error": {"type": "rate_limit_error", "message": "limited"}}));
        r.headers_mut().insert("retry-after", HeaderValue::from_static("3600"));
        rl_headers(&mut r, auth.contains("no5h"));
        r.headers_mut().insert("anthropic-ratelimit-unified-status", HeaderValue::from_static("rejected"));
        r.headers_mut().insert("anthropic-ratelimit-unified-7d-utilization", HeaderValue::from_static("1.0"));
        return r;
    }
    // A wall on one model: long retry-after while the plan windows are free.
    if auth.starts_with("tok-opuswall") && parsed["model"].as_str().is_some_and(|m| m.contains("opus")) {
        let mut r = json_resp(429, json!({"type": "error", "error": {"type": "rate_limit_error", "message": "model limited"}}));
        rl_headers(&mut r, false);
        r.headers_mut().insert("retry-after", HeaderValue::from_static("7200"));
        return r;
    }
    if auth.starts_with("tok-unpaid") {
        return json_resp(403, json!({"type": "error", "error": {"type": "permission_error", "message": "OAuth authentication is currently not allowed for this organization.", "details": {"error_code": "oauth_not_allowed_for_organization"}}}));
    }
    if auth.starts_with("tok-nocredit") {
        return json_resp(400, json!({"type": "error", "error": {"type": "invalid_request_error", "message": "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}));
    }
    if auth.starts_with("tok-badreq") {
        return json_resp(400, json!({"type": "error", "error": {"type": "invalid_request_error", "message": "messages: field required"}}));
    }
    // A key whose prepaid credit is spent: Anthropic answers 400, not a quota status.
    if parts.headers.get("x-api-key").is_some_and(|k| k.as_bytes().starts_with(b"key-broke")) {
        return json_resp(400, json!({"type": "error", "error": {"type": "invalid_request_error", "message": "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}));
    }
    if parts.headers.get("x-api-key").is_some_and(|k| k.as_bytes().starts_with(b"key-bad")) {
        return json_resp(401, json!({"type": "error", "error": {"type": "authentication_error", "message": "invalid x-api-key"}}));
    }
    if auth.starts_with("tok-dead") {
        return json_resp(401, json!({"type": "error", "error": {"type": "authentication_error", "message": "invalid token"}}));
    }
    let no5h = auth.contains("no5h");
    if parsed["stream"] == json!(true) {
        let gap = parts.headers.get("x-fake-chunk-ms").and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u64>().ok()).unwrap_or(15);
        let chunks = futures_util::stream::unfold(0usize, move |i| async move {
            if i >= SSE.len() {
                return None;
            }
            tokio::time::sleep(Duration::from_millis(gap)).await;
            Some((Ok::<_, std::io::Error>(bytes::Bytes::from_static(SSE[i].as_bytes())), i + 1))
        });
        let mut r = Response::new(Body::from_stream(chunks));
        r.headers_mut().insert("content-type", HeaderValue::from_static("text/event-stream"));
        r.headers_mut().insert("request-id", HeaderValue::from_static("req_fake"));
        rl_headers(&mut r, no5h);
        return r;
    }
    let mut r = json_resp(
        200,
        json!({"id": "msg_test", "type": "message", "role": "assistant", "model": "claude-sonnet-4-5", "content": [{"type": "text", "text": "ciao"}], "stop_reason": "end_turn", "stop_sequence": null, "usage": {"input_tokens": 8, "output_tokens": 2}}),
    );
    r.headers_mut().insert("request-id", HeaderValue::from_static("req_fake"));
    rl_headers(&mut r, no5h);
    r
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let port: u16 = hub_service::arg(&args, "--port").and_then(|p| p.parse().ok()).unwrap_or(0);
    if port == 0 || hub_service::LIVE_PORTS.contains(&port) {
        eprintln!("uso: fake-anthropic --port N (porta alta di prova)");
        std::process::exit(2);
    }
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("runtime");
    rt.block_on(async {
        let l = tokio::net::TcpListener::bind(("127.0.0.1", port)).await.unwrap_or_else(|e| {
            eprintln!("porta {port}: {e}");
            std::process::exit(1);
        });
        let app = Router::new().fallback(handle).with_state(Arc::new(Fake::default()));
        axum::serve(l, app).await.ok();
    });
}
