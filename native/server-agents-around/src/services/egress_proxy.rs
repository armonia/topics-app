//! Local CONNECT proxy that dials every address of a host and keeps the first
//! one that answers (`server/lib/egress-proxy.ts`, Happy Eyeballs).
//!
//! With `accept` it is also an address guard: a host that resolves to a refused
//! address gets 403, and the address checked is the address dialed, so no second
//! DNS answer can slip in between.

use std::collections::{HashMap, HashSet};
use std::io::{self, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine;

use super::js;

pub const ATTEMPT_DELAY_MS: u64 = 250;
pub const CONNECT_TIMEOUT_MS: u64 = 10_000;
const HEADER_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_HEADER_BYTES: usize = 8 * 1024;
const PROXY_USER: &str = "topics";

/// Alternate the families so a dead one costs a single attempt delay.
pub fn interleave_families(addrs: &[(String, u8)]) -> Vec<String> {
    let v6: Vec<&String> = addrs.iter().filter(|a| a.1 == 6).map(|a| &a.0).collect();
    let v4: Vec<&String> = addrs.iter().filter(|a| a.1 != 6).map(|a| &a.0).collect();
    (0..v6.len().max(v4.len())).flat_map(|i| [v6.get(i), v4.get(i)]).flatten().map(|a| (*a).clone()).collect()
}

/// How addresses are found and dialled.
pub trait Dialer: Send + Sync + 'static {
    fn resolve(&self, host: &str) -> Result<Vec<String>, String>;
    fn dial(&self, ip: &str, port: u16, timeout: Duration) -> io::Result<TcpStream>;
}

/// The system resolver, so /etc/hosts and split DNS still apply.
pub struct SystemDialer;

impl Dialer for SystemDialer {
    fn resolve(&self, host: &str) -> Result<Vec<String>, String> {
        if host.parse::<std::net::IpAddr>().is_ok() {
            return Ok(vec![host.to_owned()]);
        }
        let found = (host, 0u16).to_socket_addrs().map_err(|e| e.to_string())?;
        let addrs: Vec<(String, u8)> = found.map(|a| (a.ip().to_string(), if a.is_ipv6() { 6 } else { 4 })).collect();
        Ok(interleave_families(&addrs))
    }

    fn dial(&self, ip: &str, port: u16, timeout: Duration) -> io::Result<TcpStream> {
        let ip = ip.parse().map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "not an address"))?;
        TcpStream::connect_timeout(&SocketAddr::new(ip, port), timeout)
    }
}

#[derive(Clone)]
pub struct DialOptions {
    pub dialer: Arc<dyn Dialer>,
    pub attempt_delay: Duration,
    pub timeout: Duration,
    /// When set, one resolved address it rejects refuses the whole host.
    pub accept: Option<Accept>,
}

pub type Accept = Arc<dyn Fn(&str) -> bool + Send + Sync>;

/// Why no socket came back. `refused` is the guard's verdict, not the network's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DialError {
    pub refused: bool,
    pub message: String,
}

impl From<String> for DialError {
    fn from(message: String) -> Self {
        Self { refused: false, message }
    }
}

impl Default for DialOptions {
    fn default() -> Self {
        Self {
            dialer: Arc::new(SystemDialer),
            attempt_delay: Duration::from_millis(ATTEMPT_DELAY_MS),
            timeout: Duration::from_millis(CONNECT_TIMEOUT_MS),
            accept: None,
        }
    }
}

fn report_detour(host: &str, port: u16, first: &str, used: &str) {
    static REPORTED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    let reported = REPORTED.get_or_init(Default::default);
    if reported.lock().unwrap_or_else(|p| p.into_inner()).insert(host.to_owned()) {
        eprintln!("[egress-proxy] {host}:{port}: first address {first} failed or was slow, connected through {used}");
    }
}

