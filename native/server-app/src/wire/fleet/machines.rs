//! The other computers: machines, pairing, health, disk space and the primary.
//!
//! `services` builds the state, `ports` gives the crate what belongs to other
//! areas, `routes*` answer HTTP and `timers` run the rounds. What no area gives
//! yet is named `not wired: <area>::<function>` where it would be used.

mod agents;
mod claim_run;
mod dependency_audit;
mod disk_map;
mod first_epoch;
mod memory;
pub(crate) mod ports;
pub(crate) mod road;
mod routes;
pub(crate) use routes::repository_key_of_folder;
mod routes_delegated;
mod routes_primary;
mod services;
mod stopped;
mod switch_run;
mod timers;
mod version;

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use crate::App;

pub(super) use services::Client;
pub use claim_run::{primary_claim, primary_claim_preview};
pub(crate) use first_epoch::paired_as_node;
pub use switch_run::{primary_order, primary_switch, switch_running};

pub(super) fn node_client(app: &App) -> Option<Arc<Client>> {
    app.services.find::<services::Machines>().map(|machines| machines.client.clone())
}

pub fn install(app: &Arc<App>) {
    services::install(app);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    match app.services.find::<services::Machines>() {
        Some(machines) => routes::router(machines),
        None => Router::new(),
    }
}

pub fn start(app: &Arc<App>) {
    if let Some(machines) = app.services.find::<services::Machines>() {
        timers::start(&machines);
    }
    dependency_audit::start(app);
}

#[cfg(test)]
mod tests {
    use topics_server_core::{Db, SOLE_WRITER};
    use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};
    use topics_server_fleet::api::machine::MachineStore;

    /// The `ON DELETE SET NULL` of `topics` and `tasks` reaches the authorizer as
    /// a write to tables the fleet crate does not own: without Bun this process
    /// owns every table, and the delete goes through.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_machine_is_deleted_with_the_real_schema_of_the_sole_writer() {
        let dir = std::env::temp_dir().join(format!("fleet-delete-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        let options = OpenOptions { data_dir: dir.clone(), migrations: MigrationSource::default(), retired: false, fenced: false };
        let database = Database::open(&options, &SystemEnv).expect("schema");
        let path = database.opened().path.clone();
        database.close(&SystemEnv).expect("close");

        let store = MachineStore::new(Db::new(Some(path), [SOLE_WRITER.to_string()]), dir.clone(), std::sync::Arc::new(super::ports::Cpu));
        let node = store.upsert_node("node.test:3333", "node", "https://node.test:3333", None).await.expect("node");
        assert!(store.delete(node.id.as_str().expect("id")).await.expect("delete"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The security alerts on the real board: one card per cause, a repeat adds
    /// none, a green check closes it.
    #[tokio::test(flavor = "multi_thread")]
    async fn an_alert_card_is_opened_once_and_closed_on_the_board() {
        use topics_server_fleet::ports::machine::{AlertBoard, AlertCard};
        let app = crate::wire::nodes::test_app("alerts");
        let alerts = super::ports::Alerts(std::sync::Arc::downgrade(&app));
        let card = || AlertCard {
            project_id: "p".into(),
            title: "node: firewall is off".into(),
            detail: "firewall is off".into(),
            fingerprint: "security:m:firewall".into(),
            idempotency_key: "security:m:firewall@1".into(),
            description: "d".into(),
            bar: "b".into(),
            stay_local_reason: "r".into(),
        };
        alerts.open_card(card()).await.expect("open");
        alerts.open_card(card()).await.expect("repeat");
        let open = alerts.open_alert_cards("p", "security:").await.expect("list");
        assert_eq!(open.len(), 1);
        alerts.close_card("p", &open[0].0, "Back to ok: on").await.expect("close");
        assert!(alerts.open_alert_cards("p", "security:").await.expect("list").is_empty());
    }
}
