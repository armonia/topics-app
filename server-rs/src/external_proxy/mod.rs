//! Proxy for Claude Code sessions opened OUTSIDE Topics (the Claude desktop
//! app), so the engine of accounts sees them. The app is relaunched with
//! `HTTPS_PROXY` and `NODE_EXTRA_CA_CERTS` and its traffic lands here.
//!
//! It exists only when `TOPICS_EXTERNAL_PROXY_PORT` is set, on 127.0.0.1.
//! `CONNECT` to another host is a byte tunnel, never toward this machine or a
//! private network. `CONNECT api.anthropic.com:443` is terminated with the local
//! CA, only when the system trusts it (else it is a tunnel like the others).
//! A plain `http://` request is relayed once per connection, loopback allowed.

mod ca;
mod forward;
pub mod targets;

use std::io::Cursor;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, PrivateKeyDer};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::TlsAcceptor;

pub const INTERCEPTED_HOST: &str = "api.anthropic.com";
const HEAD_LIMIT: usize = 16 * 1024;
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone)]
pub struct Options {
    /// 0 is an ephemeral port (tests).
    pub port: u16,
    /// Where the Messages calls go, read at every request.
    pub messages_url: Arc<dyn Fn() -> String + Send + Sync>,
    /// Where everything else, and the fail-open, goes.
    pub upstream_base: String,
    pub silence: Duration,
    pub health: Duration,
    pub max_body_bytes: usize,
    /// Never in production: the fake servers of the tests live on the loopback.
    pub allow_local_targets: bool,
}

impl Options {
    pub fn production(port: u16) -> Self {
        Self {
            port,
            messages_url: Arc::new(topics_server_native_agent::access::anthropic_messages_url),
            upstream_base: format!("https://{INTERCEPTED_HOST}"),
            silence: Duration::from_secs(2),
            health: Duration::from_secs(5),
            max_body_bytes: 50 * 1024 * 1024,
            allow_local_targets: false,
        }
    }
}

#[derive(Clone)]
struct Proxy {
    options: Arc<Options>,
    client: reqwest::Client,
    tls: Option<TlsAcceptor>,
}

fn log(line: &str) {
    println!("[ExternalProxy] {line}");
}

fn acceptor(leaf: &ca::Leaf) -> Result<TlsAcceptor, String> {
    let chain = CertificateDer::pem_file_iter(&leaf.certificate).and_then(Iterator::collect).map_err(|e| e.to_string())?;
    let key = PrivateKeyDer::from_pem_file(&leaf.key).map_err(|e| e.to_string())?;
    let mut config = rustls::ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .and_then(|b| b.with_no_client_auth().with_single_cert(chain, key))
        .map_err(|e| e.to_string())?;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(TlsAcceptor::from(Arc::new(config)))
}

/// On macOS `security verify-cert` says whether the keychains trust the exact
/// certificate; elsewhere the extra-CA variable is enough.
pub async fn system_ca_trusted(certificate: PathBuf) -> bool {
    if !cfg!(target_os = "macos") {
        return true;
    }
    let mut command = tokio::process::Command::new("/usr/bin/security");
    command.arg("verify-cert").arg("-c").arg(certificate).args(["-p", "ssl"]).kill_on_drop(true);
    matches!(tokio::time::timeout(CONNECT_TIMEOUT, command.output()).await, Ok(Ok(done)) if done.status.success())
}

/// A listening proxy. Dropping it (or the task that serves it) removes its state file.
pub struct Running {
    pub port: u16,
    pub intercepting: bool,
    state: PathBuf,
    accept: tokio::task::JoinHandle<()>,
}

impl Drop for Running {
    fn drop(&mut self) {
        self.accept.abort();
        let _ = std::fs::remove_file(&self.state);
    }
}

