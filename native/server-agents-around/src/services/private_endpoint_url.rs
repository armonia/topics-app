//! Is this address one a configured endpoint is allowed to talk to
//! (`server/lib/private-endpoint-url.ts`).

use std::net::ToSocketAddrs;

use url::Url;

use super::ipv6::{ipv4_mapped_address, ipv4_to_int, ipv6_groups};

const MAX_REDIRECTS: usize = 5;

/// `(address, family)` for every answer of a name.
pub trait AddressResolver {
    fn lookup(&self, host: &str) -> Result<Vec<(String, u8)>, String>;
}

/// The system resolver (`getaddrinfo`, as `dns.lookup`).
pub struct SystemResolver;

impl AddressResolver for SystemResolver {
    fn lookup(&self, host: &str) -> Result<Vec<(String, u8)>, String> {
        let found = (host, 0u16).to_socket_addrs().map_err(|e| e.to_string())?;
        Ok(found.map(|a| (a.ip().to_string(), if a.is_ipv6() { 6 } else { 4 })).collect())
    }
}

fn in_range(value: u32, base: &str, bits: u32) -> bool {
    let Some(start) = ipv4_to_int(base) else { return false };
    let mask = if bits == 0 { 0 } else { u32::MAX << (32 - bits) };
    (value & mask) == (start & mask)
}

pub fn is_forbidden_endpoint_ipv4(ip: &str) -> bool {
    let Some(n) = ipv4_to_int(ip) else { return true };
    in_range(n, "0.0.0.0", 8) || in_range(n, "169.254.0.0", 16) || in_range(n, "224.0.0.0", 4) || in_range(n, "240.0.0.0", 4)
}

pub fn is_forbidden_endpoint_ipv6(ip: &str) -> bool {
    let Some(groups) = ipv6_groups(ip) else { return true };
    if groups.iter().all(|g| *g == 0) {
        return true;
    }
    if let Some(mapped) = ipv4_mapped_address(&groups) {
        return is_forbidden_endpoint_ipv4(&mapped);
    }
    (groups[0] & 0xffc0) == 0xfe80 || (groups[0] & 0xff00) == 0xff00
}

fn is_forbidden_address(address: &str, family: u8) -> bool {
    if family == 6 { is_forbidden_endpoint_ipv6(address) } else { is_forbidden_endpoint_ipv4(address) }
}

fn literal_family(host: &str) -> u8 {
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() == 4 && parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())) {
        4
    } else if host.contains(':') {
        6
    } else {
        0
    }
}

/// Check one URL, resolving its host now. The error is the message of the verdict.
pub fn check_endpoint_url(raw: &str, resolver: &dyn AddressResolver) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|_| "The endpoint address is not a valid URL.".to_owned())?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err("An endpoint must be reached over http or https.".into());
    }
    if !url.username().is_empty() || url.password().is_some_and(|p| !p.is_empty()) {
        return Err("The endpoint address must not carry a user name or a password.".into());
    }
    let host = url.host_str().unwrap_or_default();
    let host = host.strip_prefix('[').unwrap_or(host);
    let host = host.strip_suffix(']').unwrap_or(host).to_owned();
    let family = literal_family(&host);
    if family != 0 {
        if is_forbidden_address(&host, family) {
            return Err(format!("The endpoint address {host} is not reachable from this server."));
        }
        return Ok(url);
    }
    let unresolved = || format!("The endpoint name {host} does not resolve.");
    let addresses = resolver.lookup(&host).map_err(|_| unresolved())?;
    if addresses.is_empty() {
        return Err(unresolved());
    }
    if addresses.iter().any(|(address, family)| is_forbidden_address(address, *family)) {
        return Err(format!("The endpoint name {host} resolves to an address this server refuses to call."));
    }
    Ok(url)
}

#[derive(Debug, Clone, PartialEq)]
pub struct EndpointRequest {
    pub method: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
}

pub struct EndpointResponse<B> {
    pub status: u16,
    pub location: Option<String>,
    pub body: B,
}

/// One hop, redirects NOT followed. Whoever talks to the endpoint provides it.
pub trait EndpointFetch {
    type Body;
    fn fetch(&self, url: &str, request: &EndpointRequest) -> Result<EndpointResponse<Self::Body>, String>;
}

