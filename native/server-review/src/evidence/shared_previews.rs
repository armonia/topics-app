//! Delivery-preview bookkeeping: what counts as evidence, the sheet, duplicates
//! and the carousel images.
//!
//! Every function here runs off the async threads. All of it is best effort: a
//! failure leaves the card as it was.

use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};
use std::time::SystemTime;

use md5::{Digest, Md5};
use serde::Serialize;
use topics_server_core::js;
use topics_server_core::rusqlite::{self, types::FromSql, Connection, OptionalExtension, Row};

use super::text::{base_name, is_match, is_space, js_regexes, to_fixed, trim, units};
use super::zone_check::string_list;
use crate::ports::evidence::{DeliverySheetData, ImageShape, MediaPaths, PortResult, TaskCards};

js_regexes! {
    // `svg` is the diagram: the preview of a delivery with nothing to photograph.
    PREVIEWABLE_MEDIA = r"\.(png|jpe?g|gif|webp|svg|webm|mp4|mov)$", "i";
    VIDEO_MEDIA = r"\.(webm|mp4|mov)$", "i";
    LIST_START = r"\n\s*(?:[-*•]\s+|\d+[.)]\s+)", "";
}

/// How many images a card's carousel holds; more is an archive, and that is the thread.
const PREVIEW_SLIDES_MAX: usize = 8;
const MAX_DIGEST_BYTES: u64 = 16 * 1024 * 1024;

/// The paths a card's retirement has already rejected (`tasks.preview_rejected`).
/// An unreadable column counts as "nothing rejected".
pub fn rejected_paths(raw: Option<&str>) -> Vec<String> {
    string_list(raw).unwrap_or_default()
}

/// A file path the card can serve: on Windows it starts with a drive, not with `/`.
fn is_absolute_media(path: &str) -> bool {
    path.starts_with('/') || (cfg!(windows) && std::path::Path::new(path).has_root())
}

/// The other card carrying the same image, byte for byte.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DuplicatePreview {
    pub id: String,
    pub text: String,
    pub path: String,
}

pub struct SharedPreviews<C, M> {
    cards: C,
    media: M,
    /// `DESCRIPTION_PREVIEW_CHARS`, in code points as SQLite's `substr` counts.
    description_chars: usize,
    /// MD5 by path, valid for the size and time it was read at.
    digests: Mutex<HashMap<String, (u64, SystemTime, String)>>,
}

/// A column by name; `None` when it is NULL, of another type, or missing in an old schema.
fn column<T: FromSql>(row: &Row<'_>, name: &str) -> Option<T> {
    row.get::<_, Option<T>>(name).ok().flatten()
}

struct CardRow {
    status: Option<String>,
    preview_image: Option<String>,
    preview_rejected: Option<String>,
    text: Option<String>,
    branch: Option<String>,
    commit: Option<String>,
    files_changed: Option<i64>,
    insertions: Option<i64>,
    deletions: Option<i64>,
    uncommitted_files: Option<i64>,
}

fn card_row(db: &Connection, task_id: &str) -> PortResult<Option<CardRow>> {
    let read = |row: &Row<'_>| {
        Ok(CardRow {
            status: column(row, "status"),
            preview_image: column(row, "preview_image"),
            preview_rejected: column(row, "preview_rejected"),
            text: column(row, "text"),
            branch: column(row, "delivery_branch"),
            commit: column(row, "delivery_commit"),
            files_changed: column(row, "delivery_files_changed"),
            insertions: column(row, "delivery_insertions"),
            deletions: column(row, "delivery_deletions"),
            uncommitted_files: column(row, "delivery_uncommitted_files"),
        })
    };
    db.query_row("SELECT * FROM tasks WHERE id = ?", [task_id], read).optional().map_err(said)
}

fn said(error: rusqlite::Error) -> String {
    error.to_string()
}

fn strings(db: &Connection, sql: &str, id: &str) -> PortResult<Vec<String>> {
    let mut query = db.prepare_cached(sql).map_err(said)?;
    let rows = query.query_map([id], |r| r.get(0)).map_err(said)?;
    rows.collect::<Result<_, _>>().map_err(said)
}

impl<C: TaskCards, M: MediaPaths> SharedPreviews<C, M> {
    pub fn new(cards: C, media: M, description_chars: usize) -> Self {
        Self { cards, media, description_chars, digests: Mutex::default() }
    }

