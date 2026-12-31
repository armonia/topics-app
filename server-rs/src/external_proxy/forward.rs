//! One intercepted request: the Messages calls go to the engine of accounts
//! (and, when it is down, to Anthropic with the caller's own headers), anything
//! else goes to Anthropic as it is. Headers and bodies are never logged.

use std::convert::Infallible;
use std::time::{Duration, Instant};

use axum::body::Body;
use bytes::Bytes;
use hyper::body::Incoming;
use hyper::header::{HeaderMap, CONNECTION, UPGRADE};
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use url::Url;

use super::{log, Proxy, INTERCEPTED_HOST};

const HOP_BY_HOP: [&str; 8] = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];
const MESSAGES: &str = "/v1/messages";

fn clean(headers: &HeaderMap, also: &[&str]) -> HeaderMap {
    let mut out = headers.clone();
    for name in HOP_BY_HOP.iter().chain(also) {
        out.remove(*name);
    }
    out
}

/// The path without query and without UUIDs (organizations, sessions).
pub(super) fn bare(path: &str) -> String {
    let uuid = |s: &str| s.len() == 36 && s.chars().enumerate().all(|(i, c)| if matches!(i, 8 | 13 | 18 | 23) { c == '-' } else { c.is_ascii_hexdigit() });
    path.split('/').map(|s| if uuid(s) { ":id" } else { s }).collect::<Vec<_>>().join("/").chars().take(120).collect()
}

fn refusal(status: StatusCode, message: String) -> Response<Body> {
    let body = serde_json::json!({ "type": "error", "error": { "type": "proxy_error", "message": message } });
    let mut response = Response::new(Body::from(body.to_string()));
    *response.status_mut() = status;
    response.headers_mut().insert("content-type", hyper::header::HeaderValue::from_static("application/json"));
    response
}

fn relayed(answer: reqwest::Response) -> Response<Body> {
    let (mut parts, body) = hyper::Response::<reqwest::Body>::from(answer).into_parts();
    parts.headers = clean(&parts.headers, &[]);
    Response::from_parts(parts, Body::new(body))
}

pub(super) async fn handle(proxy: Proxy, request: Request<Incoming>) -> Result<Response<Body>, Infallible> {
    let websocket = request.headers().get(UPGRADE).is_some_and(|v| v.as_bytes().eq_ignore_ascii_case(b"websocket"));
    if websocket {
        return Ok(upgrade(proxy, request).await);
    }
    let (parts, incoming) = request.into_parts();
    let path = parts.uri.path().to_string();
    let path_and_query = parts.uri.path_and_query().map_or_else(|| path.clone(), |p| p.as_str().to_string());
    let Ok(body) = axum::body::to_bytes(Body::new(incoming), proxy.options.max_body_bytes).await else {
        return Ok(refusal(StatusCode::PAYLOAD_TOO_LARGE, "request body too large for the Topics proxy".into()));
    };
    let headers = clean(&parts.headers, &["host", "content-length", "expect"]);
    let spends = parts.method == Method::POST && (path == MESSAGES || path == "/v1/messages/count_tokens");
    if spends {
        let target = format!("{}{}", (proxy.options.messages_url)(), &path_and_query[MESSAGES.len()..]);
        let engine = Url::parse(&target).ok().map(|u| u.origin());
        // No engine on this machine (the address is Anthropic itself): nothing to fail over from.
        if engine != Url::parse(&proxy.options.upstream_base).ok().map(|u| u.origin()) {
            let started = Instant::now();
            match try_engine(&proxy, &target, headers.clone(), body.clone()).await {
                Ok(answer) => {
                    log(&format!("engine path={} status={} ms={}", bare(&path), answer.status().as_u16(), started.elapsed().as_millis()));
                    return Ok(relayed(answer));
                }
                Err(reason) => log(&format!("fail-open reason={reason} path={}", bare(&path))),
            }
        }
    }
    Ok(to_upstream(&proxy, parts.method, &path_and_query, headers, body).await)
}

async fn to_upstream(proxy: &Proxy, method: Method, path_and_query: &str, headers: HeaderMap, body: Bytes) -> Response<Body> {
    let path = bare(path_and_query.split('?').next().unwrap_or_default());
    let url = format!("{}{path_and_query}", proxy.options.upstream_base);
    let mut request = proxy.client.request(method.clone(), url).headers(headers);
    if !body.is_empty() {
        request = request.body(body);
    }
    match request.send().await {
        Ok(answer) => {
            log(&format!("direct method={method} path={path} status={}", answer.status().as_u16()));
            relayed(answer)
        }
        Err(_) => {
            log(&format!("direct-error method={method} path={path}"));
            refusal(StatusCode::BAD_GATEWAY, format!("{INTERCEPTED_HOST} unreachable from the Topics proxy"))
        }
    }
}

/// An error is a fault of the engine, not a slow answer: a refused connection,
/// or no headers for `silence` AND a `/health` silent too. The engine may hold a
/// request for hours, and sending it on would run it twice.
async fn try_engine(proxy: &Proxy, target: &str, headers: HeaderMap, body: Bytes) -> Result<reqwest::Response, &'static str> {
    let attempt = proxy.client.post(target).headers(headers).body(body).send();
    tokio::pin!(attempt);
    let failed = |_| "engine-unreachable";
    if let Ok(answer) = tokio::time::timeout(proxy.options.silence, &mut attempt).await {
        return answer.map_err(failed);
    }
    let health = Url::parse(target).map(|u| format!("{}/health", u.origin().ascii_serialization())).map_err(|_| "bad-engine-address")?;
    let alive = async {
        let answer = proxy.client.get(health).timeout(proxy.options.health).send().await;
        answer.is_ok_and(|a| (200..500).contains(&a.status().as_u16()))
    };
    tokio::select! {
        answer = &mut attempt => answer.map_err(failed),
        alive = alive => if alive { attempt.await.map_err(failed) } else { Err("no-response-health-down") },
    }
}

/// A WebSocket: the handshake with Anthropic is made first, the client gets its
/// 101 only if that one worked. From there the bytes pass as they are, so
/// frames, close codes, abnormal ends and backpressure need no translation.
async fn upgrade(proxy: Proxy, mut request: Request<Incoming>) -> Response<Body> {
    let path = request.uri().path_and_query().map_or("/", |p| p.as_str()).to_string();
    let mut headers = clean(request.headers(), &["host"]);
    headers.insert(CONNECTION, hyper::header::HeaderValue::from_static("Upgrade"));
    headers.insert(UPGRADE, hyper::header::HeaderValue::from_static("websocket"));
    let sent = proxy.client.get(format!("{}{path}", proxy.options.upstream_base)).headers(headers).send();
    let answer = match tokio::time::timeout(Duration::from_secs(15), sent).await {
        Ok(Ok(answer)) if answer.status() == StatusCode::SWITCHING_PROTOCOLS => answer,
        _ => {
            log(&format!("ws-error path={}", bare(path.split('?').next().unwrap_or_default())));
            return refusal(StatusCode::BAD_GATEWAY, format!("{INTERCEPTED_HOST} refused the WebSocket"));
        }
    };
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
    *response.headers_mut() = answer.headers().clone();
    let client = hyper::upgrade::on(&mut request);
    tokio::spawn(async move {
        let (Ok(client), Ok(mut upstream)) = (client.await, answer.upgrade().await) else { return };
        let _ = tokio::io::copy_bidirectional(&mut TokioIo::new(client), &mut upstream).await;
    });
    response
}