#[derive(Debug, PartialEq)]
pub enum EndpointError {
    /// A destination, or a hop of its redirect chain, is refused (`EndpointUrlError`).
    Refused(String),
    /// The fetch itself failed, or a hop sent an unreadable location.
    Fetch(String),
}

/// Fetch an endpoint with the guard in front of every hop.
pub fn fetch_checked_endpoint<F: EndpointFetch>(
    raw: &str,
    mut request: EndpointRequest,
    resolver: &dyn AddressResolver,
    fetcher: &F,
) -> Result<EndpointResponse<F::Body>, EndpointError> {
    let mut target = raw.to_owned();
    for _ in 0..=MAX_REDIRECTS {
        let url = check_endpoint_url(&target, resolver).map_err(EndpointError::Refused)?;
        let response = fetcher.fetch(url.as_str(), &request).map_err(EndpointError::Fetch)?;
        if !(300..400).contains(&response.status) {
            return Ok(response);
        }
        let Some(location) = response.location.as_deref().filter(|l| !l.is_empty()) else { return Ok(response) };
        let next = url.join(location).map_err(|e| EndpointError::Fetch(e.to_string()))?;
        if next.origin() != url.origin() {
            request.headers.retain(|(name, _)| {
                !name.eq_ignore_ascii_case("authorization") && !name.eq_ignore_ascii_case("cookie")
            });
        }
        target = next.into();
    }
    Err(EndpointError::Refused("The endpoint redirected too many times.".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    struct Names(Vec<(String, u8)>);
    impl AddressResolver for Names {
        fn lookup(&self, _: &str) -> Result<Vec<(String, u8)>, String> {
            Ok(self.0.clone())
        }
    }

    struct Hops(RefCell<Vec<(u16, Option<String>)>>, RefCell<Vec<(String, usize)>>);
    impl EndpointFetch for Hops {
        type Body = ();
        fn fetch(&self, url: &str, request: &EndpointRequest) -> Result<EndpointResponse<()>, String> {
            self.1.borrow_mut().push((url.to_owned(), request.headers.len()));
            let (status, location) = self.0.borrow_mut().remove(0);
            Ok(EndpointResponse { status, location, body: () })
        }
    }

    fn request() -> EndpointRequest {
        let headers = vec![("Authorization".into(), "Bearer t".into()), ("x-a".into(), "1".into())];
        EndpointRequest { method: "GET".into(), headers, body: None }
    }

    /// @covers MP-DIRECT-02
    #[test]
    fn private_is_fine_metadata_is_not() {
        let lan = Names(vec![("192.168.1.2".into(), 4)]);
        assert!(check_endpoint_url("http://127.0.0.1:8080/v1", &lan).is_ok());
        assert!(check_endpoint_url("http://box.tail/v1", &lan).is_ok());
        for bad in ["http://169.254.169.254/", "http://[::ffff:169.254.169.254]/", "ftp://a/", "http://u:p@a/", "nope"] {
            assert!(check_endpoint_url(bad, &lan).is_err(), "{bad}");
        }
        assert!(check_endpoint_url("http://poisoned/", &Names(vec![("10.0.0.1".into(), 4), ("0.0.0.0".into(), 4)])).is_err());
    }

    #[test]
    fn credentials_stop_at_the_origin_and_every_hop_is_checked() {
        let names = Names(vec![("10.0.0.1".into(), 4)]);
        let hops = Hops(RefCell::new(vec![(302, Some("http://other/x".into())), (200, None)]), Default::default());
        assert!(fetch_checked_endpoint("http://first/", request(), &names, &hops).is_ok());
        assert_eq!(*hops.1.borrow(), vec![("http://first/".to_owned(), 2), ("http://other/x".to_owned(), 1)]);
        let hops = Hops(RefCell::new(vec![(302, Some("http://169.254.169.254/".into()))]), Default::default());
        assert!(matches!(fetch_checked_endpoint("http://first/", request(), &names, &hops), Err(EndpointError::Refused(_))));
        let again: Vec<_> = (0..6).map(|_| (302, Some("/again".to_owned()))).collect();
        let hops = Hops(RefCell::new(again), Default::default());
        let out = fetch_checked_endpoint("http://first/", request(), &names, &hops).map(|_| ());
        assert_eq!(out, Err(EndpointError::Refused("The endpoint redirected too many times.".into())));
    }
}
