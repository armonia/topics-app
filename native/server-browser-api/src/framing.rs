//! `server/browser-framing.ts`: can this URL be shown in an `<iframe>`?

use std::collections::HashMap;
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::pin::Pin;
use std::sync::Mutex;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use bytes::Bytes;
use http_body_util::Empty;
use hyper::header::{HeaderMap, CONTENT_SECURITY_POLICY, LOCATION, USER_AGENT, X_FRAME_OPTIONS};
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::client::legacy::connect::dns::Name;
use hyper_util::client::legacy::{connect::HttpConnector, Client};
use hyper_util::rt::TokioExecutor;
use url::{Host, Url};

const TTL: Duration = Duration::from_secs(5 * 60);
const TIMEOUT: Duration = Duration::from_secs(3);
const PROBE_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36";

/// Repeated headers joined as `Headers.get` joins them.
fn joined(headers: &HeaderMap, name: hyper::header::HeaderName) -> Option<String> {
    let values: Vec<String> = headers.get_all(name).iter().map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned()).collect();
    (!values.is_empty()).then(|| values.join(", "))
}

pub fn is_framable(headers: &HeaderMap) -> bool {
    if let Some(xfo) = joined(headers, X_FRAME_OPTIONS) {
        let v = xfo.to_lowercase();
        if ["deny", "sameorigin", "allow-from"].iter().any(|word| v.contains(word)) {
            return false;
        }
    }
    if let Some(csp) = joined(headers, CONTENT_SECURITY_POLICY) {
        let lower = csp.to_ascii_lowercase();
        if let Some(at) = lower.find("frame-ancestors") {
            let value = lower[at + "frame-ancestors".len()..].split(';').next().unwrap_or("").trim().to_string();
            if value.is_empty() || value.contains("'none'") || !value.contains('*') {
                return false;
            }
        }
    }
    true
}

fn private_v4(ip: Ipv4Addr) -> bool {
    let n = u32::from(ip);
    [
        ([0, 0, 0, 0], 8),
        ([10, 0, 0, 0], 8),
        ([100, 64, 0, 0], 10),
        ([127, 0, 0, 0], 8),
        ([169, 254, 0, 0], 16),
        ([172, 16, 0, 0], 12),
        ([192, 0, 0, 0], 24),
        ([192, 168, 0, 0], 16),
        ([198, 18, 0, 0], 15),
        ([224, 0, 0, 0], 4),
        ([240, 0, 0, 0], 4),
    ]
    .iter()
    .any(|(base, bits)| {
        let mask = u32::MAX << (32 - bits);
        n & mask == u32::from(Ipv4Addr::from(*base)) & mask
    })
}

fn private_v6(ip: Ipv6Addr) -> bool {
    if ip.is_unspecified() || ip.is_loopback() {
        return true;
    }
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return private_v4(mapped);
    }
    let first = ip.segments()[0];
    first & 0xfe00 == 0xfc00 || first & 0xffc0 == 0xfe80
}

/// Loopback, private, link-local, reserved: not a safe target for a server fetch.
pub fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => private_v4(ip),
        IpAddr::V6(ip) => private_v6(ip),
    }
}

async fn is_safe_public_url(url: &Url) -> bool {
    if url.scheme() != "http" && url.scheme() != "https" {
        return false;
    }
    let Some(host) = url.host() else { return false };
    match host {
        Host::Ipv4(ip) => !private_v4(ip),
        Host::Ipv6(ip) => !private_v6(ip),
        Host::Domain(name) => {
            let lower = name.to_lowercase();
            if lower == "localhost" || lower.ends_with(".local") || lower.ends_with(".internal") {
                return false;
            }
            let Ok(addresses) = tokio::net::lookup_host((name, 0)).await else { return false };
            let addresses: Vec<_> = addresses.collect();
            !addresses.is_empty() && addresses.iter().all(|a| !is_private_ip(a.ip()))
        }
    }
}

/// The resolver the probe connects through. The guard above resolves a name
/// once and the connection resolves it again: what is connected to is checked
/// here, so a name that changes its answer in between reaches nothing inside.
#[derive(Clone)]
struct PublicOnly;

impl tower_service::Service<Name> for PublicOnly {
    type Response = std::vec::IntoIter<SocketAddr>;
    type Error = std::io::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;

    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, name: Name) -> Self::Future {
        Box::pin(async move {
            let addresses: Vec<SocketAddr> = tokio::net::lookup_host((name.as_str(), 0)).await?.collect();
            if addresses.iter().any(|a| is_private_ip(a.ip())) {
                return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "private address"));
            }
            Ok(addresses.into_iter())
        })
    }
}

pub struct FramingProbe {
    client: Client<HttpsConnector<HttpConnector<PublicOnly>>, Empty<Bytes>>,
    cache: Mutex<HashMap<String, (bool, Instant)>>,
}

impl Default for FramingProbe {
    // The provider server-rs uses too; rustls prefers another one this build does not carry.
    #[allow(deprecated)]
    fn default() -> Self {
        let mut http = HttpConnector::new_with_resolver(PublicOnly);
        // TLS is the layer above: `https` URLs must get through this one.
        http.enforce_http(false);
        http.set_connect_timeout(Some(crate::connect_ceiling::CONNECT_CEILING));
        let https = HttpsConnectorBuilder::new()
            .with_provider_and_webpki_roots(rustls::crypto::ring::default_provider())
            .expect("ring speaks the default protocol versions").https_or_http().enable_http1().wrap_connector(http);
        Self { client: Client::builder(TokioExecutor::new()).build(https), cache: Mutex::default() }
    }
}

impl FramingProbe {
    pub async fn probe(&self, url: &str) -> bool {
        let lower = url.to_ascii_lowercase();
        if !lower.starts_with("http://") && !lower.starts_with("https://") {
            return false;
        }
        let now = Instant::now();
        if let Some((framable, at)) = self.cache.lock().unwrap_or_else(|p| p.into_inner()).get(url) {
            if now.duration_since(*at) < TTL {
                return *framable;
            }
        }
        // One deadline across every redirect.
        let framable = tokio::time::timeout(TIMEOUT, self.follow(url)).await.unwrap_or(false);
        self.cache.lock().unwrap_or_else(|p| p.into_inner()).insert(url.to_string(), (framable, now));
        framable
    }

    /// Redirects by hand: each hop passes the guard, or a public URL could bounce inside.
    async fn follow(&self, url: &str) -> bool {
        let Ok(mut current) = Url::parse(url) else { return false };
        for _ in 0..5 {
            if !is_safe_public_url(&current).await {
                return false;
            }
            let Ok(request) = hyper::Request::get(current.as_str()).header(USER_AGENT, PROBE_UA).body(Empty::<Bytes>::new()) else { return false };
            let Ok(response) = self.client.request(request).await else { return false };
            if !response.status().is_redirection() {
                return is_framable(response.headers());
            }
            let Some(location) = response.headers().get(LOCATION).and_then(|v| v.to_str().ok()) else { return false };
            let Ok(next) = current.join(location) else { return false };
            current = next;
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tower_service::Service;

    /// The connection resolves through `PublicOnly`: a name that answered a public address to the guard and an inside one here reaches nothing.
    #[tokio::test]
    async fn the_connection_refuses_a_name_that_resolves_inside() {
        let error = PublicOnly.call("localhost".parse().expect("a name")).await.expect_err("loopback");
        assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
    }
}
