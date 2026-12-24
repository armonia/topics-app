//! Can a URL be shown in an iframe? Decides between the pane's iframe and the
//! video stream. Pure rules here; the probe refuses private addresses (SSRF).

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::cdp::lock;

const TTL: Duration = Duration::from_secs(5 * 60);
const TIMEOUT: Duration = Duration::from_secs(3);
const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36";

/// From the response's `X-Frame-Options` and `Content-Security-Policy`.
pub fn is_framable(xfo: Option<&str>, csp: Option<&str>) -> bool {
    if let Some(v) = xfo.map(str::to_ascii_lowercase) {
        if ["deny", "sameorigin", "allow-from"].iter().any(|m| v.contains(m)) {
            return false;
        }
    }
    let csp = csp.map(str::to_ascii_lowercase).unwrap_or_default();
    if let Some((_, rest)) = csp.split_once("frame-ancestors") {
        let val = rest.split(';').next().unwrap_or("").trim();
        if val.is_empty() || val.contains("'none'") || !val.contains('*') {
            return false;
        }
    }
    true
}

pub fn is_private_v4(ip: Ipv4Addr) -> bool {
    let n = u32::from(ip);
    [
        ([0, 0, 0, 0], 8),
        ([10, 0, 0, 0], 8),
        ([100, 64, 0, 0], 10),
        ([127, 0, 0, 0], 8),
        ([169, 254, 0, 0], 16),
        ([172, 16, 0, 0], 12),
        ([192, 0, 0, 0], 24),
        ([192, 168, 0, 0], 16),
        ([198, 18, 0, 0], 15),
        ([224, 0, 0, 0], 4),
        ([240, 0, 0, 0], 4),
    ]
    .iter()
    .any(|&(base, bits)| {
        let mask = u32::MAX << (32 - bits);
        n & mask == u32::from(Ipv4Addr::from(base)) & mask
    })
}

pub fn is_private_v6(ip: Ipv6Addr) -> bool {
    if ip.is_unspecified() || ip.is_loopback() {
        return true;
    }
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_private_v4(v4);
    }
    let first = ip.segments()[0];
    first & 0xfe00 == 0xfc00 || first & 0xffc0 == 0xfe80
}

fn is_private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => is_private_v4(v),
        IpAddr::V6(v) => is_private_v6(v),
    }
}

/// Public http(s) host, checked on every address it resolves to.
pub async fn is_safe_public_url(raw: &str) -> bool {
    let Ok(u) = url::Url::parse(raw) else { return false };
    if !matches!(u.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = u.host_str() else { return false };
    let bare = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if bare == "localhost" || bare.ends_with(".local") || bare.ends_with(".internal") {
        return false;
    }
    if let Ok(ip) = bare.parse::<IpAddr>() {
        return !is_private(ip);
    }
    let Ok(addrs) = tokio::net::lookup_host((bare.as_str(), 80)).await else { return false };
    let addrs: Vec<IpAddr> = addrs.map(|a| a.ip()).collect();
    !addrs.is_empty() && !addrs.into_iter().any(is_private)
}

async fn probe(raw: &str) -> Option<bool> {
    let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).user_agent(UA).build().ok()?;
    let mut current = url::Url::parse(raw).ok()?;
    for _ in 0..5 {
        if !is_safe_public_url(current.as_str()).await {
            return Some(false);
        }
        let res = client.get(current.clone()).send().await.ok()?;
        let header = |name: &str| {
            let all: Vec<&str> = res.headers().get_all(name).iter().filter_map(|v| v.to_str().ok()).collect();
            (!all.is_empty()).then(|| all.join(", "))
        };
        if res.status().is_redirection() {
            match header("location") {
                Some(loc) => {
                    current = current.join(&loc).ok()?;
                    continue;
                }
                // 3xx without Location: its own headers decide.
                None => {}
            }
        }
        return Some(is_framable(header("x-frame-options").as_deref(), header("content-security-policy").as_deref()));
    }
    Some(false)
}

/// Cached per URL for five minutes; anything that fails is not framable.
pub async fn probe_framing(raw: &str) -> bool {
    static CACHE: OnceLock<Mutex<HashMap<String, (bool, Instant)>>> = OnceLock::new();
    let lower = raw.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return false;
    }
    let cache = CACHE.get_or_init(Default::default);
    if let Some((hit, until)) = lock(cache).get(raw) {
        if *until > Instant::now() {
            return *hit;
        }
    }
    let framable = tokio::time::timeout(TIMEOUT, probe(raw)).await.ok().flatten().unwrap_or(false);
    lock(cache).insert(raw.to_owned(), (framable, Instant::now() + TTL));
    framable
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_rules() {
        assert!(is_framable(None, None));
        assert!(!is_framable(Some("SAMEORIGIN"), None));
        assert!(!is_framable(None, Some("frame-ancestors 'none'")));
        assert!(!is_framable(None, Some("default-src *; frame-ancestors https://a.com")));
        assert!(is_framable(None, Some("frame-ancestors *; default-src 'self'")));
    }

    #[tokio::test]
    async fn private_addresses_are_refused() {
        for u in ["http://127.0.0.1/", "http://[::1]/", "http://169.254.169.254/", "http://localhost:3/", "file:///etc/hosts", "http://[::ffff:10.0.0.1]/"] {
            assert!(!is_safe_public_url(u).await, "{u}");
        }
        assert!(is_safe_public_url("http://93.184.216.34/").await);
    }
}
