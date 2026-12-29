//! `worktreeManager.delete(id, { toTrash: folderTrash(db) })`, the dispatcher's
//! removal of a worktree (`boot/dispatcher.ts`): the manager takes branch and
//! row, and the folder goes to the Trash (the system's, or Topics' own).

use std::sync::Arc;

use topics_server_core::Db;
use topics_server_dispatcher::ports::{PortError, PortResult};
use topics_server_worktrees::api::{FolderOrigin, TrashDoor, WorktreeManager};

use crate::wire::tasks_api::host::card::to_trash;

pub(super) fn delete(db: &Db, manager: Arc<WorktreeManager>, id: &str) -> impl FnOnce() -> PortResult<()> + Send + 'static {
    let row = db.read_blocking(|c| {
        c.query_row(
            "SELECT w.abs_path, w.branch_name, p.path FROM worktrees w LEFT JOIN projects p ON p.id = w.project_id WHERE w.id = ?",
            [id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?)),
        )
    });
    let trash = crate::wire::worktrees::trash_door(db);
    let id = id.to_string();
    move || delete_to_trash(&manager, &id, row.ok(), &trash)
}

fn delete_to_trash(manager: &WorktreeManager, id: &str, row: Option<(String, Option<String>, Option<String>)>, trash: &TrashDoor) -> PortResult<()> {
    let refused = std::cell::RefCell::new(None);
    let door = row.and_then(|(folder, branch, repo)| Some((folder, FolderOrigin { repo: Some(repo?), branch, task: None, worktree_id: Some(id.to_string()) })));
    let take = || {
        let (folder, origin) = door.as_ref()?;
        refused.replace(to_trash(trash, origin, folder));
        refused.borrow().clone()
    };
    let take = door.is_some().then_some(&take as &dyn Fn() -> Option<String>);
    manager.delete_unless_held(id, Default::default(), &|| None, take).map_err(|e| PortError::new(e.to_string()))?;
    match refused.into_inner() {
        Some(why) => Err(PortError::new(why)),
        None => Ok(()),
    }
}
