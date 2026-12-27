//! `server/lib/loopback-probe.ts`: is anything still listening on this port?

use std::time::Duration;

use tokio::net::TcpStream;

/// The port to probe, or `None` when the URL is not a loopback one.
pub fn loopback_port_of(raw: &str) -> Option<u16> {
    let url = url::Url::parse(raw).ok()?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return None;
    }
    let host = url.host_str()?.to_lowercase();
    let loopback = matches!(host.as_str(), "localhost" | "127.0.0.1" | "0.0.0.0" | "[::1]") || host.ends_with(".localhost");
    let port = url.port_or_known_default()?;
    (loopback && port != 0).then_some(port)
}

async fn connects(host: &str, port: u16) -> bool {
    matches!(tokio::time::timeout(Duration::from_millis(300), TcpStream::connect((host, port))).await, Ok(Ok(_)))
}

/// Either face of the loopback: a server started without a host often has only one.
pub async fn is_port_listening(port: u16) -> bool {
    // Both at once: two timeouts in a row would double the wait on a dead port.
    let v4 = tokio::spawn(async move { connects("127.0.0.1", port).await });
    let v6 = connects("::1", port).await;
    v4.await.unwrap_or(false) || v6
}
