//! The internal TLS server: what arrives inside the terminated TLS of a
//! `CONNECT api.anthropic.com:443`.

use std::convert::Infallible;
use std::sync::atomic::Ordering::Relaxed;
use std::sync::Arc;
use std::time::Instant;

use axum::body::{Body, Bytes};
use axum::http::{header, HeaderMap, HeaderValue, Method, Request, Response, StatusCode};
use http_body_util::{BodyExt, Limited};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use serde_json::json;
use tokio::net::TcpListener;
use tokio::task::JoinSet;
use tokio_rustls::rustls::pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer};
use tokio_rustls::rustls::{crypto::ring, ServerConfig};
use tokio_rustls::TlsAcceptor;

use super::ca::INTERCEPTED_HOST;
use super::{websocket, Shared};
use crate::security::model_proxy::HOP_BY_HOP;

const MESSAGES_PREFIX: &str = "/v1/messages";

pub(super) fn acceptor(cert_pem: &[u8], key_pem: &[u8]) -> Result<TlsAcceptor, String> {
    let certificates = CertificateDer::pem_slice_iter(cert_pem).collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
    let key = PrivateKeyDer::from_pem_slice(key_pem).map_err(|e| e.to_string())?;
    let mut config = ServerConfig::builder_with_provider(Arc::new(ring::default_provider()))
        .with_safe_default_protocol_versions()
        .and_then(|b| b.with_no_client_auth().with_single_cert(certificates, key))
        .map_err(|e| e.to_string())?;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(TlsAcceptor::from(Arc::new(config)))
}

pub(super) async fn serve(shared: Arc<Shared>, listener: TcpListener, acceptor: TlsAcceptor) {
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let Ok((stream, _)) = accepted else { continue };
                let (shared, acceptor) = (shared.clone(), acceptor.clone());
                connections.spawn(async move {
                    let _ = stream.set_nodelay(true);
                    let Ok(tls) = acceptor.accept(stream).await else { return };
                    let service = service_fn(move |request| {
                        let shared = shared.clone();
                        async move { Ok::<_, Infallible>(handle(shared, request).await) }
                    });
                    let _ = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(tls), service).with_upgrades().await;
                });
            }
            Some(_) = connections.join_next() => {}
        }
    }
}

/// The path without query and without UUIDs: nothing else may reach a log.
pub(super) fn bare_path(path: &str) -> String {
    let uuid = |w: &[u8]| w.iter().enumerate().all(|(i, b)| if matches!(i, 8 | 13 | 18 | 23) { *b == b'-' } else { b.is_ascii_hexdigit() });
    let (bytes, mut out, mut i) = (path.as_bytes(), Vec::new(), 0);
    while i < bytes.len() {
        if bytes.get(i..i + 36).is_some_and(uuid) {
            out.extend_from_slice(b":id");
            i += 36;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).chars().take(120).collect()
}

/// host and length are redone by the client; the 100-continue was already answered.
pub(super) fn clean_request_headers(headers: &HeaderMap) -> HeaderMap {
    let mut out = headers.clone();
    for name in HOP_BY_HOP.iter().copied().chain(["host", "content-length", "accept-encoding", "expect"]) {
        out.remove(name);
    }
    out
}

pub(super) fn proxy_error(status: u16, message: &str) -> Response<Body> {
    let body = json!({ "type": "error", "error": { "type": "proxy_error", "message": message } }).to_string();
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    response
}

/// The answer as it comes, streamed: SSE pieces reach the client one by one.
fn relayed(answer: reqwest::Response) -> Response<Body> {
    let status = answer.status();
    let mut headers = answer.headers().clone();
    for name in HOP_BY_HOP.iter().copied().chain(["content-length"]) {
        headers.remove(name);
    }
    let mut response = Response::new(Body::from_stream(answer.bytes_stream()));
    *response.status_mut() = status;
    *response.headers_mut() = headers;
    response
}

fn code(error: &reqwest::Error) -> &'static str {
    if error.is_connect() {
        "connect"
    } else if error.is_timeout() {
        "timeout"
    } else {
        "closed-before-response"
    }
}

