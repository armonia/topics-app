//! `port-squatter.ts`: is whoever answers on our own port really us? An
//! explicit IPv4 bind of another program wins over our IPv6 one.

use std::time::Duration;

use async_trait::async_trait;
use serde_json::Value;

use crate::listening::run_probe;
use crate::port_owner::field_of;

pub const PROBE_ROUTE: &str = "/api/system/presence";

#[derive(Debug, Clone, PartialEq)]
pub enum PortVerdict {
    Ours,
    Stranger { pid: Option<i64>, command: Option<String> },
    /// Nobody answers on IPv4.
    Silence,
    Unknown { why: String },
}

pub struct Answer {
    pub ok: bool,
    pub body: String,
}

#[async_trait]
pub trait ProbePortDeps: Send + Sync {
    /// A GET; `None` when nobody answers. `Err`: the probe itself failed.
    async fn ask(&self, url: &str) -> Result<Option<Answer>, String>;
    /// Who listens on that IPv4 port.
    async fn holder(&self, port: u16) -> Option<(i64, Option<String>)>;
    fn own_pid(&self) -> i64;
}

/// Judged by the shape of the answer, never by its status.
pub fn is_our_response(body: &str) -> bool {
    serde_json::from_str::<Value>(body)
        .is_ok_and(|v| v.get("openSessions").is_some_and(Value::is_number) && v.get("workingSessions").is_some_and(Value::is_number))
}

pub async fn probe_port(port: u16, deps: &dyn ProbePortDeps) -> PortVerdict {
    let mut answer = None;
    // HTTPS first, as in production; a clear server answers the second.
    for scheme in ["https", "http"] {
        match deps.ask(&format!("{scheme}://127.0.0.1:{port}{PROBE_ROUTE}")).await {
            Ok(found) => answer = found,
            Err(why) => return PortVerdict::Unknown { why },
        }
        if answer.is_some() {
            break;
        }
    }
    let Some(answer) = answer else { return PortVerdict::Silence };
    if is_our_response(&answer.body) {
        return PortVerdict::Ours;
    }
    let holder = deps.holder(port).await;
    if holder.as_ref().is_some_and(|(pid, _)| *pid == deps.own_pid()) {
        return PortVerdict::Unknown { why: "risponde questo stesso processo con un corpo inatteso".into() };
    }
    match holder {
        Some((pid, command)) => PortVerdict::Stranger { pid: Some(pid), command },
        None => PortVerdict::Stranger { pid: None, command: None },
    }
}

/// The log line, in the words Bun writes.
pub fn verdict_message(port: u16, verdict: &PortVerdict) -> Option<String> {
    match verdict {
        PortVerdict::Ours | PortVerdict::Silence => None,
        PortVerdict::Unknown { why } => Some(format!("[porta] non ho potuto verificare chi risponde su :{port}. Motivo: {why}")),
        PortVerdict::Stranger { pid, command } => {
            let who = match pid {
                Some(pid) => format!("pid {pid}{}", command.as_ref().filter(|c| !c.is_empty()).map_or_else(String::new, |c| format!(" ({c})"))),
                None => "un processo che non sono riuscito a identificare".into(),
            };
            Some(format!(
                "[porta] ⚠ SULLA 127.0.0.1:{port} RISPONDE QUALCUN ALTRO: {who}.\n\
                 [porta]   Topics ascolta su *:{port} in IPv6, ma un bind IPv4 esplicito e' piu'\n\
                 [porta]   specifico e si prende le connessioni: l'app parlera' con LUI, non con noi.\n\
                 [porta]   Il sintomo e' «ci mette un sacco a connettersi» e una finestra che non si\n\
                 [porta]   aggiorna piu'. Chiudi quel processo, o spostalo su un'altra porta."
            ))
        }
    }
}

pub struct RealProbeDeps {
    pub own_pid: i64,
}

#[async_trait]
impl ProbePortDeps for RealProbeDeps {
    async fn ask(&self, url: &str) -> Result<Option<Answer>, String> {
        let client = crate::outbound_client::client_builder().danger_accept_invalid_certs(true).no_proxy().timeout(Duration::from_secs(3)).build().map_err(|e| e.to_string())?;
        let Ok(res) = client.get(url).send().await else { return Ok(None) };
        let ok = res.status().is_success();
        Ok(res.text().await.ok().map(|body| Answer { ok, body }))
    }

    async fn holder(&self, port: u16) -> Option<(i64, Option<String>)> {
        let at = format!("-iTCP@127.0.0.1:{port}");
        let out = run_probe(&["/usr/sbin/lsof", "-nP", &at, "-sTCP:LISTEN", "-Fpc"], Duration::from_secs(3)).await?;
        let pid = field_of(&out, 'p')?.parse().ok()?;
        Some((pid, field_of(&out, 'c').map(String::from)))
    }

    fn own_pid(&self) -> i64 {
        self.own_pid
    }
}
