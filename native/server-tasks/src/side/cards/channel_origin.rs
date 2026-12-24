//! `server/lib/channel-origin-cards.ts`: cards opened from a channel chat follow
//! the turns of that chat. The two functions are the turn-start and turn-end
//! hooks of the providers.

use topics_server_core::rusqlite::{Connection, OptionalExtension};

use super::{text, CardService};
use crate::api::{Actor, AddCommentArgs, Result, UpdateArgs, UpdateTaskPatch};

const MAX_ERROR_CHARS: usize = 400;

/// The icons of `shared/channel-origin.ts` that mark a channel chat.
// TODO(core): shared/channel-origin.ts `channelKindOfIcon`.
fn is_channel_icon(icon: Option<&str>) -> bool {
    matches!(icon, Some("Discord" | "WhatsApp" | "Telegram"))
}

fn topic_of(db: &Connection, session_key: &str) -> Result<Option<String>> {
    Ok(db.query_row("SELECT id FROM topics WHERE session_key = ?1 LIMIT 1", [session_key], |r| r.get(0)).optional()?)
}

fn cards_of(db: &Connection, topic_id: &str, statuses: &[&str]) -> Result<Vec<(String, String)>> {
    let icon: Option<Option<String>> = db.query_row("SELECT icon FROM topics WHERE id = ?1 LIMIT 1", [topic_id], |r| r.get(0)).optional()?;
    if !is_channel_icon(icon.flatten().as_deref()) {
        return Ok(Vec::new());
    }
    let list = statuses.iter().map(|s| format!("'{s}'")).collect::<Vec<_>>().join(",");
    let mut query = db.prepare(&format!(
        "SELECT id, project_id FROM tasks WHERE origin_topic_id = ?1 AND status IN ({list}) \
         AND (created_by_topic_id IS NULL OR created_by_topic_id != origin_topic_id)"
    ))?;
    let rows = query.query_map([topic_id], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<std::result::Result<_, _>>()?;
    Ok(rows)
}

/// A failing hook never breaks the turn: every error is swallowed.
pub fn on_turn_start(db: &Connection, svc: &dyn CardService, session_key: &str) {
    let Ok(Some(topic)) = topic_of(db, session_key) else { return };
    for (id, project) in cards_of(db, &topic, &["backlog", "todo"]).unwrap_or_default() {
        // A card that refuses the move stays where it is.
        let _ = svc.update(&UpdateArgs {
            task_id: id,
            actor: Actor::Agent,
            by: "channel-turn".into(),
            patch: UpdateTaskPatch { status: Some("in_progress".into()), ..Default::default() },
            project_id: Some(project),
            ..Default::default()
        });
    }
}

pub fn on_turn_end(db: &Connection, svc: &dyn CardService, session_key: &str, end: &str, detail: Option<&str>) {
    let Some(detail) = detail.filter(|d| end == "error" && !d.is_empty()) else { return };
    let Ok(Some(topic)) = topic_of(db, session_key) else { return };
    let line = text::head(text::trim(&text::collapse(detail)), MAX_ERROR_CHARS);
    for (id, _) in cards_of(db, &topic, &["in_progress"]).unwrap_or_default() {
        let added = svc.add_comment(&AddCommentArgs {
            task_id: id,
            author: "system".into(),
            content: format!("Il turno del canale è finito in errore: {line}"), // allow-italian: user-facing board comment
            kind: Some("service".into()),
            once: Some(true),
            ..Default::default()
        });
        // Bun's loop is inside one `try`: the first refusal stops it.
        if added.is_err() {
            return;
        }
    }
}
