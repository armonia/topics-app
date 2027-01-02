//! The primary that was replaced while it was away (`primary-replaced.ts`): a
//! node answers `stale_primary_epoch`, and this server writes nothing more.

use std::sync::Arc;

use serde_json::Value;

use super::fence::Fence;
use super::fsx;
use super::markers::{read_retired, write_retired, RetiredPhase, RetiredState};
use super::order::Order;
use super::role::STALE_EPOCH_CODE;

pub struct ReplacedDeps {
    pub fence: Arc<Fence>,
    /// The node behind a URL, only when this server paired it: `(id, name)`.
    pub machine_for: Box<dyn Fn(&str) -> Option<(String, String)> + Send + Sync>,
    /// Stops the replica of the DB; why it failed, or `None`.
    pub stop_replica: Option<Box<dyn Fn() -> Option<String> + Send + Sync>>,
    pub now: Box<dyn Fn() -> String + Send + Sync>,
    pub log: Box<dyn Fn(&str) + Send + Sync>,
}

/// The node the call went to: the same origin and a path at or under its base.
pub fn node_for_url<'a, T>(nodes: &'a [T], base_url: impl Fn(&T) -> &str, url: &str) -> Option<&'a T> {
    nodes.iter().find(|m| {
        let base = base_url(m).trim_end_matches('/');
        url == base || url.strip_prefix(base).is_some_and(|rest| rest.starts_with('/') || rest.starts_with('?'))
    })
}

/// The reaction to a 409 from a node. Setting the DB aside cannot be undone, so
/// only a paired node may trigger it, with a higher epoch and the person's signed
/// order for it: a node can be told anything by whoever holds its token.
pub fn retire_on_stale_answer(deps: &ReplacedDeps, url: &str, body: &Value) -> Option<RetiredState> {
    if body.get("code").and_then(Value::as_str) != Some(STALE_EPOCH_CODE) {
        return None;
    }
    let role = deps.fence.role();
    let epoch = body.get("epoch").and_then(fsx::integer).filter(|e| *e > role.epoch())?;
    let app_data = deps.fence.app_data_dir();
    if !role.is_primary() || read_retired(app_data).is_some() {
        return None;
    }
    let Some((node_id, node_name)) = (deps.machine_for)(url) else {
        (deps.log)(&format!("[primary] a server that is not a paired node answered at epoch {epoch}, above this server's {}: ignored", role.epoch()));
        return None;
    };
    let primary = body.get("primary").and_then(Value::as_str).filter(|p| !p.is_empty()).unwrap_or(&node_id).to_string();
    let order = body.get("proof").and_then(|p| serde_json::from_value::<Order>(p.clone()).ok());
    if !role.vouches(epoch, &primary, order.as_ref()) {
        (deps.log)(&format!(
            "[primary] {node_name} answered at epoch {epoch}, above this server's {}, with no signature of the person that this computer trusts: ignored, \
             this server stays the primary. If you claimed it there, check that computer before writing here, and add its public key to the peer-keys file of this one",
            role.epoch()
        ));
        return None;
    }
    if let Some(order) = &order {
        role.record_order(order);
    }
    // The primary the person named, which is not always the node that answered.
    let (id, name) = if primary == node_id { (node_id, node_name) } else { (primary.clone(), primary) };
    let marker = RetiredState { epoch, to_machine_id: id, to_name: Some(name.clone()), at: (deps.now)(), phase: RetiredPhase::PendingSetAside };
    // The marker first: a crash right after it still boots as a secondary.
    let written = write_retired(app_data, &marker);
    if let Err(error) = &written {
        (deps.log)(&format!("[primary] the retired marker could not be written ({error}): writes stay refused until a person looks"));
    }
    deps.fence.set(Some(marker.clone()));
    (deps.log)(&format!(
        "[primary] {name} answered at epoch {epoch}, above this server's {}: the primary was claimed while this server was away, writes are refused",
        role.epoch()
    ));
    if let Some(why) = deps.stop_replica.as_ref().and_then(|stop| stop()) {
        (deps.log)(&format!("[primary] the replica of the DB did not stop ({why}): stop it by hand before it publishes again"));
    }
    // Without the marker a restart would boot back as the primary: stay up, fenced.
    if written.is_ok() {
        deps.fence.host().restart_server();
    }
    Some(marker)
}
