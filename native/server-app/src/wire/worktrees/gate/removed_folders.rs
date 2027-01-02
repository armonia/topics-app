//! `/api/removed-folders*`: Topics' own Trash for who has only the app (WORKTREE-09).
//! The owner's alone: no allowlist of the access gate names these routes.

use std::sync::Arc;

use axum::extract::Path;
use axum::routing::{get, post};
use axum::Router;
use serde_json::json;
use topics_server_core::{Ctx, Reply};
use topics_server_worktrees::api as wt;
use topics_server_worktrees::cleanup::disk::process_env;
use topics_server_worktrees::lifecycle::worktree_admin_dir;

use super::{has_system_trash, listed_own_trash, report_dir, restore_own_folder};
use crate::App;

fn fell(error: tokio::task::JoinError) -> axum::response::Response {
    eprintln!("[topics-trash] a request fell: {error}");
    Reply::error(500, "Internal Server Error")
}

/// A checkout git no longer knows: its project was moved or deleted while it was in there.
fn out_of_git(path: &std::path::Path) -> bool {
    path.join(".git").is_file() && !worktree_admin_dir(path).is_some_and(|admin| admin.exists())
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let weak = Arc::downgrade(app);
    // What is in there. The remotes are asked: off the async threads.
    let list = move || {
        let app = weak.upgrade();
        async move {
            let Some(app) = app else { return Reply::error(500, "Internal Server Error") };
            let listed = tokio::task::spawn_blocking(move || {
                // With no timer armed nothing deletes, and the note on disk is all there is.
                let clock = app.services.find::<wt::OwnTrashClock>().unwrap_or_default();
                listed_own_trash(&app.ctx.db, &wt::own_trash_dir(&process_env), &clock, &report_dir())
            })
            .await;
            // `own`: the folders go to Topics' own Trash here, so its section shows even empty.
            listed.map_or_else(fell, |folders| Reply::json(json!({ "own": !has_system_trash(), "folders": folders })))
        }
    };
    let restore = |Path(id): Path<String>| async move {
        match tokio::task::spawn_blocking(move || restore_own_folder(&id)).await {
            Ok(Ok(Some(path))) => Reply::json(json!({ "ok": true, "path": path.to_string_lossy(), "outOfGit": out_of_git(&path) })),
            Ok(Ok(None)) => Reply::error(404, "Nessuna cartella con questo nome nel cestino di Topics"),
            Ok(Err(why)) => Reply::error(409, &why),
            Err(error) => fell(error),
        }
    };
    Router::new().route("/api/removed-folders", get(list)).route("/api/removed-folders/{id}/restore", post(restore))
}
