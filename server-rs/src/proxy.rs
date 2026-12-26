//! Forwarding to Bun. Nothing is buffered: bodies travel frame by frame (SSE),
//! and after a `101` the two sockets are joined byte for byte, so WebSocket
//! frames and their compression stay between the client and Bun.

use std::time::Duration;

use axum::body::Body;
use hyper::header::{HeaderName, HeaderValue, CONNECTION, EXPECT, UPGRADE};
use hyper::{Request, Response, StatusCode, Uri, Version};
use hyper_util::client::legacy::{connect::HttpConnector, Client};
use hyper_util::rt::{TokioExecutor, TokioIo};

use crate::channel::{self, Caller};
use crate::gate::Verdict;

pub struct Proxy {
    client: Client<HttpConnector, Body>,
    authority: String,
    secret: HeaderValue,
}

impl Proxy {
    pub fn new(port: u16, secret: String) -> Self {
        let mut connector = HttpConnector::new();
        connector.set_nodelay(true);
        let client = Client::builder(TokioExecutor::new())
            // Shorter than Bun's idle timeout, so a pooled socket is never one Bun is closing.
            .pool_idle_timeout(Duration::from_secs(30))
            .pool_timer(hyper_util::rt::TokioTimer::new())
            // A request without `Host` reaches Bun without one.
            .set_host(false)
            .build(connector);
        let mut secret = HeaderValue::from_str(&secret).expect("the secret is hex");
        secret.set_sensitive(true);
        Self { client, authority: format!("127.0.0.1:{port}"), secret }
    }

    /// Where Bun listens and the secret it believes, for a slice that keeps its own link to it.
    pub fn channel(&self) -> (u16, &str) {
        let port = self.authority.rsplit(':').next().and_then(|port| port.parse().ok()).unwrap_or(0);
        (port, self.secret.to_str().unwrap_or_default())
    }

    pub async fn forward(&self, mut req: Request<Body>, caller: Caller) -> Response<Body> {
        let path = req.uri().path_and_query().map(|p| p.as_str()).unwrap_or("/");
        let uri = match Uri::builder().scheme("http").authority(self.authority.as_str()).path_and_query(path).build() {
            Ok(uri) => uri,
            Err(_) => return plain(StatusCode::BAD_REQUEST, "Bad Request"),
        };
        *req.uri_mut() = uri;
        *req.version_mut() = Version::HTTP_11;

        let upgrade = req.headers().contains_key(UPGRADE).then(|| hyper::upgrade::on(&mut req));
        strip_hop_by_hop(req.headers_mut(), upgrade.is_some());
        // The `100 Continue` was already answered on the public side.
        req.headers_mut().remove(EXPECT);
        channel::stamp(req.headers_mut(), caller, &self.secret);
        // After the stamp, which drops whatever the client sent under the prefix.
        if let Some(Verdict(verdict)) = req.extensions().get().cloned() {
            req.headers_mut().insert(HeaderName::from_static(channel::GATE), verdict);
        }

        let mut res = match self.client.request(req).await {
            Ok(res) => res,
            Err(error) => {
                eprintln!("[front] upstream: {error}");
                return plain(StatusCode::BAD_GATEWAY, "Bad Gateway");
            }
        };

        if res.status() == StatusCode::SWITCHING_PROTOCOLS {
            let Some(client_side) = upgrade else {
                return plain(StatusCode::BAD_GATEWAY, "Bad Gateway");
            };
            let bun_side = hyper::upgrade::on(&mut res);
            tokio::spawn(async move {
                let (Ok(client), Ok(bun)) = tokio::join!(client_side, bun_side) else { return };
                // Either side closing ends both: that is how Bun learns of a gone client.
                let _ = tokio::io::copy_bidirectional(&mut TokioIo::new(client), &mut TokioIo::new(bun)).await;
            });
        } else {
            strip_hop_by_hop(res.headers_mut(), false);
        }
        res.map(Body::new)
    }
}

/// The connection headers belong to one hop; each side of the front writes its own.
fn strip_hop_by_hop(headers: &mut hyper::HeaderMap, upgrading: bool) {
    if upgrading {
        return;
    }
    let named: Vec<String> = headers
        .get_all(CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(|v| v.trim().to_ascii_lowercase())
        .collect();
    for name in named {
        // `Connection: x-topics-front` must not be able to drop what we add later.
        headers.remove(name.as_str());
    }
    for name in ["connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"] {
        headers.remove(name);
    }
}

pub fn plain(status: StatusCode, text: &'static str) -> Response<Body> {
    let mut res = Response::new(Body::from(text));
    *res.status_mut() = status;
    res.headers_mut().insert(hyper::header::CONTENT_TYPE, HeaderValue::from_static("text/plain;charset=utf-8"));
    res
}
