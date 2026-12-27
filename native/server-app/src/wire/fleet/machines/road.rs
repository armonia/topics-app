//! The road to a paired node for the other areas: the client of this server and
//! what it needs to know of a machine.

use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;

use topics_server_core::rusqlite::OptionalExtension;
use topics_server_fleet::api::machine::MachineCapabilities;

use super::ports::{is_cloud_base_url, node_token};
use super::services::{Client, Machines};
use crate::App;

/// A paired node that answered its last heartbeat.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct OnlineNode {
    pub id: String,
    pub name: String,
    pub slots: i64,
}

#[derive(Clone)]
pub(crate) struct NodeRoad(Arc<Machines>);

impl NodeRoad {
    pub fn of(app: &App) -> Option<Self> {
        app.services.find::<Machines>().map(Self)
    }

    pub fn client(&self) -> &Client {
        &self.0.client
    }

    pub fn app_data_dir(&self) -> &Path {
        &self.0.app_data_dir
    }

    #[cfg(test)]
    pub fn store(&self) -> &topics_server_fleet::api::machine::MachineStore {
        &self.0.store
    }

    #[cfg(test)]
    pub fn state_dir(&self) -> &Path {
        &self.0.state_dir
    }

    /// In the order of the machine list. The cloud machine is not one: it has no
    /// door for a bare run.
    pub fn online(&self) -> Result<Vec<OnlineNode>, String> {
        let rows: Vec<(OnlineNode, String)> = self
            .0
            .db
            .read_blocking(|c| {
                c.prepare("SELECT id, name, COALESCE(slots, 1), base_url FROM machines WHERE status = 'online' AND COALESCE(base_url, '') <> '' ORDER BY last_heartbeat_at DESC")?
                    .query_map([], |r| Ok((OnlineNode { id: r.get(0)?, name: r.get(1)?, slots: r.get(2)? }, r.get(3)?)))?
                    .collect()
            })
            .map_err(|e| e.to_string())?;
        Ok(rows.into_iter().filter(|(_, url)| !is_cloud_base_url(url)).map(|(node, _)| node).collect())
    }

    /// The online ones that reported this tool with their last capabilities.
    pub async fn online_with(&self, tool: &str) -> Result<HashSet<String>, String> {
        let online: HashSet<String> = self.online()?.into_iter().map(|n| n.id).collect();
        let machines = self.0.store.list().await.map_err(|e| e.to_string())?;
        let has = |caps: &MachineCapabilities| caps.tools.iter().any(|t| t == tool);
        Ok(machines.into_iter().filter(|m| m.capabilities.as_ref().is_some_and(has)).filter_map(|m| m.id.as_str().map(str::to_owned)).filter(|id| online.contains(id)).collect())
    }

    fn column(&self, machine_id: &str, column: &'static str) -> Result<Option<String>, String> {
        let sql = format!("SELECT {column} FROM machines WHERE id = ?");
        let found = self.0.db.read_blocking(|c| c.query_row(&sql, [machine_id], |r| r.get::<_, Option<String>>(0)).optional());
        found.map(|v| v.flatten().filter(|v| !v.is_empty())).map_err(|e| e.to_string())
    }

    /// `Ok(None)`: the machine was unpaired.
    pub fn base_url_of(&self, machine_id: &str) -> Result<Option<String>, String> {
        self.column(machine_id, "base_url")
    }

    pub fn name_of(&self, machine_id: &str) -> String {
        self.column(machine_id, "name").ok().flatten().unwrap_or_else(|| machine_id.to_string())
    }

    pub fn token_of(&self, machine_id: &str) -> Option<String> {
        node_token(&self.0.state_dir, machine_id)
    }
}
