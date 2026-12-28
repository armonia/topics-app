//! Proxy for Claude Code sessions opened OUTSIDE Topics (the Claude desktop
//! app). The port of `server/services/external-proxy.ts`.
//!
//! WHY. Those sessions talk straight to api.anthropic.com, so the account engine
//! never sees them. The bundled binary honours `HTTPS_PROXY` and
//! `NODE_EXTRA_CA_CERTS`: the app is relaunched with those two and its traffic
//! lands here.
//!
//! A dedicated listener on 127.0.0.1, only when `TOPICS_EXTERNAL_PROXY_PORT` is
//! set.
//!
//! - `CONNECT other-host:port`: byte tunnel, never opened. Never toward this
//!   machine or a private network (see `targets`).
//! - `GET http://host:port/path`: one plain request per connection. Loopback is
//!   allowed here, private ranges are not.
//! - `CONNECT api.anthropic.com:443`: tunnel into an INTERNAL loopback TLS server
//!   (`inner`): `POST /v1/messages[...]` goes to the engine of accounts,
//!   everything else to Anthropic as it is, WebSockets relayed (`websocket`).
//!
//! FAIL-OPEN. When the engine is down the request goes to Anthropic with the
//! app's own headers. Down means the connection fails before any response, or no
//! response headers within `silence` AND `/health` silent for another `health`.
//! A slow answer is not a failure.
//!
//! LOGS. Event, method, path without query and with UUIDs masked, status, ms.
//! Never bodies, headers or tokens.
//!
//! One difference from Bun: toward Anthropic the WebSocket relay waits on the
//! writer, so that direction is bounded too (Bun could not bound it).

pub mod ca;
mod inner;
pub mod targets;
mod websocket;

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering::Relaxed};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinSet;

use ca::INTERCEPTED_HOST;
use targets::{InterfaceAddresses, Resolve};

const HEAD_LIMIT_BYTES: usize = 16 * 1024;
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Largest request body accepted (a Messages call with images is the heavy case).
pub const MAX_BODY_BYTES: u64 = 50 * 1024 * 1024;

/// Where the Messages calls go; asked at every request, so a changed engine address is followed.
pub type MessagesUrl = Arc<dyn Fn() -> String + Send + Sync>;
pub type Log = Arc<dyn Fn(&str, &[(&str, String)]) + Send + Sync>;

pub struct Options {
    /// 0 picks one (tests).
    pub port: u16,
    /// The leaf for api.anthropic.com. Without it the proxy only tunnels.
    pub tls: Option<(Vec<u8>, Vec<u8>)>,
    pub messages_url: MessagesUrl,
    /// Where everything else, and the fail-open, goes.
    pub upstream_base: String,
    pub silence: Duration,
    pub health: Duration,
    pub max_body_bytes: u64,
    /// Always false in production: tests turn it on, their fakes live on 127.0.0.1.
    pub allow_local_targets: bool,
    pub interfaces: InterfaceAddresses,
    /// What one relay may hold for a client that reads too slowly; past it the connection closes (1013).
    pub relay_backlog_limit: usize,
    /// How long a close waits for that client to drain before the connection is cut.
    pub close_grace: Duration,
    pub log: Log,
}

impl Options {
    pub fn new(port: u16, messages_url: MessagesUrl) -> Self {
        Self {
            port,
            tls: None,
            messages_url,
            upstream_base: format!("https://{INTERCEPTED_HOST}"),
            silence: Duration::from_secs(2),
            // The engine's event loop stalls 2-4 s: a shorter probe would bypass the caps with it alive.
            health: Duration::from_secs(5),
            max_body_bytes: MAX_BODY_BYTES,
            allow_local_targets: false,
            interfaces: Arc::new(targets::current_interface_addresses),
            relay_backlog_limit: 64 * 1024 * 1024,
            close_grace: Duration::from_secs(15),
            log: Arc::new(|event, fields| {
                let fields: String = fields.iter().map(|(k, v)| format!(" {k}={v}")).collect();
                println!("[ExternalProxy] {event}{fields}");
            }),
        }
    }
}

#[derive(Default)]
pub struct Stats {
    pub connect: AtomicU64,
    pub tunnel: AtomicU64,
    pub plain: AtomicU64,
    pub intercepted: AtomicU64,
    pub via_engine: AtomicU64,
    pub fail_open: AtomicU64,
    pub direct: AtomicU64,
    pub websocket: AtomicU64,
    pub refused: AtomicU64,
}