    /// The board card would show only the top of an image this tall. A shape that
    /// cannot be measured passes.
    fn too_tall_for_card(&self, path: &str) -> Option<ImageShape> {
        if is_match(&VIDEO_MEDIA, path) {
            return None;
        }
        self.cards.image_shape(path).filter(|shape| shape.ratio > self.cards.card_max_ratio())
    }

    /// The card's row, only while the card is in review with nobody's evidence on
    /// it: an empty frame or a sheet we drew.
    fn blind_card(&self, db: &Connection, task_id: &str) -> PortResult<Option<CardRow>> {
        Ok(card_row(db, task_id)?.filter(|row| {
            let current = trim(row.preview_image.as_deref().unwrap_or_default());
            row.status.as_deref() == Some("review") && (current.is_empty() || self.media.is_delivery_sheet(current))
        }))
    }

    /// Draws the sheet of a card in review with no evidence, over nothing or over
    /// an earlier sheet. The retirement of a preview stays on: a sheet is not new evidence.
    pub fn ensure_delivery_sheet(&self, db: &Connection, task_id: &str) {
        if self.cards.draws_sheets() {
            let _ = self.draw_sheet(db, task_id);
        }
    }

    fn draw_sheet(&self, db: &Connection, task_id: &str) -> PortResult<()> {
        let Some(row) = self.blind_card(db, task_id)? else { return Ok(()) };
        let steps = strings(db, "SELECT status FROM tasks WHERE parent_task_id = ? AND COALESCE(archived, 0) = 0", task_id)?;
        let data = DeliverySheetData {
            task_id: task_id.to_owned(),
            title: row.text.unwrap_or_default(),
            branch: row.branch,
            commit: row.commit,
            files_changed: row.files_changed,
            insertions: row.insertions,
            deletions: row.deletions,
            uncommitted_files: row.uncommitted_files,
            subtasks_total: steps.len(),
            subtasks_done: steps.iter().filter(|status| *status == "done").count(),
            labels: strings(db, "SELECT label FROM task_labels WHERE task_id = ? ORDER BY label", task_id)?,
            summary: self.cards.last_word_of_thread(db, task_id),
            has_delivery_summary: self.cards.has_delivery_this_turn(db, task_id),
        };
        let svg = self.cards.render_sheet(&data)?;
        match self.cards.write_sheet(task_id, &svg)?.filter(|path| !path.is_empty()) {
            Some(path) => self.cards.set_sheet_preview(task_id, &path),
            None => Ok(()),
        }
    }

    /// Puts the newest attachment that can be shown on a card in review with no
    /// preview of its own; without one, draws the sheet.
    pub fn promote_review_preview(&self, db: &Connection, task_id: &str) {
        let _ = self.promote(db, task_id);
    }

    fn promote(&self, db: &Connection, task_id: &str) -> PortResult<()> {
        let Some(row) = self.blind_card(db, task_id)? else { return Ok(()) };
        // What was rejected does not come back from the comment that carried it.
        let already_rejected = rejected_paths(row.preview_rejected.as_deref());
        let attached = strings(db, "SELECT media FROM task_comments WHERE task_id = ? AND media IS NOT NULL ORDER BY created_at DESC LIMIT 10", task_id)?;
        let mut too_tall: Option<(String, ImageShape)> = None;
        for path in attached.iter().filter_map(|media| string_list(Some(media))).flatten() {
            if !is_absolute_media(&path) || !is_match(&PREVIEWABLE_MEDIA, &path) || already_rejected.contains(&path) || !self.cards.file_exists(&path) {
                continue;
            }
            if let Some(shape) = self.too_tall_for_card(&path) {
                too_tall.get_or_insert((path, shape));
                continue;
            }
            // Two cards may share an image a person attached; an automatic shot
            // equal to another card's says nothing about this delivery.
            if self.note_duplicate_preview(db, task_id, &path) && self.media.is_auto_captured(&path) {
                continue;
            }
            return self.cards.set_promoted_preview(task_id, &path);
        }
        self.ensure_delivery_sheet(db, task_id);
        let Some((path, shape)) = too_tall else { return Ok(()) };
        self.cards.review_note(
            task_id,
            &format!(
                "Anteprima non promossa: `{}` è {}×{}, altezza/larghezza {} (soglia {}). \
                 Sulla card se ne vedrebbe solo la fascia alta. La consegna resta in review e l'allegato resta nel thread: \
                 se il lavoro non ha una superficie renderizzata il ramo giusto è un DIAGRAMMA `.svg` (la struttura, non la foto del documento); \
                 se è UI, ricattura a viewport ≤1440×900. Poi `update_task(preview_image=…)`.",
                base_name(&path),
                js::number(shape.width),
                js::number(shape.height),
                to_fixed(shape.ratio, 2),
                js::number(self.cards.card_max_ratio()),
            ),
        )
    }

