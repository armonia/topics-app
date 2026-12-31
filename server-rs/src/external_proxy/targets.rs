//! Where a tunnel may NOT lead: this machine and its local networks. The main
//! port trusts the loopback, so a tunnel opened by this process toward
//! 127.0.0.1 would carry whatever a caller wants straight into it; the private
//! ranges are the same trap one hop further, and so is the tailnet.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

fn local_v4(a: Ipv4Addr) -> bool {
    let [first, second, ..] = a.octets();
    // 0/8, 10/8, 100.64/10 (tailnet), 127/8, 169.254/16, 172.16/12, 192.168/16
    matches!(first, 0 | 10 | 127) || (first == 100 && (64..128).contains(&second)) || a.is_link_local() || a.is_private()
}

fn local_v6(a: Ipv6Addr) -> bool {
    if let Some(mapped) = a.to_ipv4_mapped() {
        return local_v4(mapped);
    }
    let head = a.segments()[0];
    // ::, ::1, fc00::/7 (unique local), fe80::/10 (link local)
    a.is_unspecified() || a.is_loopback() || head & 0xfe00 == 0xfc00 || head & 0xffc0 == 0xfe80
}

/// The ranges above, plus whatever an interface of this machine holds right now.
pub fn is_local_or_private(address: IpAddr, own: &[IpAddr]) -> bool {
    let special = match address {
        IpAddr::V4(a) => local_v4(a),
        IpAddr::V6(a) => local_v6(a),
    };
    special || own.contains(&address.to_canonical())
}

/// Names that are this machine without a lookup: `localhost` and the tailnet's `ts.net`.
pub fn is_local_name(host: &str) -> bool {
    let name = host.strip_suffix('.').unwrap_or(host);
    name == "localhost" || name.ends_with(".localhost") || name == "ts.net" || name.ends_with(".ts.net")
}

/// Loopback by definition or by literal.
pub fn is_loopback_host(host: &str) -> bool {
    let name = host.strip_suffix('.').unwrap_or(host);
    name == "localhost" || name.ends_with(".localhost") || name.parse::<IpAddr>().is_ok_and(|a| a.to_canonical().is_loopback())
}

/// Every address assigned to an interface, read at each use (a VPN comes and goes).
#[cfg(unix)]
pub fn interface_addresses() -> Vec<IpAddr> {
    let mut out = Vec::new();
    let mut list: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: getifaddrs fills a list that is only read here and freed once below.
    unsafe {
        if libc::getifaddrs(&mut list) != 0 {
            return out;
        }
        let mut next = list;
        while !next.is_null() {
            let address = (*next).ifa_addr;
            if !address.is_null() {
                match i32::from((*address).sa_family) {
                    libc::AF_INET => {
                        let v4 = &*address.cast::<libc::sockaddr_in>();
                        out.push(IpAddr::V4(Ipv4Addr::from(u32::from_be(v4.sin_addr.s_addr))));
                    }
                    libc::AF_INET6 => {
                        let v6 = &*address.cast::<libc::sockaddr_in6>();
                        out.push(IpAddr::V6(Ipv6Addr::from(v6.sin6_addr.s6_addr)));
                    }
                    _ => {}
                }
            }
            next = (*next).ifa_next;
        }
        libc::freeifaddrs(list);
    }
    out
}

#[cfg(not(unix))]
pub fn interface_addresses() -> Vec<IpAddr> {
    Vec::new()
}

/// The addresses a tunnel may connect to. `Ok(None)` is a refusal: ANY local or
/// private address refuses the name, and the connection is made to this very
/// answer, so there is no rebinding window.
pub async fn resolve(host: &str, port: u16, allow_local: bool) -> std::io::Result<Option<Vec<SocketAddr>>> {
    if !allow_local && is_local_name(host) {
        return Ok(None);
    }
    let found: Vec<SocketAddr> = tokio::net::lookup_host((host, port)).await?.collect();
    let own = interface_addresses();
    let blocked = !allow_local && found.iter().any(|a| is_local_or_private(a.ip(), &own));
    Ok((!blocked).then_some(found))
}
