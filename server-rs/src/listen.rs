//! The public listeners: the main port and the two tunnel ports, TLS included.

use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::Router;
use hyper::body::Incoming;
use hyper::header::{HeaderValue, COOKIE};
use hyper::service::service_fn;
use hyper::Request;
use hyper_util::rt::{TokioIo, TokioTimer};
use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, PrivateKeyDer};
use socket2::{Domain, Protocol, Socket, Type};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpListener;
use tokio_rustls::TlsAcceptor;
use tower::ServiceExt;

use crate::channel::{Caller, Via};
use crate::config::Config;
use crate::upstream::Upstream;
use crate::{slices, App, Error};

struct Door {
    listener: TcpListener,
    via: Via,
    tls: Option<TlsAcceptor>,
}

pub struct Listeners {
    /// The port of the main listener, the one actually bound.
    pub port: u16,
    doors: Vec<Door>,
}

fn acceptor(config: &Config) -> Result<Option<TlsAcceptor>, Error> {
    let Some((cert, key)) = &config.tls else { return Ok(None) };
    let chain = CertificateDer::pem_file_iter(cert)?.collect::<Result<Vec<_>, _>>()?;
    let key = PrivateKeyDer::from_pem_file(key)?;
    // `ring` builds on every system with a C compiler alone; aws-lc wants cmake and NASM on Windows.
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut tls = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(chain, key)?;
    tls.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Some(TlsAcceptor::from(Arc::new(tls))))
}

fn listen_on(addr: SocketAddr) -> std::io::Result<TcpListener> {
    let socket = Socket::new(Domain::for_address(addr), Type::STREAM, Some(Protocol::TCP))?;
    // `::` owns the IPv4 family too, on every system.
    if addr.ip() == IpAddr::V6(Ipv6Addr::UNSPECIFIED) {
        socket.set_only_v6(false)?;
    }
    // Rebinding over TIME_WAIT. On Windows the same option would let a second server steal the port.
    #[cfg(unix)]
    socket.set_reuse_address(true)?;
    socket.set_nonblocking(true)?;
    socket.bind(&addr.into())?;
    socket.listen(1024)?;
    TcpListener::from_std(socket.into())
}

/// The front just before us may still be on its way out: a taken port is retried for a moment.
async fn listen_patiently(addr: SocketAddr) -> Result<TcpListener, Error> {
    for _ in 0..20 {
        match listen_on(addr) {
            Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => tokio::time::sleep(Duration::from_millis(100)).await,
            other => return other.map_err(|e| format!("cannot listen on {addr}: {e}").into()),
        }
    }
    listen_on(addr).map_err(|e| match e.kind() {
        std::io::ErrorKind::AddrInUse => Box::new(PortInUse { port: addr.port(), message: format!("cannot listen on {addr}: {e}") }) as Error,
        _ => format!("cannot listen on {addr}: {e}").into(),
    })
}

/// A port somebody else still holds after the retries.
#[derive(Debug)]
pub struct PortInUse {
    pub port: u16,
    message: String,
}

impl std::fmt::Display for PortInUse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for PortInUse {}

pub async fn bind(config: &Config) -> Result<Listeners, Error> {
    let tls = acceptor(config)?;
    let host: IpAddr = match config.host.as_str() {
        "localhost" => Ipv4Addr::LOCALHOST.into(),
        other => other.parse().map_err(|_| format!("SERVER_HOST is not an address: {other}"))?,
    };
    let main = listen_patiently(SocketAddr::new(host, config.port)).await?;
    let port = main.local_addr()?.port();
    let mut doors = vec![Door { listener: main, via: Via::Main, tls: tls.clone() }];
    // Tunnel ports are loopback only; what enters there is never "this computer".
    for (tunnel, tls) in [(config.tunnel_port, tls), (config.tunnel_http_port, None)] {
        if let Some(tunnel) = tunnel {
            let listener = listen_patiently(SocketAddr::new(Ipv4Addr::LOCALHOST.into(), tunnel)).await?;
            doors.push(Door { listener, via: Via::Tunnel, tls });
        }
    }
    Ok(Listeners { port, doors })
}

pub async fn serve(listeners: Listeners, app: Arc<App>, upstream: Upstream) -> Result<(), Error> {
    let router = slices::router(app.clone());
    let scheme = if app.config.tls.is_some() { "https" } else { "http" };
    eprintln!("[front] listening on {scheme}://{}:{} (Bun behind on 127.0.0.1:{})", app.config.host, listeners.port, upstream.port);
    let port = listeners.port;
    accept_all(listeners, router);
    // Whoever started us waits for this line.
    if app.config.upstream_port.is_some() {
        println!("ready {port}");
        let _ = std::io::stdout().flush();
    }
    upstream.supervise().await
}

/// Accepts on every listener. Aborting the tasks closes the listeners.
pub fn accept_all(listeners: Listeners, router: Router) -> Vec<tokio::task::JoinHandle<()>> {
    listeners.doors.into_iter().map(|door| tokio::spawn(accept(door, router.clone()))).collect()
}

async fn accept(door: Door, router: Router) {
    loop {
        let (stream, addr) = match door.listener.accept().await {
            Ok(accepted) => accepted,
            Err(error) => {
                // Out of descriptors, or a connection reset in the queue: neither ends the server.
                eprintln!("[front] accept: {error}");
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        let _ = stream.set_nodelay(true);
        let caller = Caller { addr, via: door.via, tls: door.tls.is_some() };
        let router = router.clone();
        let tls = door.tls.clone();
        tokio::spawn(async move {
            match tls {
                Some(tls) => {
                    let handshake = tokio::time::timeout(Duration::from_secs(20), tls.accept(stream));
                    if let Ok(Ok(stream)) = handshake.await {
                        connection(stream, caller, router).await;
                    }
                }
                None => connection(stream, caller, router).await,
            }
        });
    }
}

/// Bun reads a repeated `Cookie` header joined with `; `. Here it is joined at
/// the door, so that no route reads the first one alone.
fn one_cookie_header(headers: &mut hyper::HeaderMap) {
    if headers.get_all(COOKIE).iter().nth(1).is_none() {
        return;
    }
    let joined = headers.get_all(COOKIE).iter().map(HeaderValue::as_bytes).collect::<Vec<_>>().join(&b"; "[..]);
    // Parts that were header values make a header value.
    if let Ok(joined) = HeaderValue::from_bytes(&joined) {
        headers.insert(COOKIE, joined);
    }
}

async fn connection<S>(stream: S, caller: Caller, router: Router)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let service = service_fn(move |req: Request<Incoming>| {
        let mut req = req.map(Body::new);
        one_cookie_header(req.headers_mut());
        req.extensions_mut().insert(ConnectInfo(caller));
        router.clone().oneshot(req)
    });
    let _ = hyper::server::conn::http1::Builder::new()
        .timer(TokioTimer::new())
        // Bun's own idle limit.
        .header_read_timeout(Duration::from_secs(255))
        .serve_connection(TokioIo::new(stream), service)
        .with_upgrades()
        .await;
}

#[cfg(test)]
mod cookie_tests {
    use super::*;

    #[test]
    fn a_repeated_cookie_header_is_read_whole() {
        let mut headers = hyper::HeaderMap::new();
        headers.append(COOKIE, HeaderValue::from_static("a=1"));
        headers.append(COOKIE, HeaderValue::from_static("topics_device=t"));
        one_cookie_header(&mut headers);
        assert_eq!(headers.get_all(COOKIE).iter().collect::<Vec<_>>(), ["a=1; topics_device=t"]);
    }
}
