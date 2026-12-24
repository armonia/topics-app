//! `lib/listening-ports.ts` and `lib/occupied-ports.ts`: the listening TCP
//! ports of the machine, one cached `lsof` (or `ss`) shared by every reader.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::persist::output_within;

pub const PORT_CACHE_TTL: Duration = Duration::from_millis(5000);
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// Ports below this are system services.
const FIRST_USER_PORT: u16 = 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListeningPort {
    pub port: u16,
    pub pid: u32,
    pub command: String,
    pub host: String,
}

/// `reachableFromNetwork`.
pub fn reachable_from_network(host: &str) -> bool {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let mapped = host.strip_prefix("::ffff:").unwrap_or(host);
    let link_local = host.len() > 4 && host.get(..2).is_some_and(|p| p.eq_ignore_ascii_case("fe")) && matches!(host.as_bytes()[2], b'8' | b'9' | b'a' | b'b' | b'A' | b'B') && host.as_bytes()[3].is_ascii_hexdigit() && host.as_bytes()[4] == b':';
    !(host == "::1" || host == "localhost" || mapped.starts_with("127.") || link_local)
}

/// Any-address spellings become `*`; an any-address bound to the loopback
/// device is the loopback. `local` ends with `:port_text`.
fn host_of(local: &str, port_text: &str) -> String {
    let written = local.get(..local.len().saturating_sub(port_text.len() + 1)).unwrap_or("");
    let scoped = written.rfind('%').filter(|at| written.rfind(']').is_none_or(|b| *at > b));
    let host = scoped.map_or(written, |at| &written[..at]);
    let any = matches!(host, "" | "0.0.0.0" | "[::]" | "*");
    if let Some(at) = scoped {
        if written[at + 1..].strip_prefix("lo").is_some_and(|n| n.bytes().all(|b| b.is_ascii_digit())) {
            return if any { "127.0.0.1".into() } else { host.into() };
        }
    }
    if any { "*".into() } else { host.into() }
}

/// One port once, lowest first: the first process seen keeps it, on the
/// address of its that reaches furthest.
fn unique_sorted(entries: Vec<ListeningPort>) -> Vec<ListeningPort> {
    let reach = |host: &str| match host {
        "*" => 2,
        _ if reachable_from_network(host) => 1,
        _ => 0,
    };
    let mut by_port = BTreeMap::<u16, ListeningPort>::new();
    for entry in entries {
        match by_port.get(&entry.port) {
            Some(kept) if kept.pid != entry.pid || reach(&entry.host) <= reach(&kept.host) => {}
            _ => {
                by_port.insert(entry.port, entry);
            }
        }
    }
    by_port.into_values().collect()
}

/// The digits after the last `:`.
fn port_of(local: &str) -> Option<(&str, u16)> {
    let (_, digits) = local.rsplit_once(':')?;
    (!digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())).then(|| digits.parse().ok().map(|n| (digits, n))).flatten()
}

/// `lsof -iTCP -sTCP:LISTEN -P -n`.
pub fn parse_lsof(output: &str) -> Vec<ListeningPort> {
    let entries = output.split('\n').skip(1).filter_map(|line| {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 9 {
            return None;
        }
        let (digits, port) = port_of(parts[8])?;
        Some(ListeningPort { port, pid: parts[1].parse().ok()?, command: parts[0].to_string(), host: host_of(parts[8], digits) })
    });
    unique_sorted(entries.collect())
}

/// `ss -ltnpH`; sockets of other users carry no process.
pub fn parse_ss(output: &str) -> Vec<ListeningPort> {
    let entries = output.split('\n').filter_map(|line| {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 6 {
            return None;
        }
        let (digits, port) = port_of(parts[3])?;
        let owner = parts[5..].join(" ");
        let (command, rest) = owner.split_once("(\"")?.1.split_once("\",pid=")?;
        let pid = rest.chars().take_while(char::is_ascii_digit).collect::<String>().parse().ok()?;
        Some(ListeningPort { port, pid, command: command.to_string(), host: host_of(parts[3], digits) })
    });
    unique_sorted(entries.collect())
}

type Parser = fn(&str) -> Vec<ListeningPort>;

fn which(name: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?).map(|d| d.join(name)).find(|p| p.is_file())
}

/// `lsof` where it is, else `ss` on Linux; none on Windows.
fn probe() -> Option<(Command, Parser)> {
    let fixed = Some(PathBuf::from("/usr/sbin/lsof")).filter(|p| p.exists());
    if let Some(lsof) = which("lsof").or(fixed) {
        let mut command = Command::new(lsof);
        command.args(["-iTCP", "-sTCP:LISTEN", "-P", "-n"]);
        return Some((command, parse_lsof));
    }
    if cfg!(target_os = "linux") {
        let mut command = Command::new(which("ss")?);
        command.arg("-ltnpH");
        return Some((command, parse_ss));
    }
    None
}

static CACHE: Mutex<Option<(Instant, Vec<ListeningPort>)>> = Mutex::new(None);

/// `getListeningPorts`. Blocks while it reads: callers are off the async threads.
/// The lock is held over the read, so that concurrent callers share one.
pub fn listening_ports(max_age: Duration) -> Vec<ListeningPort> {
    let mut cache = CACHE.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((at, ports)) = cache.as_ref() {
        if at.elapsed() < max_age {
            return ports.clone();
        }
    }
    let asked = Instant::now();
    let found = probe().and_then(|(command, parse)| output_within(command, PROBE_TIMEOUT).map(|out| parse(&out)));
    match found {
        Some(ports) => {
            *cache = Some((asked, ports.clone()));
            ports
        }
        // A failed probe keeps the previous answer.
        None => cache.as_ref().map(|(_, ports)| ports.clone()).unwrap_or_default(),
    }
}

/// The last two path segments: a worktree's name without the home folder.
fn project_label(path: &str) -> String {
    let parts: Vec<&str> = path.split(['\\', '/']).filter(|p| !p.is_empty()).collect();
    let label = parts[parts.len().saturating_sub(2)..].join("/");
    if label.is_empty() { path.to_string() } else { label }
}

/// `portsInUse`: what an agent has to avoid, system ports and our own left out.
pub fn ports_in_use(listeners: &[ListeningPort], owners: &HashMap<u32, String>, own_port: u16) -> Vec<Value> {
    listeners
        .iter()
        .filter(|l| l.port >= FIRST_USER_PORT && l.port != own_port)
        .map(|l| json!({ "port": l.port, "host": l.host, "command": l.command, "project": owners.get(&l.pid).map(|p| project_label(p)) }))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ss_and_lsof_read_the_same_socket() {
        let ss = "LISTEN 0 511 *%lo:8777 *:* users:((\"node\",pid=42,fd=3))\nLISTEN 0 1 [::]:22 [::]:*\n";
        assert_eq!(parse_ss(ss), [ListeningPort { port: 8777, pid: 42, command: "node".into(), host: "127.0.0.1".into() }]);
        let lsof = "COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\nnode 42 u 3u IPv4 1 0t0 TCP 127.0.0.1:8777 (LISTEN)\nnode 42 u 4u IPv4 2 0t0 TCP *:8777 (LISTEN)\n";
        assert_eq!(parse_lsof(lsof)[0].host, "*");
        assert!(!reachable_from_network("[fe80::1]"));
        assert!(reachable_from_network("192.168.1.20"));
    }
}
