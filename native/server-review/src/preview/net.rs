//! What the manager asks of the machine when the host does not say otherwise.

use std::net::{Ipv4Addr, SocketAddr};
use std::time::Duration;

/// Free: nothing answers on loopback within 300 ms.
pub async fn port_free(port: u16) -> bool {
    let connect = tokio::net::TcpStream::connect(SocketAddr::from((Ipv4Addr::LOCALHOST, port)));
    !matches!(tokio::time::timeout(Duration::from_millis(300), connect).await, Ok(Ok(_)))
}

pub fn load_per_core() -> f64 {
    let cores = std::thread::available_parallelism().map_or(1, usize::from);
    load_average() / cores as f64
}

#[cfg(unix)]
fn load_average() -> f64 {
    let mut loads = [0f64; 1];
    // SAFETY: the buffer holds the one value asked for.
    let read = unsafe { libc::getloadavg(loads.as_mut_ptr(), 1) };
    if read == 1 { loads[0] } else { 0.0 }
}

#[cfg(not(unix))]
fn load_average() -> f64 {
    0.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_port_is_free_when_nobody_answers() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(!port_free(port).await);
        drop(listener);
        assert!(port_free(port).await);
    }
}