/// CA in `home`, listener, then `<home>/external-proxy.json`, which is what
/// whoever relaunches the app reads. A CA that cannot be built or is not trusted
/// does not stop it: it only tunnels, and the app keeps its network.
pub async fn start<T, F>(home: &Path, options: Options, trusted: T) -> Result<Running, String>
where
    T: FnOnce(PathBuf) -> F,
    F: std::future::Future<Output = bool>,
{
    let dir = home.join("external-proxy-ca");
    let built = tokio::task::spawn_blocking(move || ca::ensure_leaf(&dir)).await.map_err(|e| e.to_string())?;
    let (mut ca_path, mut ca_trusted, mut tls) = (None, false, None);
    match built {
        Ok(leaf) => {
            ca_path = Some(leaf.ca_certificate.clone());
            ca_trusted = trusted(leaf.ca_certificate.clone()).await;
            if !ca_trusted {
                log("ca-untrusted-tunnel-only");
            } else {
                match acceptor(&leaf) {
                    Ok(found) => tls = Some(found),
                    Err(error) => log(&format!("ca-failed-tunnel-only reason={error}")),
                }
            }
        }
        Err(error) => log(&format!("ca-failed-tunnel-only reason={error}")),
    }
    // The previous process may still hold the port for a moment (a restart).
    let mut retries = 20;
    let listener = loop {
        match TcpListener::bind(("127.0.0.1", options.port)).await {
            Ok(listener) => break listener,
            Err(error) if error.kind() == std::io::ErrorKind::AddrInUse && retries > 0 => retries -= 1,
            Err(error) => return Err(error.to_string()),
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    };
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let client = crate::outbound_client::client_builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .http1_only()
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .build()
        .map_err(|e| e.to_string())?;
    let intercepting = tls.is_some();
    let proxy = Proxy { options: Arc::new(options), client, tls };
    let accept = tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    tokio::spawn(serve(proxy.clone(), stream));
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
            }
        }
    });
    let state = home.join("external-proxy.json");
    let running = Running { port, intercepting, state: state.clone(), accept };
    let written = serde_json::json!({
        "host": "127.0.0.1",
        "port": port,
        "caCertificatePath": ca_path,
        "intercepting": intercepting,
        "caTrusted": ca_trusted,
        "pid": std::process::id(),
        "startedAt": topics_server_core::js::iso_time(topics_server_core::js::now_ms()),
    });
    let temporary = state.with_extension(format!("json.{}.tmp", std::process::id()));
    std::fs::write(&temporary, format!("{written:#}\n")).and_then(|()| std::fs::rename(&temporary, &state)).map_err(|e| e.to_string())?;
    Ok(running)
}

/// The server's own start: nothing without the port in the environment, and a
/// proxy that does not start never takes the server down with it.
pub fn boot(home: PathBuf) -> Option<tokio::task::JoinHandle<()>> {
    let port: u16 = std::env::var("TOPICS_EXTERNAL_PROXY_PORT").ok()?.parse().ok().filter(|p| *p > 0)?;
    Some(tokio::spawn(async move {
        match start(&home, Options::production(port), system_ca_trusted).await {
            Ok(running) => {
                let how = if running.intercepting { "api.anthropic.com terminated with the local CA" } else { "tunnel only" };
                log(&format!("listening on 127.0.0.1:{} ({how})", running.port));
                // Held until the shutdown aborts this task.
                let _running = running;
                std::future::pending::<()>().await;
            }
            Err(error) => eprintln!("[ExternalProxy] not started: {error}"),
        }
    }))
}

/// `host:port` or `[v6]:port`.
fn authority(text: &str) -> Option<(String, u16)> {
    let (host, port) = text.rsplit_once(':')?;
    let host = match host.strip_prefix('[') {
        Some(inner) => inner.strip_suffix(']')?,
        None if host.contains(':') => return None,
        None => host,
    };
    let port = port.parse().ok().filter(|p| *p > 0)?;
    (!host.is_empty()).then(|| (host.to_ascii_lowercase(), port))
}

async fn say(client: &mut TcpStream, status: &str, body: &str) {
    let text = format!("HTTP/1.1 {status}\r\ncontent-type: text/plain\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
    let _ = client.write_all(text.as_bytes()).await;
    let _ = client.shutdown().await;
}

async fn serve(proxy: Proxy, mut client: TcpStream) {
    let _ = client.set_nodelay(true);
    let mut bytes = Vec::new();
    let read = async {
        let mut chunk = [0u8; 4096];
        loop {
            if let Some(at) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                return Some(at + 4);
            }
            let n = client.read(&mut chunk).await.ok().filter(|n| *n > 0)?;
            bytes.extend_from_slice(&chunk[..n]);
            if bytes.len() > HEAD_LIMIT {
                return None;
            }
        }
    };
    let Ok(Some(end)) = tokio::time::timeout(HEAD_TIMEOUT, read).await else { return };
    let rest = bytes.split_off(end);
    let head = String::from_utf8_lossy(&bytes).into_owned();
    let mut lines = head.trim_end().split("\r\n");
    let mut first = lines.next().unwrap_or_default().split(' ');
    let (method, target) = (first.next().unwrap_or_default(), first.next().unwrap_or_default());
    if method == "CONNECT" {
        connect(proxy, client, target, rest).await;
    } else if target.to_ascii_lowercase().starts_with("http://") {
        plain(proxy, client, method, target, lines.collect(), rest).await;
    } else if method == "GET" && target == "/health" {
        say(&mut client, "200 OK", "ok\n").await;
    } else {
        say(&mut client, "501 Not Implemented", "external-proxy: only CONNECT and absolute http:// requests\n").await;
    }
}

