//! The channels tied to a project, and who may see them
//! (`linked` of `server/routes/agent-channels.ts`).

use rusqlite::Connection;
use topics_server_core::{Ctx, DbError};
use topics_server_shared::services::{project_store, project_visibility};

pub struct Link {
    pub project_path: String,
    pub chat: String,
    /// The asker may see the project.
    pub seen: bool,
}

/// The linked channels of the live projects, as `device` sees them.
pub fn linked(db: &Connection, device: Option<&str>) -> Result<Vec<Link>, String> {
    let viewer = project_visibility::viewer(db, device).map_err(|e| e.to_string())?;
    let projects = project_store::list(db, None).map_err(|e| format!("the projects cannot be read: {e:?}"))?;
    Ok(projects
        .into_iter()
        .flat_map(|project| {
            let seen = viewer.sees(&serde_json::to_value(&project).unwrap_or_default());
            let path = project.path;
            project.channel_chats.into_iter().map(move |chat| Link { project_path: path.clone(), chat, seen })
        })
        .collect())
}

/// A live project has a channel.
pub fn any_linked(db: &Connection) -> rusqlite::Result<bool> {
    db.query_row("SELECT EXISTS (SELECT 1 FROM project_channels c JOIN projects p ON p.id = c.project_id WHERE p.archived = 0)", [], |r| r.get(0))
}

/// What [`crate::Request::links`] wants: read only for the routes that look at it.
pub async fn for_request(ctx: &Ctx, path: &str) -> Result<Vec<Link>, String> {
    if !matches!(path, "/api/agent-channels/column" | "/api/agent-channels/conversation") {
        return Ok(Vec::new());
    }
    let device = ctx.caller.device.clone();
    ctx.db.read(move |db| Ok(linked(db, device.as_deref()))).await.map_err(|e: DbError| e.to_string())?
}
