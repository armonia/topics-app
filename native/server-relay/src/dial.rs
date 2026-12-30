//! Opens the WebSocket of a thread one address at a time, each under a ceiling.
//!
//! `connect_async` walks the addresses of a name with none: a silent one costs
//! 75 s on macOS, longer than a host proof lives (29/12, the relay unreachable
//! for minutes with one of its two addresses blocked by the home router).

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use tokio::net::TcpStream;
use tokio::time::{timeout, Instant};
use tokio_tungstenite::tungstenite::handshake::client::Request;
use tokio_tungstenite::tungstenite::Error;
use tokio_tungstenite::{client_async_tls_with_config, MaybeTlsStream, WebSocketStream};

use crate::local::unlimited;

/// Ceiling on opening TCP to one address.
const CONNECT_CEILING: Duration = Duration::from_secs(3);
/// Ceiling on TLS and the upgrade, over a connection that did open.
const HANDSHAKE_CEILING: Duration = Duration::from_secs(5);
/// An address that did not open is tried after the others for this long.
const SILENT_FOR: Duration = Duration::from_secs(600);

pub(crate) type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// What one dialer remembers between a thread and the next. Clones share it.
#[derive(Clone, Default)]
pub(crate) struct Addresses {
    silent: Arc<Mutex<HashMap<SocketAddr, Instant>>>,
    /// Replaces the resolver, in tests.
    pub(crate) fixed: Option<Vec<SocketAddr>>,
}

impl Addresses {
    pub(crate) async fn open(&self, request: Request) -> Option<Socket> {
        for addr in self.in_order(self.resolve(&request).await?) {
            let Ok(Ok(tcp)) = timeout(CONNECT_CEILING, TcpStream::connect(addr)).await else {
                self.note_silent(addr);
                continue;
            };
            let upgrade = client_async_tls_with_config(request.clone(), tcp, Some(unlimited()), None);
            match timeout(HANDSHAKE_CEILING, upgrade).await {
                Ok(Ok((socket, _))) => {
                    self.silent().remove(&addr);
                    return Some(socket);
                }
                // The far side answered and said no: another address would say the same.
                Ok(Err(Error::Http(_))) => return None,
                _ => self.note_silent(addr),
            }
        }
        None
    }

    async fn resolve(&self, request: &Request) -> Option<Vec<SocketAddr>> {
        if let Some(fixed) = &self.fixed {
            return Some(fixed.clone());
        }
        let uri = request.uri();
        let host = uri.host()?.trim_start_matches('[').trim_end_matches(']');
        let port = uri.port_u16().unwrap_or(if uri.scheme_str() == Some("wss") { 443 } else { 80 });
        Some(tokio::net::lookup_host((host, port)).await.ok()?.collect())
    }

    /// The order of the resolver, with the silent addresses last. None is left
    /// out: when all of them failed (no network), all are still tried.
    fn in_order(&self, mut addrs: Vec<SocketAddr>) -> Vec<SocketAddr> {
        let mut silent = self.silent();
        silent.retain(|_, since| since.elapsed() < SILENT_FOR);
        addrs.sort_by_key(|a| silent.contains_key(a));
        addrs
    }

    fn note_silent(&self, addr: SocketAddr) {
        self.silent().insert(addr, Instant::now());
    }

    fn silent(&self) -> std::sync::MutexGuard<'_, HashMap<SocketAddr, Instant>> {
        self.silent.lock().unwrap_or_else(PoisonError::into_inner)
    }
}