async fn handle(shared: Arc<Shared>, request: Request<Incoming>) -> Response<Body> {
    if request.headers().get(header::UPGRADE).is_some_and(|v| v.as_bytes().eq_ignore_ascii_case(b"websocket")) {
        return websocket::relay(shared, request).await;
    }
    let (parts, incoming) = request.into_parts();
    let path = parts.uri.path().to_string();
    let path_and_query = parts.uri.path_and_query().map_or_else(|| path.clone(), |p| p.as_str().to_string());
    let limit = shared.options.max_body_bytes;
    let declared = parts.headers.get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()?.parse::<u64>().ok());
    if declared.is_some_and(|n| n > limit) {
        return proxy_error(413, "request body too large");
    }
    let body = Limited::new(incoming, usize::try_from(limit).unwrap_or(usize::MAX));
    let messages = parts.method == Method::POST && matches!(path.strip_prefix(MESSAGES_PREFIX), Some("" | "/count_tokens"));
    if messages {
        let Ok(bytes) = body.collect().await.map(|b| b.to_bytes()) else {
            return proxy_error(413, "request body too large");
        };
        return forward_messages(&shared, &parts.headers, &path, parts.uri.query(), bytes).await;
    }
    let has_body = parts.method != Method::GET && parts.method != Method::HEAD;
    let body = has_body.then(|| reqwest::Body::wrap(body));
    to_upstream(&shared, parts.method, &parts.headers, &path_and_query, body, "passthrough").await
}

/// Straight to Anthropic, the headers untouched.
async fn to_upstream(shared: &Shared, method: Method, headers: &HeaderMap, path_and_query: &str, body: Option<reqwest::Body>, why: &str) -> Response<Body> {
    let started = Instant::now();
    let path = bare_path(path_and_query.split('?').next().unwrap_or_default());
    let url = format!("{}{path_and_query}", shared.options.upstream_base.trim_end_matches('/'));
    let mut request = shared.client.request(method.clone(), url).headers(clean_request_headers(headers));
    if let Some(body) = body {
        request = request.body(body);
    }
    match request.send().await {
        Ok(answer) => {
            shared.stats.direct.fetch_add(1, Relaxed);
            let status = answer.status().as_u16().to_string();
            shared.log(why, &[("method", method.to_string()), ("path", path), ("status", status), ("ms", started.elapsed().as_millis().to_string())]);
            relayed(answer)
        }
        Err(error) => {
            shared.log(&format!("{why}-error"), &[("method", method.to_string()), ("path", path), ("code", code(&error).into())]);
            proxy_error(502, &format!("{INTERCEPTED_HOST} unreachable from the Topics proxy"))
        }
    }
}

async fn engine_alive(shared: &Shared, target: &reqwest::Url) -> bool {
    let health = format!("{}/health", target.origin().ascii_serialization());
    // No redirects: a redirect from /health is an answer, not an invitation.
    let answer = shared.client.get(health).timeout(shared.options.health).send().await;
    answer.is_ok_and(|a| (200..500).contains(&a.status().as_u16()))
}

async fn forward_messages(shared: &Shared, headers: &HeaderMap, path: &str, query: Option<&str>, body: Bytes) -> Response<Body> {
    let started = Instant::now();
    let query = query.map(|q| format!("?{q}")).unwrap_or_default();
    let suffix = path.strip_prefix(MESSAGES_PREFIX).unwrap_or_default();
    let target = format!("{}{suffix}{query}", (shared.options.messages_url)());
    let path_and_query = format!("{path}{query}");
    let Ok(target) = reqwest::Url::parse(&target) else {
        shared.log("proxy-error", &[("code", "bad-engine-address".into())]);
        return proxy_error(502, "internal proxy error");
    };
    // No engine on this machine (the address is Anthropic itself): nothing to fail over from.
    if reqwest::Url::parse(&shared.options.upstream_base).is_ok_and(|u| u.origin() == target.origin()) {
        return to_upstream(shared, Method::POST, headers, &path_and_query, Some(body.into()), "passthrough").await;
    }
    let attempt = shared.client.post(target.clone()).headers(clean_request_headers(headers)).body(body.clone()).send();
    // Connected but mute: after `silence` the engine's /health decides.
    let watchdog = async {
        tokio::time::sleep(shared.options.silence).await;
        if engine_alive(shared, &target).await {
            std::future::pending::<()>().await;
        }
    };
    let failure = tokio::select! {
        answer = attempt => match answer {
            Ok(answer) => {
                shared.stats.via_engine.fetch_add(1, Relaxed);
                let status = answer.status().as_u16().to_string();
                shared.log("engine", &[("method", "POST".into()), ("path", bare_path(path)), ("status", status), ("ms", started.elapsed().as_millis().to_string())]);
                return relayed(answer);
            }
            Err(error) => code(&error),
        },
        () = watchdog => "no-response-health-down",
    };
    shared.stats.fail_open.fetch_add(1, Relaxed);
    shared.log("fail-open", &[("reason", failure.into()), ("method", "POST".into()), ("path", bare_path(path))]);
    to_upstream(shared, Method::POST, headers, &path_and_query, Some(body.into()), "fail-open-upstream").await
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_log_path_carries_no_id() {
        assert_eq!(super::bare_path("/api/organizations/0f8fad5b-d9cb-469f-a165-70867728950e/usage"), "/api/organizations/:id/usage");
    }
}
