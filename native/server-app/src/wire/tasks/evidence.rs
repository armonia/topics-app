//! The card's preview, as `server-review` picks it, written on the connection of
//! the move that asked.

use std::sync::Arc;

use topics_server_core::rusqlite::Connection;
use topics_server_review::evidence::api::SharedPreviews;
use topics_server_review::ports::evidence::{DeliverySheetData, ImageShape, MediaPaths, TaskCards};
use topics_server_tasks::ports::Clock;
use topics_server_tasks::TaskService;

use super::around::not_wired;
use super::Board;
use crate::wire::review::ReviewHost;

/// `ReviewHost` answers what needs no database; the card is written here.
pub(super) struct OnCard<'a> {
    host: Arc<ReviewHost>,
    db: &'a Connection,
    board: &'a Board,
}

impl TaskCards for OnCard<'_> {
    fn file_exists(&self, path: &str) -> bool {
        self.host.file_exists(path)
    }
    fn image_shape(&self, path: &str) -> Option<ImageShape> {
        self.host.image_shape(path)
    }
    fn card_max_ratio(&self) -> f64 {
        self.host.card_max_ratio()
    }
    fn last_word_of_thread(&self, db: &Connection, task_id: &str) -> Option<String> {
        TaskService::new(db, self.board).thread_last_word(task_id)
    }
    fn review_note(&self, task_id: &str, content: &str) -> Result<(), String> {
        TaskService::new(self.db, self.board).note_for_review(task_id, content);
        Ok(())
    }
    fn duplicate_preview_note(&self, other_title: &str) -> String {
        self.host.duplicate_preview_note(other_title)
    }
    fn draws_sheets(&self) -> bool {
        true
    }
    fn render_sheet(&self, data: &DeliverySheetData) -> Result<String, String> {
        self.host.render_sheet(data)
    }
    fn write_sheet(&self, task_id: &str, svg: &str) -> Result<Option<String>, String> {
        self.host.write_sheet(task_id, svg)
    }
    fn set_sheet_preview(&self, task_id: &str, path: &str) -> Result<(), String> {
        let now = self.board.now();
        self.db
            .execute("UPDATE tasks SET preview_image = ?, updated_at = ? WHERE id = ?", [path, &now, task_id])
            .map(drop)
            .map_err(|e| e.to_string())
    }
    fn set_promoted_preview(&self, task_id: &str, path: &str) -> Result<(), String> {
        let now = self.board.now();
        self.db
            .execute(
                "UPDATE tasks SET preview_image = ?, preview_retired_at = NULL, preview_retired_reason = NULL, updated_at = ? WHERE id = ?",
                [path, &now, task_id],
            )
            .map(drop)
            .map_err(|e| e.to_string())
    }
}

impl MediaPaths for OnCard<'_> {
    fn is_delivery_sheet(&self, path: &str) -> bool {
        MediaPaths::is_delivery_sheet(&*self.host, path)
    }
    fn is_auto_captured(&self, path: &str) -> bool {
        self.host.is_auto_captured(path)
    }
    fn is_previewable(&self, path: &str) -> bool {
        self.host.is_previewable(path)
    }
}

impl Board {
    pub(super) fn card_previews<'a>(&'a self, db: &'a Connection) -> Option<SharedPreviews<OnCard<'a>, OnCard<'a>>> {
        let Some(host) = self.find::<ReviewHost>() else {
            not_wired("server-review::SharedPreviews (no ReviewHost)");
            return None;
        };
        let on = |host| OnCard { host, db, board: self };
        Some(SharedPreviews::new(on(host.clone()), on(host), 240))
    }
}