impl Stats {
    fn json(&self, intercepting: bool) -> Value {
        json!({
            "status": "ok", "intercepting": intercepting,
            "connect": self.connect.load(Relaxed), "tunnel": self.tunnel.load(Relaxed), "plain": self.plain.load(Relaxed),
            "intercepted": self.intercepted.load(Relaxed), "viaEngine": self.via_engine.load(Relaxed), "failOpen": self.fail_open.load(Relaxed),
            "direct": self.direct.load(Relaxed), "websocket": self.websocket.load(Relaxed), "refused": self.refused.load(Relaxed),
        })
    }
}

struct Shared {
    options: Options,
    stats: Stats,
    /// The internal TLS listener, when there is a leaf.
    inner: Option<SocketAddr>,
    open_relays: AtomicUsize,
    client: reqwest::Client,
}

impl Shared {
    fn log(&self, event: &str, fields: &[(&str, String)]) {
        (self.options.log)(event, fields);
    }
}

/// A running proxy. Dropping it closes the listeners and every connection.
pub struct ExternalProxy {
    pub port: u16,
    pub intercepting: bool,
    shared: Arc<Shared>,
    _tasks: JoinSet<()>,
}

impl ExternalProxy {
    pub fn stats(&self) -> &Stats {
        &self.shared.stats
    }
}

pub async fn start(options: Options) -> std::io::Result<ExternalProxy> {
    let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().map_err(std::io::Error::other)?;
    let front = TcpListener::bind(("127.0.0.1", options.port)).await?;
    let port = front.local_addr()?.port();
    // The inner TLS server: only the front listener knows its random port.
    let acceptor = match &options.tls {
        Some((cert, key)) => Some(inner::acceptor(cert, key).map_err(std::io::Error::other)?),
        None => None,
    };
    let inner_listener = match &acceptor {
        Some(_) => Some(TcpListener::bind(("127.0.0.1", 0)).await?),
        None => None,
    };
    let inner = inner_listener.as_ref().map(TcpListener::local_addr).transpose()?;
    let shared = Arc::new(Shared { options, stats: Stats::default(), inner, open_relays: AtomicUsize::new(0), client });
    let mut tasks = JoinSet::new();
    if let (Some(listener), Some(acceptor)) = (inner_listener, acceptor) {
        tasks.spawn(inner::serve(shared.clone(), listener, acceptor));
    }
    let accepting = shared.clone();
    tasks.spawn(async move {
        let mut connections = JoinSet::new();
        loop {
            tokio::select! {
                accepted = front.accept() => match accepted {
                    Ok((stream, _)) => { connections.spawn(on_client(accepting.clone(), stream)); }
                    Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
                },
                Some(_) = connections.join_next() => {}
            }
        }
    });
    Ok(ExternalProxy { port, intercepting: inner.is_some(), shared, _tasks: tasks })
}

/// The head of the request and what came after it.
async fn read_head(client: &mut TcpStream) -> Option<(String, Vec<u8>)> {
    let mut buffered = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let n = client.read(&mut chunk).await.ok().filter(|n| *n > 0)?;
        buffered.extend_from_slice(&chunk[..n]);
        if let Some(end) = buffered.windows(4).position(|w| w == b"\r\n\r\n") {
            let rest = buffered.split_off(end + 4);
            buffered.truncate(end);
            // latin1: every byte is one char, so it goes back out as it came.
            return Some((buffered.iter().map(|&b| b as char).collect(), rest));
        }
        if buffered.len() > HEAD_LIMIT_BYTES {
            return None;
        }
    }
}

fn latin1(text: &str) -> Vec<u8> {
    text.chars().map(|c| c as u8).collect()
}

async fn answer(mut client: TcpStream, response: &str) {
    let _ = client.write_all(response.as_bytes()).await;
    let _ = client.shutdown().await;
}

