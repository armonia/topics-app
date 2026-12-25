//! Host and origin: `server/lib/auth-gate.ts`, rule for rule. The reasons live there.

use crate::js;

const LOCAL_CLASS: &str = "#local";
const VITE_DEV_PORT: &str = "3332";

pub fn is_websocket_path(pathname: &str) -> bool {
    pathname == "/ws" || pathname.starts_with("/ws/")
}

pub fn is_origin_gated_path(pathname: &str) -> bool {
    is_websocket_path(pathname)
        || ["/api/", "/preview/", "/media/", "/uploads/"]
            .iter()
            .any(|p| pathname.starts_with(p))
}

/// Takes the peer ADDRESS of the connection, never a name read from a header.
pub fn is_loopback_address(ip: Option<&str>) -> bool {
    let Some(ip) = ip.filter(|ip| !ip.is_empty()) else {
        return false;
    };
    let a = ip.to_lowercase();
    a == "::1" || a == "localhost" || a.starts_with("127.") || a.starts_with("::ffff:127.")
}

fn is_ipv4_literal(h: &str) -> Option<bool> {
    let parts: Vec<&str> = h.split('.').collect();
    let shaped = parts.len() == 4
        && parts
            .iter()
            .all(|p| (1..=3).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit()));
    shaped.then(|| {
        parts
            .iter()
            .all(|p| p.parse::<u16>().is_ok_and(|n| n <= 255))
    })
}

fn is_ip_literal(h: &str) -> bool {
    if let Some(in_range) = is_ipv4_literal(h) {
        return in_range;
    }
    let (address, zone) = match h.split_once('%') {
        Some((address, zone)) => (address, Some(zone)),
        None => (h, None),
    };
    h.contains(':')
        && !address.is_empty()
        && address
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b':' | b'.'))
        && zone.is_none_or(|z| {
            !z.is_empty()
                && z.bytes()
                    .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'z' | b'.' | b'_' | b'-'))
        })
}

pub fn canon_host(raw: &str) -> Option<String> {
    let lowered = js::trim(raw).to_lowercase();
    let mut h = lowered.as_str();
    if h.is_empty() {
        return None;
    }
    if let Some(rest) = h.strip_prefix('[') {
        h = &rest[..rest.find(']')?];
    } else if let Some(first) = h.find(':') {
        // One colon is a port; more than one is a bare IPv6, which is not cut.
        if !h[first + 1..].contains(':') {
            h = &h[..first];
        }
    }
    if h.is_empty() || h == LOCAL_CLASS {
        return None;
    }
    if h.len() > 1 {
        h = h.strip_suffix('.').unwrap_or(h);
    }
    let local_literal = (h.starts_with("127.") || h.starts_with("::ffff:127.")) && is_ip_literal(h);
    if h == "localhost"
        || h.ends_with(".localhost")
        || h == "::1"
        || h == "0:0:0:0:0:0:0:1"
        || local_literal
    {
        return Some(LOCAL_CLASS.to_string());
    }
    Some(h.to_string())
}

fn origin_host(origin: &str) -> Option<String> {
    let url = url::Url::parse(origin).ok()?;
    canon_host(url.host_str().unwrap_or(""))
}

pub fn is_desktop_shell_origin(origin: &str) -> bool {
    matches!(
        origin,
        "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost"
    )
}

/// `new URL(url).port`: empty for the default one, `None` when unreadable.
fn port_of(url: &str) -> Option<String> {
    url::Url::parse(url)
        .ok()
        .map(|u| u.port().map(|p| p.to_string()).unwrap_or_default())
}

pub fn is_same_site(origin: &str, host: Option<&str>) -> bool {
    let Some(o) = origin_host(origin) else {
        return false;
    };
    let Some(host) = host else { return false };
    if canon_host(host).as_ref() != Some(&o) {
        return false;
    }
    if o != LOCAL_CLASS || is_desktop_shell_origin(origin) {
        return true;
    }
    let port = port_of(origin);
    port.as_deref() == Some(VITE_DEV_PORT) || port == port_of(&format!("http://{host}"))
}

pub fn is_allowed_host(host: Option<&str>, allowed_origins: &[String]) -> bool {
    let Some(host) = host.filter(|h| !js::trim(h).is_empty()) else {
        return true;
    };
    let Some(h) = canon_host(host) else {
        return false;
    };
    if h == LOCAL_CLASS
        || is_ip_literal(&h)
        || h.ends_with(".local")
        || h.ends_with(".ts.net")
        || !h.contains('.')
    {
        return true;
    }
    allowed_origins
        .iter()
        .any(|o| origin_host(o).or_else(|| canon_host(o)).as_ref() == Some(&h))
}

/// `TOPICS_ALLOWED_ORIGINS`, comma separated.
pub fn parse_allowed_origins(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(js::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}
