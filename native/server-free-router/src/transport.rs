//! The upstream call. The router only needs a POST with a streamed answer; the
//! errors carry the name and message Bun's `fetch` gives, because they end up in
//! the 503 the client reads.

use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use futures_core::Stream;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, CONTENT_TYPE};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
pub type BodyStream = Pin<Box<dyn Stream<Item = Result<Bytes, TransportError>> + Send>>;

pub struct UpstreamRequest {
    pub url: String,
    pub headers: Vec<(&'static str, String)>,
    pub body: String,
}

pub struct UpstreamResponse {
    pub status: u16,
    /// Bytes read as Latin-1, repeated headers joined with `, `.
    pub content_type: Option<String>,
    pub body: BodyStream,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TransportError {
    pub name: String,
    pub message: String,
}

impl TransportError {
    pub fn new(name: &str, message: impl Into<String>) -> Self {
        Self {
            name: name.to_owned(),
            message: message.into(),
        }
    }
}

impl std::fmt::Display for TransportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} {}", self.name, self.message)
    }
}

impl std::error::Error for TransportError {}

pub trait Transport: Send + Sync {
    fn post(
        &self,
        request: UpstreamRequest,
    ) -> BoxFuture<'_, Result<UpstreamResponse, TransportError>>;
}

fn header_text(value: &str) -> &str {
    value.trim_matches(['\t', '\n', '\r', ' '])
}

/// Bun's refusal of a header value. It quotes the value, the bearer included:
/// a malformed key shows up in the 503. Reproduced on purpose, see the delivery.
pub(crate) fn invalid_header(name: &str, value: &str) -> String {
    format!(
        "Header '{name}' has invalid value: '{}'",
        header_text(value)
    )
}

/// A header value as `Headers` accepts it: outer HTTP whitespace dropped, no NUL,
/// CR or LF inside, nothing past U+00FF.
pub(crate) fn header_bytes(value: &str) -> Option<Vec<u8>> {
    header_text(value)
        .chars()
        .map(|c| match c {
            '\0' | '\n' | '\r' => None,
            c => u8::try_from(u32::from(c)).ok(),
        })
        .collect()
}

const HINT: &str = "For more information, pass `verbose: true` in the second argument to fetch()";

/// [`Transport`] over the network. Proxies come from the environment, as with Bun.
#[derive(Clone)]
pub struct HttpTransport {
    client: reqwest::Client,
}

impl HttpTransport {
    pub fn new() -> Result<Self, TransportError> {
        let client = crate::outbound_client::client_builder()
            .redirect(reqwest::redirect::Policy::limited(20))
            // Bun's `fetch` gives up on a connection silent for six minutes (measured, 1.4.2).
            .read_timeout(Duration::from_secs(360))
            .build()
            .map_err(|e| TransportError::new("TypeError", e.to_string()))?;
        Ok(Self { client })
    }
}

impl Transport for HttpTransport {
    fn post(
        &self,
        request: UpstreamRequest,
    ) -> BoxFuture<'_, Result<UpstreamResponse, TransportError>> {
        Box::pin(async move {
            let mut headers = HeaderMap::new();
            for (name, value) in &request.headers {
                let invalid = || TransportError::new("TypeError", invalid_header(name, value));
                let bytes = header_bytes(value)
                    .and_then(|bytes| HeaderValue::from_bytes(&bytes).ok())
                    .ok_or_else(invalid)?;
                let name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| invalid())?;
                headers.insert(name, bytes);
            }
            let url = request.url.clone();
            let response = self
                .client
                .post(&request.url)
                .headers(headers)
                .body(request.body)
                .send()
                .await
                .map_err(|e| translate(&e, &url))?;
            let status = response.status().as_u16();
            let types: Vec<String> = response
                .headers()
                .get_all(CONTENT_TYPE)
                .iter()
                .map(|v| v.as_bytes().iter().map(|&b| char::from(b)).collect())
                .collect();
            Ok(UpstreamResponse {
                status,
                content_type: (!types.is_empty()).then(|| types.join(", ")),
                body: Box::pin(Body {
                    inner: Box::pin(response.bytes_stream()),
                    url,
                }),
            })
        })
    }
}

struct Body {
    inner: Pin<Box<dyn Stream<Item = reqwest::Result<Bytes>> + Send>>,
    url: String,
}

impl Stream for Body {
    type Item = Result<Bytes, TransportError>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        match self.inner.as_mut().poll_next(cx) {
            Poll::Ready(Some(Err(e))) => Poll::Ready(Some(Err(translate(&e, &self.url)))),
            Poll::Ready(Some(Ok(bytes))) => Poll::Ready(Some(Ok(bytes))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

/// reqwest's failures under the names and messages of the Bun the repo pins
/// (`.bun-version`, 1.4.2; 1.4.5 prefixes some of them with the error code).
fn translate(error: &reqwest::Error, url: &str) -> TransportError {
    let mut chain = String::new();
    let mut refused = false;
    let mut source: Option<&(dyn std::error::Error + 'static)> = Some(error);
    while let Some(e) = source {
        chain.push_str(&e.to_string());
        chain.push('\n');
        if let Some(io) = e.downcast_ref::<std::io::Error>() {
            refused |= io.kind() == std::io::ErrorKind::ConnectionRefused;
        }
        source = e.source();
    }
    let host = reqwest::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_owned));
    let message = if chain.contains("dns error") {
        format!("getaddrinfo ENOTFOUND {}", host.unwrap_or_default())
    } else if refused || error.is_connect() {
        "Unable to connect. Is the computer able to access the url?".to_owned()
    } else if error.is_timeout() {
        return TransportError::new("TimeoutError", "The operation timed out.");
    } else if chain.contains("deflate")
        || chain.contains("gzip")
        || chain.contains("brotli")
        || chain.contains("zstd")
    {
        format!("ZlibError fetching \"{url}\". {HINT}")
    } else {
        format!("The socket connection was closed unexpectedly. {HINT}")
    };
    TransportError::new("TypeError", message)
}