/// Race the host's addresses, staggered; a refused one hands over at once.
pub fn connect_first_reachable(host: &str, port: u16, opts: &DialOptions) -> Result<TcpStream, DialError> {
    let addresses = opts.dialer.resolve(host)?;
    if addresses.is_empty() {
        return Err(format!("{host}: the resolver returned no address").into());
    }
    if let Some(ip) = opts.accept.as_ref().and_then(|accept| addresses.iter().find(|ip| !accept(ip))) {
        return Err(DialError { refused: true, message: format!("{host}:{port}: refused address {ip}") });
    }
    let deadline = Instant::now() + opts.timeout;
    let (send, receive) = mpsc::channel();
    let mut next = 0;
    let mut pending = 0;
    let mut failures: Vec<String> = Vec::new();
    let mut start = true;
    loop {
        if start && next < addresses.len() {
            let ip = addresses[next].clone();
            next += 1;
            pending += 1;
            // The deadline below is the authority; the dialler's own limit only ends the thread.
            let (send, dialer, timeout) = (send.clone(), opts.dialer.clone(), opts.timeout + Duration::from_secs(1));
            // A loser that connects late finds the channel closed and is dropped.
            thread::spawn(move || {
                let outcome = dialer.dial(&ip, port, timeout);
                let _ = send.send((ip, outcome));
            });
        }
        let left = deadline.saturating_duration_since(Instant::now());
        let wait = if next < addresses.len() { left.min(opts.attempt_delay) } else { left };
        match receive.recv_timeout(wait) {
            Ok((ip, Ok(socket))) => {
                if ip != addresses[0] {
                    report_detour(host, port, &addresses[0], &ip);
                }
                return Ok(socket);
            }
            Ok((ip, Err(error))) => {
                pending -= 1;
                failures.push(format!("{ip}: {error}"));
                if pending == 0 && next >= addresses.len() {
                    return Err(format!("{host}:{port}: every address failed ({})", failures.join("; ")).into());
                }
                start = true;
            }
            Err(_) => {
                if Instant::now() >= deadline {
                    let ms = opts.timeout.as_millis();
                    return Err(format!("{host}:{port}: no address answered within {ms} ms ({})", addresses.join(", ")).into());
                }
                start = true;
            }
        }
    }
}

