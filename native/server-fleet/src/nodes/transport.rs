//! What `fetch` does for the node client: redirects, compression, one deadline
//! for headers and body.

use std::future::Future;
use std::io::Read;
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::client::legacy::{connect::HttpConnector, Client};
use hyper_util::rt::{TokioExecutor, TokioTimer};
use url::Url;

#[derive(Debug, Clone)]
pub struct FetchRequest {
    pub method: &'static str,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
    pub timeout: Duration,
}

#[derive(Debug, Clone)]
pub struct FetchResponse {
    pub status: u16,
    /// Names in lower case, repeated names kept apart.
    pub headers: Vec<(String, String)>,
    /// The headers arrived; the body may still fail (deadline, reset, bad encoding).
    pub body: Result<Vec<u8>, String>,
}

impl FetchResponse {
    /// `headers.get(name)`.
    pub fn header(&self, name: &str) -> Option<String> {
        let all: Vec<&str> = self.headers.iter().filter(|(n, _)| n == name).map(|(_, v)| v.as_str()).collect();
        (!all.is_empty()).then(|| all.join(", "))
    }
}

pub trait Transport: Send + Sync {
    /// `Err` is a thrown fetch: the text of the error and of its causes.
    fn fetch(&self, request: FetchRequest) -> impl Future<Output = Result<FetchResponse, String>> + Send;
}

/// The real network. Trusts the public roots plus `NODE_EXTRA_CA_CERTS`.
#[derive(Clone)]
pub struct HttpTransport {
    client: Client<HttpsConnector<HttpConnector>, Full<Bytes>>,
}

const MAX_REDIRECTS: usize = 20;

fn chain(error: &dyn std::error::Error) -> String {
    let mut text = error.to_string();
    let mut next = error.source();
    while let Some(cause) = next {
        text.push_str(": ");
        text.push_str(&cause.to_string());
        next = cause.source();
    }
    text
}

impl HttpTransport {
    pub fn new() -> Result<Self, String> {
        let extra = std::env::var_os("NODE_EXTRA_CA_CERTS").map(std::path::PathBuf::from);
        Self::with_extra_roots(extra.as_deref())
    }

    pub fn with_extra_roots(pem_file: Option<&std::path::Path>) -> Result<Self, String> {
        use rustls_pki_types::pem::PemObject;
        let mut roots = rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
        if let Some(path) = pem_file {
            match rustls_pki_types::CertificateDer::pem_file_iter(path) {
                Ok(certs) => {
                    for cert in certs.flatten() {
                        let _ = roots.add(cert);
                    }
                }
                Err(error) => eprintln!("[nodes] extra CA file not read: {error}"),
            }
        }
        // The provider the front door uses (`server-rs`).
        #[allow(deprecated)]
        let provider = std::sync::Arc::new(rustls::crypto::ring::default_provider());
        let tls = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|e| e.to_string())?
            .with_root_certificates(roots)
            .with_no_client_auth();
        let mut tcp = HttpConnector::new();
        tcp.enforce_http(false);
        tcp.set_connect_timeout(Some(crate::connect_ceiling::CONNECT_CEILING));
        let connector = HttpsConnectorBuilder::new().with_tls_config(tls).https_or_http().enable_http1().wrap_connector(tcp);
        let client = Client::builder(TokioExecutor::new()).pool_idle_timeout(Duration::from_secs(30)).pool_timer(TokioTimer::new()).build(connector);
        Ok(Self { client })
    }

    async fn send(&self, method: &str, url: &Url, headers: &[(String, String)], body: Option<&[u8]>) -> Result<hyper::Response<hyper::body::Incoming>, String> {
        let mut builder = hyper::Request::builder().method(method).uri(url.as_str());
        for (name, value) in headers {
            builder = builder.header(name, value);
        }
        builder = builder.header("accept-encoding", "gzip, deflate, br");
        let body = Full::new(Bytes::copy_from_slice(body.unwrap_or_default()));
        let request = builder.body(body).map_err(|e| chain(&e))?;
        self.client.request(request).await.map_err(|e| chain(&e))
    }
}

fn decode(encoding: &str, raw: Vec<u8>) -> Result<Vec<u8>, String> {
    if raw.is_empty() {
        return Ok(raw);
    }
    let mut out = Vec::new();
    let read = match encoding {
        "gzip" | "x-gzip" => flate2::read::GzDecoder::new(raw.as_slice()).read_to_end(&mut out),
        "deflate" => flate2::read::ZlibDecoder::new(raw.as_slice()).read_to_end(&mut out),
        "br" => brotli::Decompressor::new(raw.as_slice(), 4096).read_to_end(&mut out),
        _ => return Ok(raw),
    };
    read.map(|_| out).map_err(|e| e.to_string())
}

impl Transport for HttpTransport {
    async fn fetch(&self, request: FetchRequest) -> Result<FetchResponse, String> {
        let deadline = tokio::time::Instant::now() + request.timeout;
        let mut url = Url::parse(&request.url).map_err(|e| e.to_string())?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err("unsupported protocol".into());
        }
        let mut method: &str = request.method;
        let mut headers = request.headers.clone();
        let mut body = request.body.clone();
        for _ in 0..=MAX_REDIRECTS {
            let response = tokio::time::timeout_at(deadline, self.send(method, &url, &headers, body.as_deref()))
                .await
                .map_err(|_| "TimeoutError: the operation timed out".to_string())??;
            let status = response.status().as_u16();
            let location = response.headers().get("location").and_then(|v| v.to_str().ok()).map(str::to_string);
            if let (301 | 302 | 303 | 307 | 308, Some(location)) = (status, location) {
                let next = url.join(&location).map_err(|e| e.to_string())?;
                if (status == 303 && method != "HEAD") || (matches!(status, 301 | 302) && method == "POST") {
                    method = "GET";
                    body = None;
                    headers.retain(|(n, _)| !n.eq_ignore_ascii_case("content-type"));
                }
                // A credential never follows to another origin.
                if next.origin() != url.origin() {
                    headers.retain(|(n, _)| !n.eq_ignore_ascii_case("cookie") && !n.eq_ignore_ascii_case("authorization"));
                }
                url = next;
                continue;
            }
            let headers: Vec<(String, String)> = response
                .headers()
                .iter()
                .map(|(n, v)| (n.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned()))
                .collect();
            let encoding = headers.iter().find(|(n, _)| n == "content-encoding").map(|(_, v)| v.trim().to_ascii_lowercase()).unwrap_or_default();
            let body = match tokio::time::timeout_at(deadline, response.into_body().collect()).await {
                Ok(Ok(collected)) => decode(&encoding, collected.to_bytes().to_vec()),
                Ok(Err(error)) => Err(chain(&error)),
                Err(_) => Err("TimeoutError: the operation timed out".into()),
            };
            return Ok(FetchResponse { status, headers, body });
        }
        Err("redirect count exceeded".into())
    }
}

