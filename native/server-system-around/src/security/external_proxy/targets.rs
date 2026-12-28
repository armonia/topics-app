//! Where a CONNECT may NOT lead: this machine and its local networks. The main
//! port of Topics trusts the loopback, so a tunnel opened by this process toward
//! 127.0.0.1 would carry whatever a caller wants straight into it; the private
//! ranges are the same trap one hop further, and so is the tailnet (Tailscale
//! gives this very machine an address in 100.64.0.0/10 and fd7a:115c:a1e0::/48).

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;

/// The addresses of this machine's interfaces, read at each use (a VPN comes and goes).
pub type InterfaceAddresses = Arc<dyn Fn() -> Vec<IpAddr> + Send + Sync>;

pub fn current_interface_addresses() -> Vec<IpAddr> {
    // A restricted environment may refuse to list them: the ranges still apply.
    if_addrs::get_if_addrs().map(|list| list.into_iter().map(|i| i.ip()).collect()).unwrap_or_default()
}

fn v4_in_local_ranges(a: Ipv4Addr) -> bool {
    let [x, y, ..] = a.octets();
    matches!(x, 0 | 10 | 127) || (x == 100 && (64..128).contains(&y)) || (x == 169 && y == 254) || (x == 172 && (16..32).contains(&y)) || (x == 192 && y == 168)
}

fn v6_in_local_ranges(a: Ipv6Addr) -> bool {
    if let Some(mapped) = a.to_ipv4_mapped() {
        return v4_in_local_ranges(mapped);
    }
    a.is_unspecified() || a.is_loopback() || (a.segments()[0] & 0xfe00) == 0xfc00 || (a.segments()[0] & 0xffc0) == 0xfe80
}

/// `::ffff:a.b.c.d` and `a.b.c.d` are the same place.
fn canonical(a: IpAddr) -> IpAddr {
    match a {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(a, IpAddr::V4),
        v4 => v4,
    }
}

/// An address that points at this machine or a private or link-local network:
/// the ranges, plus whatever an interface of this machine has right now.
pub fn is_local_or_private(address: IpAddr, interfaces: &InterfaceAddresses) -> bool {
    let ranged = match address {
        IpAddr::V4(a) => v4_in_local_ranges(a),
        IpAddr::V6(a) => v6_in_local_ranges(a),
    };
    ranged || interfaces().into_iter().any(|mine| canonical(mine) == canonical(address))
}

/// An IP literal as a host writes it, zone id dropped (`fe80::1%en0`).
pub fn literal(host: &str) -> Option<IpAddr> {
    host.split('%').next().unwrap_or_default().parse().ok()
}

/// A literal that is local or private. A name is not: it is judged by what it resolves to.
pub fn is_local_literal(host: &str, interfaces: &InterfaceAddresses) -> bool {
    literal(host).is_some_and(|a| is_local_or_private(a, interfaces))
}

fn bare_name(host: &str) -> String {
    host.strip_suffix('.').unwrap_or(host).to_ascii_lowercase()
}

/// Names that are this machine without a lookup: `localhost` and the tailnet's `ts.net`.
pub fn is_local_name(host: &str) -> bool {
    let name = bare_name(host);
    name == "localhost" || name.ends_with(".localhost") || name == "ts.net" || name.ends_with(".ts.net")
}

/// Loopback by definition or by literal.
pub fn is_loopback_host(host: &str) -> bool {
    let name = bare_name(host);
    if name == "localhost" || name.ends_with(".localhost") {
        return true;
    }
    literal(&name).is_some_and(|a| canonical(a).is_loopback())
}

#[derive(Debug)]
pub enum Resolve {
    /// One of the answers is local or private.
    Blocked,
    Failed(std::io::Error),
}

/// Refuses a name when ANY of its addresses is local or private. The socket is
/// then opened on the very answers that were checked, so there is no window for
/// a rebinding trick.
pub fn guard(answers: Vec<SocketAddr>, interfaces: &InterfaceAddresses) -> Result<Vec<SocketAddr>, Resolve> {
    if answers.iter().any(|a| is_local_or_private(a.ip(), interfaces)) {
        return Err(Resolve::Blocked);
    }
    Ok(answers)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn none() -> InterfaceAddresses {
        Arc::new(Vec::new)
    }

    #[test]
    fn the_edges_of_every_range_are_local_and_what_is_public_stays_public() {
        let local = [
            "0.0.0.0", "10.0.0.0", "10.255.255.255", "100.64.0.0", "100.127.255.255", "127.0.0.1", "169.254.1.1", "172.16.0.0", "172.31.255.255",
            "192.168.0.1", "::", "::1", "fc00::1", "fd7a:115c:a1e0::1", "fe80::1%en0", "::ffff:127.0.0.1", "::ffff:10.0.0.1",
        ];
        for address in local {
            assert!(is_local_literal(address, &none()), "{address}");
        }
        for address in ["1.1.1.1", "11.0.0.0", "100.63.255.255", "100.128.0.0", "172.15.255.255", "172.32.0.0", "192.169.0.1", "2001:4860:4860::8888", "example.com"] {
            assert!(!is_local_literal(address, &none()), "{address}");
        }
    }

    #[test]
    fn an_address_of_an_interface_is_local_in_any_spelling() {
        let mine: InterfaceAddresses = Arc::new(|| vec!["2001:db8::7".parse().unwrap(), "203.0.113.9".parse().unwrap()]);
        assert!(is_local_literal("2001:0db8::0007", &mine));
        assert!(is_local_literal("203.0.113.9", &mine));
        assert!(is_local_literal("::ffff:203.0.113.9", &mine));
        assert!(!is_local_literal("203.0.113.10", &mine));
    }

    #[test]
    fn names_of_this_machine_need_no_lookup() {
        for name in ["localhost", "LOCALHOST.", "a.localhost", "ts.net", "mac.tail1234.ts.net."] {
            assert!(is_local_name(name), "{name}");
        }
        assert!(!is_local_name("notts.net"));
        assert!(is_loopback_host("127.9.9.9") && is_loopback_host("::1") && !is_loopback_host("10.0.0.1"));
    }

    #[test]
    fn a_name_with_one_local_answer_is_refused_whole() {
        let public: SocketAddr = "1.1.1.1:443".parse().unwrap();
        let local: SocketAddr = "127.0.0.1:443".parse().unwrap();
        assert!(guard(vec![public], &none()).is_ok());
        assert!(matches!(guard(vec![public, local], &none()), Err(Resolve::Blocked)));
    }
}
