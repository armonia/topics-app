//! The one door to the network, so a test can stand in a local server.

use std::time::Duration;

use async_trait::async_trait;

#[derive(Clone)]
pub struct HttpRequest {
    pub method: &'static str,
    pub url: String,
    pub headers: Vec<(&'static str, String)>,
    pub body: Option<String>,
    pub timeout: Duration,
}

#[derive(Clone, Debug)]
pub struct HttpResponse {
    pub status: u16,
    pub body: String,
}

impl HttpResponse {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

#[async_trait]
pub trait Http: Send + Sync {
    /// `Err` is the reason in words: no answer, a refused connection, the deadline.
    async fn send(&self, request: HttpRequest) -> Result<HttpResponse, String>;
}

pub struct ReqwestHttp(reqwest::Client);

impl ReqwestHttp {
    pub fn new() -> Result<Self, String> {
        crate::outbound_client::client_builder().build().map(Self).map_err(|e| e.to_string())
    }
}

/// The words of Bun's `fetch`: they end up in what a person reads on a card.
fn reason(e: reqwest::Error) -> String {
    if e.is_timeout() {
        "The operation timed out.".into()
    } else if e.is_connect() {
        "Unable to connect. Is the computer able to access the url?".into()
    } else if e.is_request() || e.is_body() || e.is_decode() {
        "The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()".into()
    } else {
        e.to_string()
    }
}

#[async_trait]
impl Http for ReqwestHttp {
    async fn send(&self, request: HttpRequest) -> Result<HttpResponse, String> {
        let method = reqwest::Method::from_bytes(request.method.as_bytes()).map_err(|e| e.to_string())?;
        let mut call = self.0.request(method, &request.url).timeout(request.timeout);
        for (name, value) in request.headers {
            call = call.header(name, value);
        }
        if let Some(body) = request.body {
            call = call.body(body);
        }
        let answer = call.send().await.map_err(reason)?;
        let status = answer.status().as_u16();
        // An answer already judged by its status is not lost with its body: Bun reads `""`.
        let body = match answer.bytes().await {
            Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
            Err(_) if !(200..300).contains(&status) => String::new(),
            Err(e) => return Err(reason(e)),
        };
        Ok(HttpResponse { status, body })
    }
}
