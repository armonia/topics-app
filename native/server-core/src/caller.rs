//! Who is asking, as `native/gate` decided it.

use std::net::{IpAddr, Ipv4Addr};

pub use topics_gate::Role;
use topics_gate::{Accepted, Principal, SubjectKind};

#[derive(Debug, Clone)]
pub struct Caller {
    /// `None`: a path the gate lets through without an identity.
    pub role: Option<Role>,
    pub person: Option<String>,
    pub device: Option<String>,
    /// The address of the public connection, never the hop behind a front.
    pub address: IpAddr,
    /// Came in through a tunnel listener: never "this computer".
    pub via_tunnel: bool,
    /// The device, its person and its organisations: what a grant is matched against.
    pub principals: Vec<Principal>,
    pub confined: bool,
}

impl Caller {
    pub fn new(identity: Option<&Accepted>, address: IpAddr, via_tunnel: bool) -> Self {
        let principals = identity.and_then(|id| id.principal.as_ref()).map(|p| p.principals.clone()).unwrap_or_default();
        Self {
            role: identity.map(|id| id.role),
            person: principals.iter().find(|p| p.kind == SubjectKind::Person).map(|p| p.id.clone()),
            device: identity.and_then(|id| id.device_id.clone()),
            address,
            via_tunnel,
            confined: identity.and_then(|id| id.principal.as_ref()).is_some_and(|p| p.confined),
            principals,
        }
    }

    /// Nobody: the value of a `Ctx` that no request filled.
    pub fn unknown() -> Self {
        Self::new(None, IpAddr::V4(Ipv4Addr::UNSPECIFIED), true)
    }

    pub fn is_owner(&self) -> bool {
        self.role == Some(Role::Owner)
    }

    /// Is there no network between the server and whoever asked?
    pub fn is_loopback(&self) -> bool {
        match self.address {
            IpAddr::V4(ip) => ip.is_loopback(),
            IpAddr::V6(ip) => ip.is_loopback() || ip.to_ipv4_mapped().is_some_and(|ip| ip.is_loopback()),
        }
    }
}
