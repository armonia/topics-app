//! `POST /__daemon/primary-claim` (`primary-claim-trigger.ts`): a person takes
//! the primary from a computer that is gone. One claim at a time.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_fleet::ports::primary::Secrets as _;
use topics_server_fleet::primary::claim::{claim_primary, claim_settings_from_env, commit_with, preview_claim, ClaimDeps, ClaimLease};
use topics_server_fleet::primary::holder::LEASE_HOLDER_FILE;
use topics_server_fleet::primary::lease::{runtime_from_env, Runtime};
use topics_server_fleet::primary::markers::RetiredPhase;
use topics_server_fleet::primary::order::Order;
use topics_server_fleet::primary::switch::Switch;

use super::ports;
use super::routes_primary::receive_checks;
use super::services::{server_version, Machines};
use crate::wire::restart::Restarter;
use crate::App;

static RUNNING: AtomicBool = AtomicBool::new(false);

struct Running;

impl Drop for Running {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::SeqCst);
    }
}

fn refused(status: u16, code: &str, error: &str) -> (u16, Value) {
    (status, json!({ "ok": false, "outcome": "refused", "code": code, "error": error }))
}

/// The claim runs on a task of its own: a caller that goes away must not leave
/// the lease taken and the restore half done.
pub async fn primary_claim(app: Arc<App>, body: HashMap<String, Value>, order: Order) -> (u16, Value) {
    if RUNNING.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
        return refused(409, "claim_in_progress", "a claim is running");
    }
    let running = Running;
    let force = body.get("force") == Some(&Value::Bool(true));
    let done = tokio::spawn(async move {
        let _running = running;
        claim(app, force, order).await
    });
    done.await.unwrap_or_else(|error| refused(500, "error", &format!("the claim stopped: {error}")))
}

/// What a claim would bring: shares the one-at-a-time flag, so that a preview
/// never runs over a claim.
pub async fn primary_claim_preview(app: Arc<App>) -> (u16, Value) {
    if RUNNING.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
        return refused(409, "claim_in_progress", "a claim is running");
    }
    let running = Running;
    let done = tokio::task::spawn_blocking(move || {
        let _running = running;
        // A switch that stayed uncertain left this server aside: its way back is the reclaim.
        if app.services.find::<Machines>().and_then(|m| m.fence.state()).is_some_and(|f| matches!(f.phase, RetiredPhase::Uncertain | RetiredPhase::Sent)) {
            return refused(409, "retired_uncertain", "a switch from this computer stayed uncertain: check the other one, then take the primary back (bun run primary reclaim)");
        }
        let deps = match claim_deps(&app, None, None) {
            Ok(deps) => deps,
            Err(answer) => return answer,
        };
        let report = preview_claim(&deps);
        let status = if report["ok"] == true { 200 } else { 409 };
        (status, report)
    });
    done.await.unwrap_or_else(|error| refused(500, "error", &format!("the preview stopped: {error}")))
}

fn claim_deps(app: &Arc<App>, lease: Option<ClaimLease>, order: Option<Order>) -> Result<ClaimDeps, (u16, Value)> {
    let Some(m) = app.services.find::<Machines>() else {
        return Err(refused(503, "unavailable", "the primary role is not wired on this server"));
    };
    let env = ports::lease_settings();
    let switch = match Switch::new(Arc::new(ports::InstanceList)) {
        Ok(switch) => switch,
        Err(error) => return Err(refused(503, "unavailable", &error)),
    };
    let secrets = ports::SecretFiles(m.app.clone());
    let fence = m.fence.clone();
    Ok(ClaimDeps {
        role: m.role.clone(),
        lease,
        hostname: topics_server_fleet::machine::host::hostname(),
        version: server_version(&m.root),
        state_dir: m.state_dir.clone(),
        receive: receive_checks(&m),
        commit: commit_with(switch),
        settings: claim_settings_from_env(&env),
        read_secret: Box::new(move |name| secrets.read(name)),
        restart: Box::new(move || fence.host().restart_server()),
        log: |line| eprintln!("{line}"),
        order,
    })
}

async fn claim(app: Arc<App>, force: bool, order: Order) -> (u16, Value) {
    let Some(m) = app.services.find::<Machines>() else {
        return refused(503, "unavailable", "the primary role is not wired on this server");
    };
    // A restore nothing applies would leave the lease here and nobody serving.
    if app.services.find::<Restarter>().is_none() {
        return refused(501, "not_wired", "not wired: restart (this server cannot restart itself to restore the primary)");
    }
    let env = ports::lease_settings();
    let holder_file = m.app_data_dir.join(LEASE_HOLDER_FILE);
    let lease = match runtime_from_env(&env, Arc::new(ports::SecretFiles(m.app.clone()))) {
        Runtime::Off => None,
        Runtime::Broken { problem, .. } => {
            let error = format!("the primary lease settings are incomplete ({problem}): a claim never goes around the lease");
            return refused(409, "lease_config_broken", &error);
        }
        Runtime::On { store, clocks } => Some(ClaimLease::new(store, clocks, holder_file)),
    };
    let deps = match claim_deps(&app, lease, Some(order)) {
        Ok(deps) => deps,
        Err(answer) => return answer,
    };
    let report = claim_primary(Arc::new(deps), force).await;
    let status = if report["ok"] == true { 200 } else { 409 };
    (status, report)
}