/// The target of a CONNECT request line, or `None` when it is not one.
pub fn parse_connect_target(request_line: &str) -> Option<(String, u16)> {
    let rest = request_line.strip_prefix("CONNECT ")?;
    let rest = rest.strip_suffix(" HTTP/1.0").or_else(|| rest.strip_suffix(" HTTP/1.1"))?;
    let (host, port) = rest.rsplit_once(':')?;
    if !(1..=5).contains(&port.len()) || !port.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port = u16::try_from(port.parse::<u32>().ok()?).ok().filter(|p| *p > 0)?;
    let host = match host.strip_prefix('[') {
        Some(inner) => inner.strip_suffix(']').filter(|h| {
            !h.is_empty() && h.bytes().all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.')
        })?,
        None => Some(host).filter(|h| !h.is_empty() && h.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-'))?,
    };
    Some((host.to_owned(), port))
}

fn header_value(lines: &[String], name: &str) -> Option<String> {
    let prefix = format!("{}:", name.to_lowercase());
    let line = lines.iter().find(|l| l.to_lowercase().starts_with(&prefix))?;
    Some(js::trim(line.get(prefix.len()..)?).to_owned())
}

fn reply(client: &mut TcpStream, head: &str) {
    let _ = client.write_all(head.as_bytes());
    let _ = client.shutdown(Shutdown::Write);
}

fn handle_client(mut client: TcpStream, expected_auth: &str, opts: &DialOptions) {
    let deadline = Instant::now() + HEADER_TIMEOUT;
    let mut buffered = Vec::new();
    let mut chunk = [0u8; 4096];
    let end = loop {
        if let Some(end) = buffered.windows(4).position(|w| w == b"\r\n\r\n") {
            break end;
        }
        if buffered.len() > MAX_HEADER_BYTES {
            return reply(&mut client, "HTTP/1.1 431 Request Header Fields Too Large\r\n\r\n");
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() || client.set_read_timeout(Some(left)).is_err() {
            return;
        }
        match client.read(&mut chunk) {
            Ok(n) if n > 0 => buffered.extend_from_slice(&chunk[..n]),
            _ => return,
        }
    };
    // latin1: one byte, one character.
    let head: String = buffered[..end].iter().map(|b| *b as char).collect();
    let lines: Vec<String> = head.split("\r\n").map(str::to_owned).collect();
    let early = &buffered[end + 4..];

    let Some((host, port)) = lines.first().and_then(|l| parse_connect_target(l)) else {
        return reply(&mut client, "HTTP/1.1 405 Method Not Allowed\r\nAllow: CONNECT\r\n\r\n");
    };
    let authorized = header_value(&lines, "Proxy-Authorization")
        .is_some_and(|got| crate::services::mac_bridge::same_secret(got.as_bytes(), expected_auth.as_bytes()));
    if !authorized {
        let head = format!("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"{PROXY_USER}\"\r\n\r\n");
        return reply(&mut client, &head);
    }
    let mut upstream = match connect_first_reachable(&host, port, opts) {
        Ok(upstream) => upstream,
        Err(error) => {
            eprintln!("[egress-proxy] {}", error.message);
            let head = if error.refused { "HTTP/1.1 403 Forbidden\r\n\r\n" } else { "HTTP/1.1 502 Bad Gateway\r\n\r\n" };
            return reply(&mut client, head);
        }
    };
    if client.set_read_timeout(None).is_err() || client.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").is_err() {
        return;
    }
    if !early.is_empty() && upstream.write_all(early).is_err() {
        return;
    }
    let (Ok(mut from_client), Ok(mut to_upstream)) = (client.try_clone(), upstream.try_clone()) else { return };
    thread::spawn(move || {
        let _ = io::copy(&mut from_client, &mut to_upstream);
        let _ = to_upstream.shutdown(Shutdown::Write);
    });
    let _ = io::copy(&mut upstream, &mut client);
    let _ = client.shutdown(Shutdown::Both);
    let _ = upstream.shutdown(Shutdown::Both);
}

pub struct EgressProxy {
    /// `http://user:secret@127.0.0.1:port`, ready for HTTPS_PROXY.
    pub url: String,
    port: u16,
    closing: Arc<AtomicBool>,
}

impl EgressProxy {
    pub fn close(&self) {
        self.closing.store(true, Ordering::SeqCst);
        // Wakes the accept loop so that it sees the flag.
        let _ = TcpStream::connect(("127.0.0.1", self.port));
    }
}

fn random_secret() -> io::Result<String> {
    let mut bytes = [0u8; 18];
    getrandom::fill(&mut bytes).map_err(|e| io::Error::other(e.to_string()))?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

pub fn start_egress_proxy(dial: DialOptions) -> io::Result<EgressProxy> {
    let secret = random_secret()?;
    let expected = format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(format!("{PROXY_USER}:{secret}")));
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let port = listener.local_addr()?.port();
    let closing = Arc::new(AtomicBool::new(false));
    let stop = closing.clone();
    thread::Builder::new().name("egress-proxy".into()).spawn(move || {
        for client in listener.incoming() {
            if stop.load(Ordering::SeqCst) {
                break;
            }
            match client {
                Ok(client) => {
                    let (expected, dial) = (expected.clone(), dial.clone());
                    thread::spawn(move || handle_client(client, &expected, &dial));
                }
                Err(error) => eprintln!("[egress-proxy] server error: {error}"),
            }
        }
    }).expect("a thread starts");
    Ok(EgressProxy { url: format!("http://{PROXY_USER}:{secret}@127.0.0.1:{port}"), port, closing }) // allow-secret: loopback proxy URL whose password is generated at run time
}

/// The variables that send a child's HTTPS through `proxy_url`. Empty when the
/// user already configured a proxy.
pub fn egress_proxy_env(proxy_url: &str, inherited: &HashMap<String, String>) -> Vec<(&'static str, String)> {
    let set = |name: &str| inherited.get(name).filter(|v| !v.is_empty());
    if ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"].iter().any(|n| set(n).is_some()) {
        return Vec::new();
    }
    let mut no_proxy: Vec<&str> = set("NO_PROXY").or_else(|| set("no_proxy")).map(String::as_str).into_iter().collect();
    no_proxy.push("localhost,127.0.0.1,::1");
    let no_proxy = no_proxy.join(",");
    vec![
        ("HTTPS_PROXY", proxy_url.to_owned()),
        ("https_proxy", proxy_url.to_owned()),
        ("NO_PROXY", no_proxy.clone()),
        ("no_proxy", no_proxy),
    ]
}

