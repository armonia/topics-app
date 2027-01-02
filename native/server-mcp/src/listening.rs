//! `listening-ports.ts`, `occupied-ports.ts`: the listening TCP ports of the
//! machine, one cached probe shared by every reader.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use regex::Regex;

use crate::api::{ListeningPort, PortInUse};
use crate::ports::Ports;

pub const PORT_CACHE_TTL: Duration = Duration::from_millis(5000);
const PROBE_TIMEOUT: Duration = Duration::from_millis(5000);
/// Ports below this are system services.
const FIRST_USER_PORT: u32 = 1024;

/// Any-address spellings become `*`; an any-address bound to the loopback
/// device is the loopback. `local` ends with `:port_text`.
fn host_of(local: &str, port_text: &str) -> String {
    let written = local.get(..local.len().saturating_sub(port_text.len() + 1)).unwrap_or("");
    let at = written.rfind('%');
    let scoped = at.filter(|at| written.rfind(']').is_none_or(|b| *at > b));
    let host = scoped.map_or(written, |at| &written[..at]);
    let any = matches!(host, "" | "0.0.0.0" | "[::]" | "*");
    if let Some(at) = scoped {
        let device = &written[at + 1..];
        if device.strip_prefix("lo").is_some_and(|n| n.bytes().all(|b| b.is_ascii_digit())) {
            return if any { "127.0.0.1".into() } else { host.into() };
        }
    }
    if any { "*".into() } else { host.into() }
}

/// One port once, lowest first: the first process seen keeps it, on the
/// address of its that reaches furthest.
fn unique_sorted(entries: Vec<ListeningPort>, ports: &dyn Ports) -> Vec<ListeningPort> {
    let reach = |host: &str| match host {
        "*" => 2,
        _ if ports.reachable_from_network(host) => 1,
        _ => 0,
    };
    let mut by_port = std::collections::BTreeMap::<u32, ListeningPort>::new();
    for e in entries {
        match by_port.get(&e.port) {
            Some(kept) if kept.pid != e.pid || reach(&e.host) <= reach(&kept.host) => {}
            _ => {
                by_port.insert(e.port, e);
            }
        }
    }
    by_port.into_values().collect()
}

/// The digits after the last `:`.
fn port_text(local: &str) -> Option<&str> {
    let (_, digits) = local.rsplit_once(':')?;
    (!digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())).then_some(digits)
}

fn words(line: &str) -> Vec<&str> {
    line.split(crate::js::is_space).filter(|w| !w.is_empty()).collect()
}

/// `parseInt`: the digits a string starts with.
fn leading_int(text: &str) -> Option<i64> {
    let (sign, rest) = match text.strip_prefix('-') {
        Some(r) => (-1, r),
        None => (1, text.strip_prefix('+').unwrap_or(text)),
    };
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    digits.parse::<i64>().ok().map(|n| n * sign)
}

/// `lsof -iTCP -sTCP:LISTEN -P -n`.
pub fn parse_lsof(output: &str, ports: &dyn Ports) -> Vec<ListeningPort> {
    let entries = output
        .split('\n')
        .skip(1)
        .filter_map(|line| {
            let parts = words(line);
            if parts.len() < 9 {
                return None;
            }
            let pid = leading_int(parts[1])?;
            let text = port_text(parts[8])?;
            Some(ListeningPort { port: text.parse().ok()?, pid, command: parts[0].into(), host: host_of(parts[8], text) })
        })
        .collect();
    unique_sorted(entries, ports)
}

/// `ss -ltnpH`; sockets of other users carry no process.
pub fn parse_ss(output: &str, ports: &dyn Ports) -> Vec<ListeningPort> {
    let Ok(process) = Regex::new(r#"\("([^"]+)",pid=([0-9]+)"#) else { return Vec::new() };
    let entries = output
        .split('\n')
        .filter_map(|line| {
            let parts = words(line);
            if parts.len() < 6 {
                return None;
            }
            let local = parts[3];
            let text = port_text(local)?;
            let rest = parts[5..].join(" ");
            let found = process.captures(&rest)?;
            Some(ListeningPort { port: text.parse().ok()?, pid: found[2].parse().ok()?, command: found[1].into(), host: host_of(local, text) })
        })
        .collect();
    unique_sorted(entries, ports)
}

/// The output of a probe, or `None` when it cannot run or stalls (it is killed).
pub(crate) async fn run_probe(command: &[&str], deadline: Duration) -> Option<String> {
    let (program, args) = command.split_first()?;
    let child = tokio::process::Command::new(program).args(args).stdin(Stdio::null()).stderr(Stdio::null()).stdout(Stdio::piped()).kill_on_drop(true).spawn().ok()?;
    let done = tokio::time::timeout(deadline, child.wait_with_output()).await.ok()?.ok()?;
    Some(String::from_utf8_lossy(&done.stdout).into_owned())
}

fn which(name: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?).map(|d| d.join(name)).find(|p| p.is_file())
}

#[derive(Clone, Copy)]
pub enum Format {
    Lsof,
    Ss,
}

/// The command that lists listening sockets with their process; none on Windows.
pub fn listening_probe() -> Option<(Vec<String>, Format)> {
    let fixed = Some(PathBuf::from("/usr/sbin/lsof")).filter(|p| p.exists());
    let path = |p: PathBuf| p.to_string_lossy().into_owned();
    if let Some(lsof) = which("lsof").or(fixed) {
        return Some((vec![path(lsof), "-iTCP".into(), "-sTCP:LISTEN".into(), "-P".into(), "-n".into()], Format::Lsof));
    }
    if cfg!(target_os = "linux") {
        return which("ss").map(|ss| (vec![path(ss), "-ltnpH".into()], Format::Ss));
    }
    None
}

