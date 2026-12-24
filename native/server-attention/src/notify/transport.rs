//! The production transport: one HTTP/1.1 POST, TLS with the roots of the system.
//! Redirects are not followed and no proxy variable is read.

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use http_body_util::{BodyExt, Full};
use hyper::body::Bytes;
use hyper_util::rt::TokioIo;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio_rustls::rustls::{self, pki_types::ServerName};
use tokio_rustls::TlsConnector;

use super::delivery::{PushResponse, PushTransport, SendFuture};
use super::webpush::PushRequest;

const SEND_TIMEOUT: Duration = Duration::from_secs(15);
/// The push services answer a short reason; nothing longer is read.
const MAX_ANSWER: usize = 64 * 1024;

pub struct HttpTransport;

#[allow(deprecated)]
fn tls() -> Result<TlsConnector, String> {
    static CONFIG: OnceLock<Result<Arc<rustls::ClientConfig>, String>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let mut roots = rustls::RootCertStore::empty();
            roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
            rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
                .with_safe_default_protocol_versions()
                .map(|b| Arc::new(b.with_root_certificates(roots).with_no_client_auth()))
                .map_err(|e| e.to_string())
        })
        .clone()
        .map(TlsConnector::from)
}

async fn exchange(io: impl AsyncRead + AsyncWrite + Unpin + Send + 'static, request: hyper::Request<Full<Bytes>>) -> Result<PushResponse, String> {
    let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(io)).await.map_err(|e| e.to_string())?;
    let driver = tokio::spawn(connection);
    let response = sender.send_request(request).await.map_err(|e| e.to_string())?;
    let status = response.status().as_u16();
    let mut body = response.into_body();
    let mut read = Vec::new();
    while let Some(Ok(frame)) = body.frame().await {
        if let Ok(data) = frame.into_data() {
            read.extend_from_slice(&data);
        }
        if read.len() > MAX_ANSWER {
            break;
        }
    }
    driver.abort();
    Ok(PushResponse { status, text: String::from_utf8_lossy(&read).into_owned() })
}

async fn send(push: PushRequest) -> Result<PushResponse, String> {
    let url = url::Url::parse(&push.endpoint).map_err(|e| e.to_string())?;
    let host = url.host_str().ok_or("the endpoint has no host")?.to_string();
    let port = url.port_or_known_default().ok_or("the endpoint has no port")?;
    let authority = url.port().map(|p| format!("{host}:{p}")).unwrap_or_else(|| host.clone());
    let path = match url.query() {
        Some(query) => format!("{}?{query}", url.path()),
        None => url.path().to_string(),
    };
    let mut request = hyper::Request::builder().method(push.method).uri(path).header("host", authority);
    for (name, value) in &push.headers {
        request = request.header(*name, value);
    }
    let request = request.body(Full::new(Bytes::from(push.body.unwrap_or_default()))).map_err(|e| e.to_string())?;
    let bare = host.trim_start_matches('[').trim_end_matches(']').to_string();
    match url.scheme() {
        "http" => exchange(TcpStream::connect((bare.as_str(), port)).await.map_err(|e| e.to_string())?, request).await,
        "https" => {
            let name = ServerName::try_from(bare.clone()).map_err(|e| e.to_string())?;
            let tcp = TcpStream::connect((bare.as_str(), port)).await.map_err(|e| e.to_string())?;
            exchange(tls()?.connect(name, tcp).await.map_err(|e| e.to_string())?, request).await
        }
        other => Err(format!("protocol not supported: {other}:")),
    }
}

impl PushTransport for HttpTransport {
    fn send(&self, request: PushRequest) -> SendFuture {
        Box::pin(async move { tokio::time::timeout(SEND_TIMEOUT, send(request)).await.map_err(|_| "The operation timed out.".to_string())? })
    }
}
