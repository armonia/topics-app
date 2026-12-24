//! `port-project-owner.ts`: whose process answers on a loopback port, and
//! whether it belongs to the caller's project.

use std::path::Path;
use std::time::Duration;

use async_trait::async_trait;
use topics_server_core::paths;

use crate::listening::run_probe;

/// `SPAWN_TIMEOUT.query`.
const QUERY_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq)]
pub struct PortListener {
    pub pid: i64,
    pub command: String,
}

#[async_trait]
pub trait PortOwnerDeps: Send + Sync {
    async fn find_listener(&self, port: u16) -> Option<PortListener>;
    async fn cwd_for_pid(&self, pid: i64) -> Option<String>;
}

#[derive(Debug, Clone, PartialEq)]
pub enum PortWarning {
    NoResponse { port: u16 },
    ForeignProject { port: u16, pid: i64, command: String, owner_cwd: String },
}

/// The explicit port of a loopback URL.
pub fn parse_loopback_port(url: &str) -> Option<u16> {
    let parsed = url::Url::parse(url).ok()?;
    if !matches!(parsed.host_str(), Some("localhost" | "127.0.0.1" | "::1" | "[::1]")) {
        return None;
    }
    parsed.port().filter(|p| *p > 0)
}

/// Either folder containing the other counts as the same project.
pub fn is_same_project(owner_cwd: &str, caller: &str) -> bool {
    if owner_cwd.is_empty() || caller.is_empty() {
        return false;
    }
    paths::is_inside(Path::new(owner_cwd), Path::new(caller)) || paths::is_inside(Path::new(caller), Path::new(owner_cwd))
}

pub async fn check_port_ownership(url: &str, caller_project: Option<&str>, deps: &dyn PortOwnerDeps) -> Option<PortWarning> {
    let port = parse_loopback_port(url)?;
    let Some(listener) = deps.find_listener(port).await else { return Some(PortWarning::NoResponse { port }) };
    let caller = caller_project.filter(|c| !c.is_empty())?;
    let owner_cwd = deps.cwd_for_pid(listener.pid).await.filter(|c| !c.is_empty())?;
    if is_same_project(&owner_cwd, caller) {
        return None;
    }
    Some(PortWarning::ForeignProject { port, pid: listener.pid, command: listener.command, owner_cwd })
}

pub fn format_port_warning(w: &PortWarning) -> String {
    match w {
        PortWarning::NoResponse { port } => format!("⚠ Nothing answers on port {port} right now. The page is likely blank or erroring; check that its dev server is running."),
        PortWarning::ForeignProject { port, pid, command, owner_cwd } => format!(
            "⚠ Port {port} is served by pid {pid} ({command}) from another project ({owner_cwd}), not the one this session is working in. You may be looking at the wrong app's dev server."
        ),
    }
}

/// The first line of `lsof -F` output that starts with `tag`.
pub(crate) fn field_of(output: &str, tag: char) -> Option<&str> {
    output.split('\n').find_map(|l| l.strip_prefix(tag)).filter(|v| !v.is_empty())
}

pub struct RealPortOwnerDeps;

#[async_trait]
impl PortOwnerDeps for RealPortOwnerDeps {
    async fn find_listener(&self, port: u16) -> Option<PortListener> {
        let at = format!("-iTCP:{port}");
        let out = run_probe(&["/usr/sbin/lsof", "-nP", &at, "-sTCP:LISTEN", "-Fpc"], QUERY_TIMEOUT).await?;
        let pid = field_of(&out, 'p')?.parse().ok()?;
        Some(PortListener { pid, command: field_of(&out, 'c').unwrap_or("").into() })
    }

    async fn cwd_for_pid(&self, pid: i64) -> Option<String> {
        let pid = pid.to_string();
        let out = run_probe(&["/usr/sbin/lsof", "-a", "-d", "cwd", "-Fn", "-p", &pid], QUERY_TIMEOUT).await?;
        out.split('\n').find_map(|l| l.strip_prefix('n')).map(String::from)
    }
}
