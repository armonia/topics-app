//! Which ports of a cloud node answer from outside (`machine-exposure.ts`).

use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;

use super::re;
use super::security::{compose_access, worst_status};
use crate::api::machine::{MachineSecurityReport, ProviderFirewall};
use crate::ports::machine::Fut;

const EXPOSURE_TIMEOUT: Duration = Duration::from_millis(3_000);
const CONTROL_ATTEMPTS: u32 = 3;
const PORT_ATTEMPTS: u32 = 2;
pub const LAST_MEASURE_MAX_AGE_MS: i64 = 2 * 60 * 60 * 1000;

/// `true` when a TCP connection to `host:port` is accepted within the deadline.
pub trait PortProbe: Send + Sync {
    fn answers<'a>(&'a self, host: &'a str, port: u32, timeout: Duration) -> Fut<'a, bool>;
}

pub struct TcpPortProbe;

impl PortProbe for TcpPortProbe {
    fn answers<'a>(&'a self, host: &'a str, port: u32, timeout: Duration) -> Fut<'a, bool> {
        Box::pin(async move {
            let Ok(port) = u16::try_from(port) else { return false };
            matches!(tokio::time::timeout(timeout, tokio::net::TcpStream::connect((host, port))).await, Ok(Ok(_)))
        })
    }
}

/// A routable IPv4: not private, loopback, link-local, CGNAT or multicast.
pub fn is_public_ipv4(ip: &str) -> bool {
    let Some(c) = re!(r"^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$").captures(ip) else { return false };
    let n: Vec<u32> = (1..5).map(|i| c[i].parse().unwrap_or(999)).collect();
    let (a, b) = (n[0], n[1]);
    !(n.iter().any(|x| *x > 255)
        || a == 0
        || a == 10
        || a == 127
        || a >= 224
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 100 && (64..=127).contains(&b)))
}

/// The public address of a machine in the node pool's state file.
pub fn pool_ip_of(state: &str, machine_id: &str) -> Option<String> {
    let state: Value = serde_json::from_str(state).ok()?;
    let slots = state.get("slots")?.as_object()?;
    slots.values().find_map(|slot| {
        (slot.get("machine_id")?.as_str()? == machine_id).then_some(())?;
        slot.get("ip")?.as_str().filter(|ip| is_public_ipv4(ip)).map(str::to_string)
    })
}

async fn answers_within(probe: &dyn PortProbe, host: &str, port: u32, attempts: u32) -> bool {
    for _ in 0..attempts {
        if probe.answers(host, port, EXPOSURE_TIMEOUT).await {
            return true;
        }
    }
    false
}

/// The declared ports that accept a connection from here; `None` when 22 is silent.
pub async fn measure_open_ports(host: &str, declared: &[u32], probe: Arc<dyn PortProbe>) -> Option<Vec<u32>> {
    let mut tries = tokio::task::JoinSet::new();
    let ports: BTreeSet<u32> = declared.iter().copied().chain([22]).collect();
    for port in ports {
        let (probe, host) = (probe.clone(), host.to_string());
        let attempts = if port == 22 { CONTROL_ATTEMPTS } else { PORT_ATTEMPTS };
        tries.spawn(async move { (port, answers_within(probe.as_ref(), &host, port, attempts).await) });
    }
    let mut open = BTreeSet::new();
    while let Some(done) = tries.join_next().await {
        if let Ok((port, true)) = done {
            open.insert(port);
        }
    }
    open.remove(&22).then(|| open.into_iter().collect())
}

/// The report with its access sentence rebuilt on the measured ports.
pub fn with_provider_firewall(mut report: MachineSecurityReport, open: Vec<u32>) -> MachineSecurityReport {
    let Some(facts) = report.access_facts.as_mut() else { return report };
    facts.provider_firewall = Some(ProviderFirewall { open });
    let access = compose_access(facts);
    for check in report.checks.iter_mut().filter(|c| c.key == "access") {
        *check = access.clone();
    }
    report.status = worst_status(report.checks.iter().map(|c| c.status));
    report
}

pub type MeasureMemory = Mutex<HashMap<String, (Vec<u32>, i64)>>;

/// Measures `host` and applies the result; an unreliable round reuses a recent measure.
pub async fn apply_exposure(report: MachineSecurityReport, host: Option<&str>, probe: Arc<dyn PortProbe>, now: i64, memory: &MeasureMemory) -> MachineSecurityReport {
    let (Some(host), Some(declared)) = (host.filter(|h| !h.is_empty()), report.access_facts.as_ref().and_then(|f| f.ports.clone())) else { return report };
    let open = measure_open_ports(host, &declared, probe).await;
    let kept = {
        let mut memory = memory.lock().unwrap_or_else(|p| p.into_inner());
        match open {
            Some(open) => {
                memory.insert(host.to_string(), (open.clone(), now));
                Some(open)
            }
            None => memory.get(host).filter(|(_, at)| now - at <= LAST_MEASURE_MAX_AGE_MS).map(|(open, _)| open.iter().copied().filter(|p| declared.contains(p)).collect()),
        }
    };
    match kept {
        Some(open) => with_provider_firewall(report, open),
        None => report,
    }
}
