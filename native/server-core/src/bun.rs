//! Calls to Bun on the private channel (`server/lib/front-channel.ts`): the
//! secret and no forwarded caller, so Bun treats them as its owner asking. This
//! is how a slice has a table written by its one writer.

use std::time::Duration;

use axum::body::Bytes;
use axum::http::{header, HeaderValue, Method, Request};
use http_body_util::{BodyExt, Full};
use hyper_util::client::legacy::{connect::HttpConnector, Client};
use hyper_util::rt::TokioExecutor;
use serde_json::Value;

const TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Clone)]
pub struct Bun {
    client: Client<HttpConnector, Full<Bytes>>,
    authority: String,
    secret: HeaderValue,
}

#[derive(Debug)]
pub struct BunReply {
    pub status: u16,
    /// `Null` when the body is not JSON.
    pub body: Value,
}

#[derive(Debug)]
pub struct BunError(pub String);

impl std::fmt::Display for BunError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "call to Bun: {}", self.0)
    }
}

impl std::error::Error for BunError {}

impl Bun {
    pub fn new(port: u16, secret: &str) -> Self {
        let mut secret = HeaderValue::from_str(secret).unwrap_or_else(|_| HeaderValue::from_static(""));
        secret.set_sensitive(true);
        let client = Client::builder(TokioExecutor::new())
            .pool_idle_timeout(Duration::from_secs(30))
            .pool_timer(hyper_util::rt::TokioTimer::new())
            .build(HttpConnector::new());
        Self { client, authority: format!("127.0.0.1:{port}"), secret }
    }

    /// `path` with its query. A `Null` body sends none.
    pub async fn call(&self, method: &str, path: &str, json: Value) -> Result<BunReply, BunError> {
        let said = |e: &dyn std::fmt::Display| BunError(e.to_string());
        let method = Method::from_bytes(method.as_bytes()).map_err(|e| said(&e))?;
        let mut request = Request::builder()
            .method(method)
            .uri(format!("http://{}{path}", self.authority))
            .header("x-topics-front", self.secret.clone());
        let body = if json.is_null() {
            Bytes::new()
        } else {
            request = request.header(header::CONTENT_TYPE, "application/json");
            Bytes::from(crate::js::stringify(&json))
        };
        let request = request.body(Full::new(body)).map_err(|e| said(&e))?;
        let exchange = async {
            let response = self.client.request(request).await.map_err(|e| said(&e))?;
            let status = response.status().as_u16();
            let bytes = response.into_body().collect().await.map_err(|e| said(&e))?.to_bytes();
            Ok(BunReply { status, body: serde_json::from_slice(&bytes).unwrap_or(Value::Null) })
        };
        tokio::time::timeout(TIMEOUT, exchange).await.map_err(|_| BunError("timed out".into()))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc;

    /// A server that keeps what it was sent and answers `answer`.
    async fn stand_in(answer: &'static str) -> (u16, mpsc::UnboundedReceiver<String>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (seen, requests) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let seen = seen.clone();
                tokio::spawn(async move {
                    let mut text = Vec::new();
                    let mut chunk = [0u8; 1024];
                    loop {
                        stream.readable().await.unwrap();
                        match stream.try_read(&mut chunk) {
                            Ok(0) => return,
                            Ok(n) => text.extend_from_slice(&chunk[..n]),
                            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => continue,
                            Err(_) => return,
                        }
                        if text.ends_with(b"}") {
                            break;
                        }
                    }
                    seen.send(String::from_utf8_lossy(&text).to_lowercase()).unwrap();
                    stream.writable().await.unwrap();
                    stream.try_write(answer.as_bytes()).unwrap();
                });
            }
        });
        (port, requests)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_call_carries_the_secret_and_frames_leave_in_order() {
        let (port, mut requests) = stand_in("HTTP/1.1 201 Created\r\nConnection: close\r\nContent-Length: 8\r\n\r\n{\"id\":1}").await;
        let bun = Bun::new(port, "hidden");
        let reply = bun.call("POST", "/api/tasks?x=1", serde_json::json!({ "n": 1.0 })).await.unwrap();
        assert_eq!((reply.status, reply.body["id"].as_u64()), (201, Some(1)));
        let sent = requests.recv().await.unwrap();
        assert!(sent.starts_with("post /api/tasks?x=1 ") && sent.contains("x-topics-front: hidden") && sent.ends_with(r#"{"n":1}"#), "{sent}");
        assert!(!sent.contains("x-topics-front-peer"));

        let events = crate::Events::new(bun);
        for n in 0..3 {
            events.publish(serde_json::json!({ "n": n }));
        }
        for n in 0..3 {
            let sent = requests.recv().await.unwrap();
            assert!(sent.starts_with("post /__front/publish ") && sent.ends_with(&format!(r#"{{"n":{n}}}"#)), "{sent}");
        }
    }
}
