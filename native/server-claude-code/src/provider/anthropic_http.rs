//! The transport of [`AnthropicHttp`] over `reqwest`. It only moves bytes; the
//! retries, the errors and the event stream are read by `claude_api`.

use std::net::SocketAddr;
use std::time::Duration;

use crate::api::Task;
use crate::ports::provider::{AnthropicHttp, HttpBody, HttpError, HttpRequest, HttpResponse};

/// `None`: the TLS backend could not be set up, so every request fails.
pub struct ReqwestHttp(Option<reqwest::Client>);

impl ReqwestHttp {
    pub fn new() -> Self {
        Self::from_builder(crate::outbound_client::client_builder())
    }

    /// The same transport with the name `host` resolved to `addrs`, in this order.
    pub fn resolving(host: &str, addrs: &[SocketAddr]) -> Self {
        Self::from_builder(crate::outbound_client::client_builder().no_proxy().resolve_to_addrs(host, addrs))
    }

    fn from_builder(builder: reqwest::ClientBuilder) -> Self {
        Self(builder.build().map_err(|e| eprintln!("[claude] no HTTP client: {e}")).ok())
    }
}

impl Default for ReqwestHttp {
    fn default() -> Self {
        Self::new()
    }
}

fn failure(error: reqwest::Error) -> HttpError {
    if error.is_timeout() {
        return HttpError::Timeout;
    }
    let error = error.without_url();
    let cause = std::error::Error::source(&error).map(|c| format!(": {c}")).unwrap_or_default();
    HttpError::Network(format!("{error}{cause}"))
}

struct Body(reqwest::Response);

impl HttpBody for Body {
    fn chunk(&mut self) -> Task<'_, Result<Option<Vec<u8>>, HttpError>> {
        Box::pin(async { self.0.chunk().await.map(|c| c.map(|b| b.to_vec())).map_err(failure) })
    }
}

impl AnthropicHttp for ReqwestHttp {
    fn send(&self, request: HttpRequest) -> Task<'_, Result<HttpResponse, HttpError>> {
        Box::pin(async move {
            let client = self.0.as_ref().ok_or_else(|| HttpError::Network("no HTTP client".into()))?;
            let method = if request.method == "POST" { reqwest::Method::POST } else { reqwest::Method::GET };
            let mut call = client.request(method, &request.url);
            for (name, value) in &request.headers {
                call = call.header(name, value);
            }
            if let Some(body) = request.body {
                call = call.body(body);
            }
            // The limit is on the response headers: the body may stream for longer.
            let response = tokio::time::timeout(Duration::from_millis(request.timeout_ms), call.send())
                .await
                .map_err(|_| HttpError::Timeout)?
                .map_err(failure)?;
            let headers = response
                .headers()
                .iter()
                .map(|(n, v)| (n.as_str().to_owned(), String::from_utf8_lossy(v.as_bytes()).into_owned()))
                .collect();
            Ok(HttpResponse { status: response.status().as_u16(), headers, body: Box::new(Body(response)) })
        })
    }
}