async fn on_client(shared: Arc<Shared>, mut client: TcpStream) {
    let Ok(Some((head, rest))) = tokio::time::timeout(HEAD_TIMEOUT, read_head(&mut client)).await else { return };
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or_default().split(' ');
    let (method, target) = (first.next().unwrap_or_default(), first.next().unwrap_or_default());
    if method == "GET" && target == "/health" {
        let body = shared.stats.json(shared.inner.is_some()).to_string();
        answer(client, &format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n{body}")).await;
    } else if method == "CONNECT" {
        on_connect(shared, client, target, rest).await;
    } else if target.get(..7).is_some_and(|p| p.eq_ignore_ascii_case("http://")) {
        let lines: Vec<&str> = lines.collect();
        on_plain_http(shared, client, method, target, &lines, rest).await;
    } else {
        answer(client, "HTTP/1.1 501 Not Implemented\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\nexternal-proxy: only CONNECT and absolute http:// requests\n").await;
    }
}

async fn refuse(shared: &Shared, client: TcpStream, host: &str, port: u16) {
    shared.stats.refused.fetch_add(1, Relaxed);
    shared.log("connect-refused", &[("host", host.into()), ("port", port.to_string())]);
    answer(client, "HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\nexternal-proxy: this machine and private networks are not tunnelled\n").await;
}

/// Resolves and connects, to the checked answers only.
async fn dial(shared: &Shared, host: &str, port: u16, guarded: bool) -> Result<TcpStream, Resolve> {
    let attempt = async {
        let answers: Vec<SocketAddr> = tokio::net::lookup_host((host, port)).await.map_err(Resolve::Failed)?.collect();
        let answers = if guarded { targets::guard(answers, &shared.options.interfaces)? } else { answers };
        TcpStream::connect(answers.as_slice()).await.map_err(Resolve::Failed)
    };
    let stream = tokio::time::timeout(CONNECT_TIMEOUT, attempt).await.unwrap_or_else(|_| Err(Resolve::Failed(std::io::ErrorKind::TimedOut.into())))?;
    let _ = stream.set_nodelay(true);
    Ok(stream)
}

fn parse_authority(authority: &str) -> Option<(String, u16)> {
    let (host, port) = authority.rsplit_once(':')?;
    let host = match host.strip_prefix('[') {
        Some(bracketed) => bracketed.strip_suffix(']')?,
        None if host.contains(':') => return None,
        None => host,
    };
    let port = port.bytes().all(|b| b.is_ascii_digit()).then(|| port.parse::<u16>().ok()).flatten()?;
    (!host.is_empty() && port >= 1).then(|| (host.to_ascii_lowercase(), port))
}

async fn on_connect(shared: Arc<Shared>, mut client: TcpStream, authority: &str, rest: Vec<u8>) {
    shared.stats.connect.fetch_add(1, Relaxed);
    let Some((host, port)) = parse_authority(authority) else {
        return answer(client, "HTTP/1.1 400 Bad Request\r\n\r\n").await;
    };
    let intercept = shared.inner.filter(|_| host == INTERCEPTED_HOST && port == 443);
    let guarded = !shared.options.allow_local_targets;
    // A literal or a name that is loopback by definition needs no lookup.
    if intercept.is_none() && guarded && (targets::is_local_name(&host) || targets::is_local_literal(&host, &shared.options.interfaces)) {
        return refuse(&shared, client, &host, port).await;
    }
    let upstream = match intercept {
        Some(inner) => TcpStream::connect(inner).await.map_err(Resolve::Failed),
        None => dial(&shared, &host, port, guarded).await,
    };
    let mut upstream = match upstream {
        Ok(upstream) => upstream,
        Err(Resolve::Blocked) => return refuse(&shared, client, &host, port).await,
        Err(Resolve::Failed(error)) => {
            if intercept.is_none() {
                shared.stats.tunnel.fetch_add(1, Relaxed);
                shared.log("tunnel-error", &[("host", host), ("port", port.to_string()), ("code", error.kind().to_string())]);
            }
            return answer(client, "HTTP/1.1 502 Bad Gateway\r\n\r\n").await;
        }
    };
    if intercept.is_some() {
        shared.stats.intercepted.fetch_add(1, Relaxed);
    } else {
        shared.stats.tunnel.fetch_add(1, Relaxed);
    }
    let _ = client.set_nodelay(true);
    let _ = upstream.set_nodelay(true);
    if client.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").await.is_err() || upstream.write_all(&rest).await.is_err() {
        return;
    }
    let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
}