/// The process-wide proxy's child env. The first call only starts it, as the
/// TypeScript does: that child dials directly.
pub fn shared_egress_proxy_env(inherited: &HashMap<String, String>) -> Vec<(&'static str, String)> {
    static SHARED: Mutex<Option<EgressProxy>> = Mutex::new(None);
    let mut shared = SHARED.lock().unwrap_or_else(|p| p.into_inner());
    match shared.as_ref() {
        Some(proxy) => egress_proxy_env(&proxy.url, inherited),
        None => {
            match start_egress_proxy(DialOptions::default()) {
                Ok(proxy) => *shared = Some(proxy),
                Err(error) => eprintln!("[egress-proxy] could not start, agent CLIs dial directly: {error}"),
            }
            Vec::new()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Addresses "dead" never answers, "refused" fails at once, the rest dial the local port.
    struct Scripted(Vec<&'static str>);
    impl Dialer for Scripted {
        fn resolve(&self, _: &str) -> Result<Vec<String>, String> {
            Ok(self.0.iter().map(|s| s.to_string()).collect())
        }
        fn dial(&self, ip: &str, port: u16, timeout: Duration) -> io::Result<TcpStream> {
            match ip {
                "dead" => {
                    thread::sleep(timeout);
                    Err(io::Error::new(io::ErrorKind::TimedOut, "timeout"))
                }
                "refused" => Err(io::Error::new(io::ErrorKind::ConnectionRefused, "refused")),
                _ => TcpStream::connect(("127.0.0.1", port)),
            }
        }
    }

    fn options(addresses: Vec<&'static str>, timeout: u64) -> DialOptions {
        DialOptions { dialer: Arc::new(Scripted(addresses)), attempt_delay: Duration::from_millis(20), timeout: Duration::from_millis(timeout), accept: None }
    }

    /// @covers MP-NET-01
    #[test]
    fn a_dead_first_address_costs_one_delay() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().expect("addr").port();
        assert!(connect_first_reachable("h", port, &options(vec!["dead", "ok"], 2000)).is_ok());
        let failed = connect_first_reachable("h", port, &options(vec!["refused", "refused"], 2000)).err().map(|e| e.message);
        assert_eq!(failed.as_deref(), Some(&*format!("h:{port}: every address failed (refused: refused; refused: refused)")));
        let silent = connect_first_reachable("h", port, &options(vec!["dead"], 60)).err().map(|e| e.message);
        assert_eq!(silent.as_deref(), Some(&*format!("h:{port}: no address answered within 60 ms (dead)")));
        assert!(connect_first_reachable("h", port, &options(vec![], 60)).is_err());
    }

    fn ask(proxy: &EgressProxy, request: &str) -> String {
        let mut socket = TcpStream::connect(("127.0.0.1", proxy.port)).expect("proxy");
        socket.write_all(request.as_bytes()).expect("write");
        let mut head = [0u8; 256];
        let n = socket.read(&mut head).expect("read");
        String::from_utf8_lossy(&head[..n]).into_owned()
    }

    #[test]
    fn one_refused_address_refuses_the_whole_host_with_403() {
        let guarded = DialOptions { accept: Some(Arc::new(|ip: &str| ip != "private")), ..options(vec!["ok", "private"], 2000) };
        let error = connect_first_reachable("h", 80, &guarded).err();
        assert_eq!(error, Some(DialError { refused: true, message: "h:80: refused address private".into() }));
        let proxy = start_egress_proxy(guarded).expect("start");
        let secret = proxy.url.trim_start_matches("http://topics:").split('@').next().unwrap_or_default().to_owned();
        let auth = base64::engine::general_purpose::STANDARD.encode(format!("topics:{secret}"));
        assert!(ask(&proxy, &format!("CONNECT h:80 HTTP/1.1\r\nProxy-Authorization: Basic {auth}\r\n\r\n")).starts_with("HTTP/1.1 403"));
        proxy.close();
    }

    #[test]
    fn the_proxy_tunnels_only_with_its_secret() {
        let upstream = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = upstream.local_addr().expect("addr").port();
        thread::spawn(move || {
            for mut s in upstream.incoming().flatten() {
                let mut buf = [0u8; 4];
                if s.read_exact(&mut buf).is_ok() {
                    let _ = s.write_all(&buf);
                }
            }
        });
        let proxy = start_egress_proxy(options(vec!["ok"], 2000)).expect("start");
        let secret = proxy.url.trim_start_matches("http://topics:").split('@').next().unwrap_or_default().to_owned();
        let auth = base64::engine::general_purpose::STANDARD.encode(format!("topics:{secret}"));
        assert!(ask(&proxy, "GET / HTTP/1.1\r\n\r\n").starts_with("HTTP/1.1 405"));
        assert!(ask(&proxy, &format!("CONNECT h:{port} HTTP/1.1\r\n\r\n")).starts_with("HTTP/1.1 407"));
        let mut socket = TcpStream::connect(("127.0.0.1", proxy.port)).expect("proxy");
        let hello = format!("CONNECT h:{port} HTTP/1.1\r\nProxy-Authorization: Basic {auth}\r\n\r\nping");
        socket.write_all(hello.as_bytes()).expect("write");
        let mut all = Vec::new();
        socket.read_to_end(&mut all).expect("read");
        assert_eq!(String::from_utf8_lossy(&all), "HTTP/1.1 200 Connection Established\r\n\r\nping");
        proxy.close();
    }
}