#[derive(Default)]
struct Cache {
    ports: Vec<ListeningPort>,
    at: Option<Instant>,
}

/// `getListeningPorts`: one answer shared by the callers, kept for `max_age`.
#[derive(Default)]
pub struct ListeningPorts {
    cache: Mutex<Cache>,
    reading: tokio::sync::Mutex<()>,
}

impl ListeningPorts {
    fn fresh(&self, max_age: Duration) -> Option<Vec<ListeningPort>> {
        let cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        cache.at.filter(|at| at.elapsed() < max_age).map(|_| cache.ports.clone())
    }

    fn cached(&self) -> Vec<ListeningPort> {
        self.cache.lock().unwrap_or_else(|p| p.into_inner()).ports.clone()
    }

    pub async fn get(&self, max_age: Duration, cause: &str, ports: &dyn Ports) -> Vec<ListeningPort> {
        if let Some(hit) = self.fresh(max_age) {
            return hit;
        }
        let asked = Instant::now();
        let _turn = self.reading.lock().await;
        // Somebody read while this caller waited: that answer is for both.
        if self.cache.lock().unwrap_or_else(|p| p.into_inner()).at.is_some_and(|at| at >= asked) {
            return self.cached();
        }
        let Some((command, format)) = listening_probe() else { return self.cached() };
        ports.record_spawn("lsof", cause);
        let command: Vec<&str> = command.iter().map(String::as_str).collect();
        let Some(output) = run_probe(&command, PROBE_TIMEOUT).await else { return self.cached() };
        let found = match format {
            Format::Lsof => parse_lsof(&output, ports),
            Format::Ss => parse_ss(&output, ports),
        };
        let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        cache.ports = found.clone();
        cache.at = Some(asked);
        found
    }
}

/// The listening addresses of each tracked pid's process tree, from one port list.
pub async fn listeners_of<F, Fut>(pids: &[i64], ports: &[ListeningPort], tree_of: F) -> Vec<(i64, Vec<(String, u32)>)>
where
    F: Fn(i64) -> Fut,
    Fut: std::future::Future<Output = HashSet<i64>>,
{
    let mut out = Vec::new();
    for &pid in pids {
        let tree = tree_of(pid).await;
        out.push((pid, ports.iter().filter(|p| tree.contains(&p.pid)).map(|p| (p.host.clone(), p.port)).collect()));
    }
    out
}

/// Whether an address answers `/` with a web page: a 2xx in HTML, headers only.
pub async fn serves_html(host: &str, port: u32, timeout: Duration, ports: &dyn Ports) -> bool {
    let Ok(client) = crate::outbound_client::client_builder().redirect(reqwest::redirect::Policy::none()).no_proxy().timeout(timeout).build() else { return false };
    let Ok(res) = client.get(ports.listen_url(host, port)).header("accept", "text/html").send().await else { return false };
    let kind = res.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("");
    res.status().is_success() && Regex::new(r"(?i-u:\btext/html\b)").is_ok_and(|r| r.is_match(kind))
}

/// The last two path segments: a worktree's name without the home folder.
pub fn project_label(project_path: &str) -> String {
    let parts: Vec<&str> = project_path.split(['\\', '/']).filter(|p| !p.is_empty()).collect();
    let label = parts[parts.len().saturating_sub(2)..].join("/");
    if label.is_empty() { project_path.into() } else { label }
}

/// The listeners an agent has to avoid: system ports and our own left out.
pub fn ports_in_use(listeners: &[ListeningPort], owner_of: impl Fn(i64) -> Option<String>, own_port: f64) -> Vec<PortInUse> {
    let mut out: Vec<PortInUse> = listeners
        .iter()
        .filter(|l| l.port >= FIRST_USER_PORT && f64::from(l.port) != own_port)
        .map(|l| {
            let project = owner_of(l.pid).filter(|o| !o.is_empty()).map(|o| project_label(&o));
            PortInUse { port: l.port, host: l.host.clone(), command: l.command.clone(), project }
        })
        .collect();
    out.sort_by_key(|p| p.port);
    out
}

/// The first tracked tree to claim a pid names its project.
pub fn owners_from_trees(trees: &[(String, Vec<i64>)]) -> HashMap<i64, String> {
    let mut owners = HashMap::new();
    for (project, pids) in trees {
        for pid in pids {
            owners.entry(*pid).or_insert_with(|| project.clone());
        }
    }
    owners
}

/// `Number(env.BUN_PORT) || 3333`.
pub fn own_server_port(bun_port: Option<&str>) -> f64 {
    let text = bun_port.map_or("", crate::js::trim);
    let radix = [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)].iter().find_map(|(p, r)| text.strip_prefix(p).map(|d| (d, *r)));
    let n = match radix {
        Some((digits, r)) => u64::from_str_radix(digits, r).ok().map(|n| n as f64),
        None if text.chars().all(|c| c.is_ascii_digit() || "+-.eE".contains(c)) => text.parse().ok(),
        None if matches!(text, "Infinity" | "+Infinity") => Some(f64::INFINITY),
        None => None,
    };
    n.filter(|n| *n != 0.0 && !n.is_nan()).unwrap_or(3333.0)
}
