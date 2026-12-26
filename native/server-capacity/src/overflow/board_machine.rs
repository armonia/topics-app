//! Which machine a board may point its cards at
//! (`server/services/board-dispatch-machine.ts`): this one, or a paired node
//! when the project has a git `origin` the node can find it by.

use serde::Serialize;

use super::text::{filled, trim};
use crate::ports::BoardMachines;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DispatchMachineRefusal {
    UnknownMachine,
    NotANode,
    NoGitOrigin,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DispatchMachineCheck {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<DispatchMachineRefusal>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

const FINE: DispatchMachineCheck = DispatchMachineCheck { ok: true, code: None, error: None };

fn refused(code: DispatchMachineRefusal, error: String) -> DispatchMachineCheck {
    DispatchMachineCheck { ok: false, code: Some(code), error: Some(error) }
}

/// `git remote get-url origin` of a checkout, or nothing when there is none.
async fn git_origin_of<M: BoardMachines>(machines: &M, path: &str) -> Result<Option<String>, String> {
    let (code, out) = machines.query(&["git", "-C", path, "remote", "get-url", "origin"]).await?;
    let out = String::from_utf8_lossy(&out);
    Ok(filled(Some(trim(&out))).filter(|_| code == 0).map(str::to_string))
}

/// `project_path` is the checkout of the board's project, or nothing when none is registered.
pub async fn check_dispatch_machine<M: BoardMachines>(machines: &M, machine_id: &str, project_path: Option<&str>) -> Result<DispatchMachineCheck, String> {
    let Some(machine) = machines.get(machine_id)? else {
        return Ok(refused(DispatchMachineRefusal::UnknownMachine, format!("Il computer \"{machine_id}\" non è tra quelli collegati."))); // allow-italian: text a person reads
    };
    if machine.id == machines.upsert_local()? {
        return Ok(FINE);
    }
    if filled(machine.base_url.as_deref()).is_none() {
        return Ok(refused(
            DispatchMachineRefusal::NotANode,
            format!("\"{}\" non è un computer abbinato: senza un indirizzo a cui rispondere non può eseguire le card.", machine.name), // allow-italian: text a person reads
        ));
    }
    let origin = match filled(project_path) {
        Some(path) => git_origin_of(machines, path).await?,
        None => None,
    };
    if origin.is_none() {
        return Ok(refused(
            DispatchMachineRefusal::NoGitOrigin,
            "Il progetto di questa board non ha un remote git \"origin\": il computer abbinato ritrova il progetto da quell'indirizzo, e senza le card resterebbero ferme per sempre.".into(), // allow-italian: text a person reads
        ));
    }
    Ok(FINE)
}
