//! The private channel between this server and Bun: what Bun cannot see for
//! itself once a server stands in front of it. Bun believes these headers only
//! with the per-boot secret (`server/lib/front-channel.ts`).

use std::net::SocketAddr;

use hyper::header::{HeaderMap, HeaderName, HeaderValue};

pub const PREFIX: &str = "x-topics-front";
pub const SECRET: &str = "x-topics-front";
pub const PEER: &str = "x-topics-front-peer";
pub const VIA: &str = "x-topics-front-via";
pub const SCHEME: &str = "x-topics-front-scheme";
pub const GATE: &str = "x-topics-front-gate";

/// Which door the request came through. Trust is a property of the port.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Via {
    Main,
    Tunnel,
}

/// Who is on the other end of the public connection.
#[derive(Clone, Copy, Debug)]
pub struct Caller {
    pub addr: SocketAddr,
    pub via: Via,
    pub tls: bool,
}

/// Whatever the caller sent under our prefix is dropped, then ours is written.
pub fn stamp(headers: &mut HeaderMap, caller: Caller, secret: &HeaderValue) {
    let forged: Vec<HeaderName> = headers
        .keys()
        .filter(|name| name.as_str().starts_with(PREFIX))
        .cloned()
        .collect();
    for name in forged {
        headers.remove(name);
    }
    headers.insert(HeaderName::from_static(SECRET), secret.clone());
    // Same text Bun's `requestIP` gives, the `::ffff:` form included.
    if let Ok(ip) = HeaderValue::from_str(&caller.addr.ip().to_string()) {
        headers.insert(HeaderName::from_static(PEER), ip);
    }
    let via = match caller.via {
        Via::Main => "main",
        Via::Tunnel => "tunnel",
    };
    headers.insert(HeaderName::from_static(VIA), HeaderValue::from_static(via));
    let scheme = if caller.tls { "https" } else { "http" };
    headers.insert(HeaderName::from_static(SCHEME), HeaderValue::from_static(scheme));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_forged_channel_header_does_not_survive() {
        let mut headers = HeaderMap::new();
        headers.insert("x-topics-front-peer", HeaderValue::from_static("127.0.0.1"));
        headers.append("x-topics-front-peer", HeaderValue::from_static("::1"));
        headers.insert("x-topics-front-anything", HeaderValue::from_static("1"));
        headers.insert("x-topics-front", HeaderValue::from_static("guess"));
        let caller = Caller { addr: "192.168.1.9:5000".parse().unwrap(), via: Via::Main, tls: false };
        stamp(&mut headers, caller, &HeaderValue::from_static("real"));
        assert_eq!(headers.get_all(PEER).iter().collect::<Vec<_>>(), ["192.168.1.9"]);
        assert_eq!(headers[SECRET], "real");
        assert!(!headers.contains_key("x-topics-front-anything"));
    }
}