    /// The other card carrying the same image. It writes nothing.
    pub fn duplicate_preview_of(&self, db: &Connection, task_id: &str, path: &str) -> Option<DuplicatePreview> {
        let mine = self.file_digest(path)?;
        let mut query = db
            .prepare_cached("SELECT id, text, preview_image FROM tasks WHERE preview_image IS NOT NULL AND preview_image != '' AND id != ? ORDER BY updated_at DESC LIMIT 200")
            .ok()?;
        let others = query
            .query_map([task_id], |r| Ok(DuplicatePreview { id: r.get(0)?, text: r.get::<_, Option<String>>(1)?.unwrap_or_default(), path: r.get(2)? }))
            .ok()?
            .collect::<Result<Vec<_>, _>>()
            .ok()?;
        others.into_iter().find(|other| other.path != path && self.file_digest(&other.path).as_ref() == Some(&mine))
    }

    /// A signal in the thread, never a block. True when there is a duplicate.
    pub fn note_duplicate_preview(&self, db: &Connection, task_id: &str, path: &str) -> bool {
        let Some(other) = self.duplicate_preview_of(db, task_id, path) else { return false };
        let _ = self.cards.review_note(task_id, &self.cards.duplicate_preview_note(&other.text));
        true
    }

    fn file_digest(&self, path: &str) -> Option<String> {
        let stats = std::fs::metadata(path).ok()?;
        if !stats.is_file() || stats.len() == 0 || stats.len() > MAX_DIGEST_BYTES {
            return None;
        }
        let modified = stats.modified().ok()?;
        let known = || self.digests.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((size, time, md5)) = known().get(path) {
            if (*size, *time) == (stats.len(), modified) {
                return Some(md5.clone());
            }
        }
        let md5: String = Md5::digest(std::fs::read(path).ok()?).iter().map(|b| format!("{b:02x}")).collect();
        known().insert(path.to_owned(), (stats.len(), modified, md5.clone()));
        Some(md5)
    }

    /// The description as the card shows it.
    pub fn preview_of(&self, text: &str) -> String {
        useful_start(text).chars().take(self.description_chars).collect()
    }

    /// The other evidence of each card, from its thread: one query for the page.
    pub fn preview_images_for(&self, db: &Connection, ids: &[String]) -> HashMap<String, Vec<String>> {
        if ids.is_empty() {
            return HashMap::new();
        }
        let ids = js::stringify(&ids.into());
        let pairs = |sql: &str| -> rusqlite::Result<Vec<(String, String)>> {
            db.prepare_cached(sql)?.query_map([&ids], |r| Ok((r.get(0)?, r.get(1)?)))?.collect()
        };
        // A missing column (old database) means nothing was rejected.
        let rejected: HashMap<String, Vec<String>> =
            pairs("SELECT id, preview_rejected FROM tasks WHERE id IN (SELECT value FROM json_each(?)) AND preview_rejected IS NOT NULL")
                .unwrap_or_default()
                .into_iter()
                .map(|(id, raw)| (id, rejected_paths(Some(&raw))))
                .collect();
        let rows = pairs(
            "SELECT task_id, media FROM task_comments WHERE task_id IN (SELECT value FROM json_each(?)) AND media IS NOT NULL ORDER BY created_at ASC, rowid ASC",
        );
        let mut out: HashMap<String, Vec<String>> = HashMap::new();
        for (task_id, media) in rows.unwrap_or_default() {
            for path in string_list(Some(&media)).unwrap_or_default() {
                let refused = rejected.get(&task_id).is_some_and(|paths| paths.contains(&path));
                if !is_absolute_media(&path) || !is_match(&PREVIEWABLE_MEDIA, &path) || refused {
                    continue;
                }
                let list = out.entry(task_id.clone()).or_default();
                if list.len() < PREVIEW_SLIDES_MAX && !list.contains(&path) {
                    list.push(path);
                }
            }
        }
        out
    }
}

/// Where the substance starts: at the list, when a long preamble stands above it.
fn useful_start(text: &str) -> &str {
    let text = text.trim_start_matches(is_space);
    match LIST_START.find(text) {
        Some(list) if units(trim(&text[..list.start()])) >= 80 => text[list.start()..].trim_start_matches(is_space),
        _ => text,
    }
}
