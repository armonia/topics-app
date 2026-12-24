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
