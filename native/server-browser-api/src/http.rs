//! The two outgoing requests of the routes besides the framing probe: a resource
//! of a page a Mac pane hosts, and the POST to the vision provider.

use std::sync::{Arc, LazyLock};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::header::{CONTENT_TYPE, LOCATION, REFERER};
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::client::legacy::{connect::HttpConnector, Client};
use hyper_util::rt::TokioExecutor;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, SignatureScheme};
use url::Url;

use crate::engine::{Resource, Result};
use crate::loopback::loopback_port_of;

/// A page resource or a vision answer is far smaller; the answer is held in memory.
const MAX_BODY: usize = 64 * 1024 * 1024;

type Http = Client<HttpsConnector<HttpConnector>, Full<Bytes>>;

/// TCP under the TLS layer, giving up on a silent address (MP-DIAL-01).
fn tcp() -> HttpConnector {
    let mut http = HttpConnector::new();
    // TLS is the layer above: `https` URLs must get through this one.
    http.enforce_http(false);
    http.set_connect_timeout(Some(crate::connect_ceiling::CONNECT_CEILING));
    http
}

fn client(tls: ClientConfig) -> Http {
    let https = HttpsConnectorBuilder::new().with_tls_config(tls).https_or_http().enable_http1().wrap_connector(tcp());
    Client::builder(TokioExecutor::new()).build(https)
}

#[allow(deprecated)]
fn provider() -> Arc<CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

#[allow(deprecated)]
static VERIFIED: LazyLock<Http> = LazyLock::new(|| {
    let https = HttpsConnectorBuilder::new()
        .with_provider_and_webpki_roots(rustls::crypto::ring::default_provider())
        .expect("ring speaks the default protocol versions")
        .https_or_http()
        .enable_http1()
        .wrap_connector(tcp());
    Client::builder(TokioExecutor::new()).build(https)
});

/// For a loopback dev server on a self-signed certificate, and for nothing else:
/// the Mac's pane already accepted it.
static ANY_CERTIFICATE: LazyLock<Http> = LazyLock::new(|| {
    let tls = ClientConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .expect("ring speaks the default protocol versions")
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(AnyCertificate(provider())))
        .with_no_client_auth();
    client(tls)
});

#[derive(Debug)]
struct AnyCertificate(Arc<CryptoProvider>);

impl ServerCertVerifier for AnyCertificate {
    fn verify_server_cert(&self, _: &CertificateDer<'_>, _: &[CertificateDer<'_>], _: &ServerName<'_>, _: &[u8], _: UnixTime) -> std::result::Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }
    fn verify_tls13_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

async fn collect(response: hyper::Response<hyper::body::Incoming>) -> Result<Resource> {
    let status = response.status().as_u16();
    let content_type = response.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("application/octet-stream").to_string();
    let body = Limited::new(response.into_body(), MAX_BODY).collect().await.map_err(|e| e.to_string())?.to_bytes().to_vec();
    Ok(Resource { status, content_type, body })
}

/// `fetch(target, { headers: { referer } })` within 15 s, redirects followed.
///
/// SECURITY (as in Bun): the guard on the target is "a host only this machine
/// reaches", and a redirect may lead anywhere the server can reach. The route is
/// behind the context's resource token. Unlike Bun, the certificate is skipped
/// per hop, only for a hop that is itself loopback.
pub(crate) async fn get_resource(target: &str, referer: Option<&str>) -> Result<Resource> {
    let work = async {
        let mut url = Url::parse(target).map_err(|e| e.to_string())?;
        for _ in 0..=20 {
            let mut request = hyper::Request::get(url.as_str());
            if let Some(referer) = referer {
                request = request.header(REFERER, referer);
            }
            let request = request.body(Full::default()).map_err(|e| e.to_string())?;
            let http = if loopback_port_of(url.as_str()).is_some() { &ANY_CERTIFICATE } else { &VERIFIED };
            let response = http.request(request).await.map_err(|e| e.to_string())?;
            if response.status().is_redirection() {
                if let Some(next) = response.headers().get(LOCATION).and_then(|v| v.to_str().ok()) {
                    url = url.join(next).map_err(|e| e.to_string())?;
                    if !matches!(url.scheme(), "http" | "https") {
                        return Err(format!("redirected to a {} URL", url.scheme()));
                    }
                    continue;
                }
            }
            return collect(response).await;
        }
        Err("too many redirects".to_string())
    };
    tokio::time::timeout(Duration::from_secs(15), work).await.unwrap_or_else(|_| Err("The operation timed out.".into()))
}

/// A POST with a verified certificate and a deadline; the answer as status and text.
pub async fn post(url: &str, headers: &[(&str, &str)], body: &str, timeout: Duration) -> Result<(u16, String)> {
    let mut request = hyper::Request::post(url);
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let request = request.body(Full::new(Bytes::from(body.to_owned()))).map_err(|e| e.to_string())?;
    let work = async {
        let response = VERIFIED.request(request).await.map_err(|e| e.to_string())?;
        let answer = collect(response).await?;
        Ok((answer.status, String::from_utf8_lossy(&answer.body).into_owned()))
    };
    tokio::time::timeout(timeout, work).await.unwrap_or_else(|_| Err("The operation timed out.".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn a_resource_is_fetched_with_its_referer_through_a_redirect() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let mut heads = Vec::new();
            for answer in ["302 Found\r\nlocation: /b\r\ncontent-length: 0", "404 Not Found\r\ncontent-type: image/png\r\ncontent-length: 2"] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut head = vec![0; 2048];
                let n = socket.read(&mut head).await.unwrap();
                heads.push(String::from_utf8_lossy(&head[..n]).into_owned());
                let body = if answer.starts_with("404") { "ok" } else { "" };
                socket.write_all(format!("HTTP/1.1 {answer}\r\nconnection: close\r\n\r\n{body}").as_bytes()).await.unwrap();
            }
            heads
        });
        let found = get_resource(&format!("http://127.0.0.1:{port}/a"), Some("http://localhost/page")).await.unwrap();
        assert_eq!((found.status, found.content_type.as_str(), found.body.as_slice()), (404, "image/png", &b"ok"[..]));
        let heads = server.await.unwrap();
        assert!(heads[1].starts_with("GET /b ") && heads[1].contains("referer: http://localhost/page"));
    }
}
