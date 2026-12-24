//! `server/lib/project-identity.ts`: the two persisted names of one registered
//! project, the store id and the board id.

use std::collections::HashMap;

use topics_server_core::rusqlite::{Connection, OptionalExtension};

use crate::ports::BoardIds;

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalProjectIdentity {
    pub store_id: String,
    pub board_id: String,
    pub aliases: Vec<String>,
}

/// A request-scoped resolver: a board id costs one scan of the catalogue.
pub struct ProjectIdentityResolver<'a> {
    db: &'a Connection,
    ids: &'a dyn BoardIds,
    catalog: HashMap<String, CanonicalProjectIdentity>,
    catalogue_loaded: bool,
}

impl<'a> ProjectIdentityResolver<'a> {
    pub fn new(db: &'a Connection, ids: &'a dyn BoardIds) -> Self {
        Self { db, ids, catalog: HashMap::new(), catalogue_loaded: false }
    }

    fn remember(&mut self, store_id: String, path: &str) -> CanonicalProjectIdentity {
        let board_id = self.ids.project_id_for_path(path);
        let aliases = if store_id == board_id { vec![board_id.clone()] } else { vec![board_id.clone(), store_id.clone()] };
        let identity = CanonicalProjectIdentity { store_id, board_id, aliases };
        for alias in &identity.aliases {
            self.catalog.insert(alias.clone(), identity.clone());
        }
        identity
    }

    fn look_up(&mut self, project_id: &str) -> topics_server_core::rusqlite::Result<Option<CanonicalProjectIdentity>> {
        let row = |r: &topics_server_core::rusqlite::Row<'_>| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?));
        let direct = self.db.query_row("SELECT id, path FROM projects WHERE id = ?", [project_id], row).optional()?;
        if let Some((id, path)) = direct {
            return Ok(Some(self.remember(id, &path)));
        }
        if !self.catalogue_loaded {
            self.catalogue_loaded = true;
            let db = self.db;
            let mut statement = db.prepare("SELECT id, path FROM projects")?;
            let rows = statement.query_map([], row)?.collect::<Result<Vec<_>, _>>()?;
            for (id, path) in rows {
                self.remember(id, &path);
            }
            return Ok(self.catalog.get(project_id).cloned());
        }
        Ok(None)
    }

    pub fn resolve(&mut self, project_id: &str) -> CanonicalProjectIdentity {
        if let Some(known) = self.catalog.get(project_id) {
            return known.clone();
        }
        // Reduced schemas have no project catalogue: the literal boundary stays.
        if let Ok(Some(found)) = self.look_up(project_id) {
            return found;
        }
        let literal = CanonicalProjectIdentity {
            store_id: project_id.to_string(),
            board_id: project_id.to_string(),
            aliases: vec![project_id.to_string()],
        };
        self.catalog.insert(project_id.to_string(), literal.clone());
        literal
    }
}

pub fn canonical_project_identity(db: &Connection, ids: &dyn BoardIds, project_id: &str) -> CanonicalProjectIdentity {
    ProjectIdentityResolver::new(db, ids).resolve(project_id)
}

pub fn project_alias_placeholders(identity: &CanonicalProjectIdentity) -> String {
    vec!["?"; identity.aliases.len()].join(",")
}

/// The checkout of a project, given either of its two names.
pub fn project_path_of_any_id(
    db: &Connection,
    ids: &dyn BoardIds,
    get_path: impl FnOnce(&str) -> Option<String>,
    project_id: &str,
) -> Option<String> {
    get_path(&canonical_project_identity(db, ids, project_id).store_id)
}
