//! What to tell whoever opens the provider panel and finds the agent off. Pure:
//! the state is measured elsewhere.

use serde_json::{json, Map, Value};

use super::process::Probe;

pub struct DiagnosticInput<'a> {
    pub name: &'a str,
    /// The command as configured: it ends up in the hint.
    pub command: &'a str,
    /// The resolved executable.
    pub bin: Option<&'a str>,
    pub probe: Probe,
    pub connected: bool,
    pub protocol_version: u32,
    pub version_mismatch: Option<&'a VersionMismatch>,
}

/// The agent answered with a protocol version newer than ours.
#[derive(Clone, Debug, PartialEq)]
pub struct VersionMismatch {
    /// As the agent wrote it.
    pub agent_version: String,
    pub reason: String,
}

fn requirement(key: String, label: String, present: bool, hint: Option<String>) -> Value {
    let mut out = json!({ "key": key, "label": label, "present": present });
    if let (Some(hint), Some(map)) = (hint, out.as_object_mut()) {
        map.insert("hint".into(), hint.into());
    }
    out
}

/// The shape of `ProviderDiagnostic`. A handshake not done yet is not a fault:
/// it happens at the first turn.
pub fn build_diagnostic(input: DiagnosticInput) -> Value {
    let DiagnosticInput { name, command, bin, probe, connected, protocol_version, version_mismatch } = input;
    let requirements = vec![
        requirement(
            format!("{name}-binary"),
            format!("Eseguibile \"{command}\" disponibile"),
            probe.available || bin.is_some(),
            bin.is_none().then(|| format!("Installa \"{command}\" o dichiaralo in ACP_AGENTS")),
        ),
        requirement(
            format!("{name}-handshake"),
            "Handshake ACP completato".to_owned(),
            connected,
            (!connected).then(|| "Si negozia al primo messaggio".to_owned()),
        ),
        requirement(
            format!("{name}-protocol"),
            format!("Protocollo ACP v{protocol_version}"),
            version_mismatch.is_none(),
            version_mismatch.map(|mismatch| {
                format!(
                    "L'agente parla ACP v{}: aggiorna Topics o installa una versione dell'agente che parli v{protocol_version}",
                    mismatch.agent_version,
                )
            }),
        ),
    ];
    let ready = version_mismatch.is_none() && bin.is_some();
    let mut out = Map::new();
    out.insert("name".into(), name.into());
    out.insert("status".into(), if ready { "ready" } else { "unavailable" }.into());
    if let Some(path) = probe.path.as_deref().or(bin) {
        out.insert("binaryPath".into(), path.into());
    }
    if let Some(version) = probe.version {
        out.insert("version".into(), version.into());
    }
    out.insert("requirements".into(), requirements.into());
    if let Some(mismatch) = version_mismatch {
        out.insert("lastError".into(), mismatch.reason.as_str().into());
    }
    out.into()
}