async fn refuse(client: &mut TcpStream, host: &str, port: u16) {
    log(&format!("connect-refused host={host} port={port}"));
    say(client, "403 Forbidden", "external-proxy: this machine and private networks are not tunnelled\n").await;
}

async fn dial(addresses: &[SocketAddr]) -> Option<TcpStream> {
    let stream = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(addresses)).await.ok()?.ok()?;
    let _ = stream.set_nodelay(true);
    Some(stream)
}

/// The checked connection to `host`, or the answer the client already got.
async fn open(proxy: &Proxy, client: &mut TcpStream, host: &str, port: u16, loopback_too: bool) -> Option<TcpStream> {
    let allow = proxy.options.allow_local_targets || loopback_too;
    match targets::resolve(host, port, allow).await {
        Ok(None) => refuse(client, host, port).await,
        Ok(Some(addresses)) => match dial(&addresses).await {
            Some(upstream) => return Some(upstream),
            None => say(client, "502 Bad Gateway", "").await,
        },
        Err(_) => say(client, "502 Bad Gateway", "").await,
    }
    None
}

async fn connect(proxy: Proxy, mut client: TcpStream, target: &str, rest: Vec<u8>) {
    let Some((host, port)) = authority(target) else { return say(&mut client, "400 Bad Request", "").await };
    const ESTABLISHED: &[u8] = b"HTTP/1.1 200 Connection Established\r\n\r\n";
    if let Some(tls) = proxy.tls.clone().filter(|_| host == INTERCEPTED_HOST && port == 443) {
        if client.write_all(ESTABLISHED).await.is_err() {
            return;
        }
        let (reading, writing) = client.into_split();
        let io = tokio::io::join(Cursor::new(rest).chain(reading), writing);
        let Ok(Ok(stream)) = tokio::time::timeout(HEAD_TIMEOUT, tls.accept(io)).await else { return };
        let service = hyper::service::service_fn(move |request| forward::handle(proxy.clone(), request));
        let _ = hyper::server::conn::http1::Builder::new()
            .serve_connection(hyper_util::rt::TokioIo::new(stream), service)
            .with_upgrades()
            .await;
        return;
    }
    let Some(mut upstream) = open(&proxy, &mut client, &host, port, false).await else { return };
    if client.write_all(ESTABLISHED).await.is_err() || upstream.write_all(&rest).await.is_err() {
        return;
    }
    let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
}

/// `GET http://host:port/path`: one request per connection, origin-form, the
/// proxy headers dropped. Loopback is allowed HERE and only here (the MCP
/// gateway of this machine is one, and the caller could connect directly).
async fn plain(proxy: Proxy, mut client: TcpStream, method: &str, target: &str, lines: Vec<&str>, rest: Vec<u8>) {
    let Ok(url) = url::Url::parse(target) else { return say(&mut client, "400 Bad Request", "").await };
    let host = url.host_str().unwrap_or_default().trim_start_matches('[').trim_end_matches(']').to_string();
    let port = url.port().unwrap_or(80);
    let Some(mut upstream) = open(&proxy, &mut client, &host, port, targets::is_loopback_host(&host)).await else { return };
    let query = url.query().map(|q| format!("?{q}")).unwrap_or_default();
    let mut head = format!("{method} {}{query} HTTP/1.1\r\n", url.path());
    for line in lines {
        let name = line.split(':').next().unwrap_or_default().to_ascii_lowercase();
        if !matches!(name.as_str(), "proxy-connection" | "proxy-authorization" | "connection") {
            head.push_str(line);
            head.push_str("\r\n");
        }
    }
    head.push_str("connection: close\r\n\r\n");
    if upstream.write_all(head.as_bytes()).await.is_err() || upstream.write_all(&rest).await.is_err() {
        return;
    }
    let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
}