/// An absolute-form request (the MCP gateway on loopback is one), relayed as one
/// request per connection: origin-form, `Connection: close`, no proxy headers.
async fn on_plain_http(shared: Arc<Shared>, client: TcpStream, method: &str, target: &str, headers: &[&str], rest: Vec<u8>) {
    let Ok(url) = reqwest::Url::parse(target) else {
        return answer(client, "HTTP/1.1 400 Bad Request\r\n\r\n").await;
    };
    let host = url.host_str().unwrap_or_default().trim_start_matches('[').trim_end_matches(']').to_string();
    let port = url.port().unwrap_or(80);
    let open = shared.options.allow_local_targets || targets::is_loopback_host(&host);
    if !open && (targets::is_local_name(&host) || targets::is_local_literal(&host, &shared.options.interfaces)) {
        return refuse(&shared, client, &host, port).await;
    }
    let mut upstream = match dial(&shared, &host, port, !open).await {
        Ok(upstream) => upstream,
        Err(Resolve::Blocked) => return refuse(&shared, client, &host, port).await,
        Err(Resolve::Failed(error)) => {
            shared.stats.plain.fetch_add(1, Relaxed);
            shared.log("plain-error", &[("host", host), ("port", port.to_string()), ("code", error.kind().to_string())]);
            return answer(client, "HTTP/1.1 502 Bad Gateway\r\n\r\n").await;
        }
    };
    shared.stats.plain.fetch_add(1, Relaxed);
    let dropped = ["proxy-connection", "proxy-authorization", "connection"];
    let kept: String = headers
        .iter()
        .filter(|line| !line.split_once(':').is_some_and(|(name, _)| dropped.iter().any(|d| name.eq_ignore_ascii_case(d))))
        .map(|line| format!("{line}\r\n"))
        .collect();
    let query = url.query().map(|q| format!("?{q}")).unwrap_or_default();
    let mut head = format!("{method} {}{query} HTTP/1.1\r\n", url.path()).into_bytes();
    head.extend(latin1(&kept));
    head.extend_from_slice(b"connection: close\r\n\r\n");
    head.extend(rest);
    if upstream.write_all(&head).await.is_err() {
        return;
    }
    let mut client = client;
    let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
}

/// `TOPICS_EXTERNAL_PROXY_PORT`, read as the model proxy reads its own.
pub fn port_from(raw: Option<&str>) -> Option<u16> {
    super::model_proxy::model_proxy_port(raw)
}

/// What `claude-account` (and anything that relaunches an external app) reads
/// instead of hard-coding it, next to `daemon-state.json`.
pub fn state_path(topics_home: &Path) -> PathBuf {
    topics_home.join("external-proxy.json")
}

fn write_state(topics_home: &Path, state: &Value) -> std::io::Result<()> {
    std::fs::create_dir_all(topics_home)?;
    let file = state_path(topics_home);
    let tmp = file.with_extension(format!("json.{}.tmp", std::process::id()));
    std::fs::write(&tmp, format!("{}\n", serde_json::to_string_pretty(state)?))?;
    std::fs::rename(&tmp, &file)
}

pub struct Booted {
    pub proxy: ExternalProxy,
    pub state: Value,
    topics_home: PathBuf,
}

impl Booted {
    /// The state file goes with the listener.
    pub fn close(self) {
        let _ = std::fs::remove_file(state_path(&self.topics_home));
    }
}

/// Starts the proxy for the server: CA in the Topics home, listener on the port,
/// state file written. A CA that cannot be built or that the system does not
/// trust does not stop it (it only tunnels, the app keeps its network). A port
/// still held by the previous server process is retried for a few seconds.
pub async fn boot(
    topics_home: &Path,
    options: impl Fn() -> Options,
    trusted: impl Fn(&Path) -> bool + Send + 'static,
    now_iso: String,
    retries: u32,
    wait: Duration,
) -> Result<Booted, String> {
    let log = options().log;
    let dir = ca::ca_dir(topics_home);
    let prepared = tokio::task::spawn_blocking(move || {
        ca::ensure_leaf(&dir).map(|leaf| {
            let is_trusted = trusted(&leaf.ca_certificate);
            (leaf, is_trusted)
        })
    })
    .await
    .map_err(|e| e.to_string())?;
    let (ca_certificate, ca_trusted, pair) = match prepared {
        Ok((leaf, true)) => (Some(leaf.ca_certificate), true, Some((leaf.cert_pem, leaf.key_pem))),
        Ok((leaf, false)) => {
            log("ca-untrusted-tunnel-only", &[("ca", leaf.ca_certificate.to_string_lossy().into_owned())]);
            (Some(leaf.ca_certificate), false, None)
        }
        Err(reason) => {
            log("ca-failed-tunnel-only", &[("reason", reason)]);
            (None, false, None)
        }
    };
    let mut attempt = 0;
    let proxy = loop {
        let mut wanted = options();
        wanted.tls = pair.clone();
        match start(wanted).await {
            Ok(proxy) => break proxy,
            Err(error) if error.kind() == std::io::ErrorKind::AddrInUse && attempt < retries => {
                attempt += 1;
                tokio::time::sleep(wait).await;
            }
            Err(error) => return Err(error.to_string()),
        }
    };
    let state = json!({
        "host": "127.0.0.1",
        "port": proxy.port,
        "caCertificatePath": ca_certificate.map(|p| p.to_string_lossy().into_owned()),
        "intercepting": proxy.intercepting,
        "caTrusted": ca_trusted,
        "pid": std::process::id(),
        "startedAt": now_iso,
    });
    write_state(topics_home, &state).map_err(|e| e.to_string())?;
    Ok(Booted { proxy, state, topics_home: topics_home.to_path_buf() })
}
