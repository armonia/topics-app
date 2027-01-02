//! Where a chat puts its evidence (`server/services/chat-evidence.ts`): the
//! folder of the chat that launched it, the card's own folder for the chat of an
//! open card, else a folder per chat. Archiving the chat removes that last one.

use std::path::{Path, PathBuf};

use rusqlite::{Connection, OptionalExtension};

/// A chain of sub-agents longer than this is a broken registry.
const MAX_DEPTH: usize = 8;

/// A chat moved under a parent by hand is its own.
const LAUNCHER_SQL: &str = "SELECT t.id, t.session_key FROM subagents s JOIN topics t ON t.session_key = s.parent_session_key \
     WHERE s.session_key = ? AND s.adopted_at IS NULL LIMIT 1";

const CARD_SQL: &str = "SELECT k.id FROM tasks k WHERE k.status != 'done' AND k.archived = 0 AND (k.assigned_topic_id = ?1 \
     OR k.id IN (SELECT task_id FROM task_attempts WHERE topic_id = ?1)) LIMIT 1";

pub fn chat_evidence_dir(data_dir: &Path, topic_id: &str) -> PathBuf {
    data_dir.join("media").join("chat-evidence").join(topic_id)
}

/// Where the files an archived chat still shows are moved before its evidence folder goes.
pub fn chat_attachments_dir(data_dir: &Path, topic_id: &str) -> PathBuf {
    data_dir.join("media").join("chat-attachments").join(topic_id)
}

pub fn evidence_folder_of_chat(db: &Connection, data_dir: &Path, topic_id: &str, session_key: &str) -> PathBuf {
    let owner = || -> rusqlite::Result<PathBuf> {
        let (mut id, mut key) = (topic_id.to_string(), session_key.to_string());
        for _ in 0..MAX_DEPTH {
            let up = db.query_row(LAUNCHER_SQL, [&key], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).optional()?;
            let Some(up) = up else { break };
            (id, key) = up;
        }
        let card: Option<String> = db.query_row(CARD_SQL, [&id], |r| r.get(0)).optional()?;
        Ok(match card {
            Some(card) => data_dir.join("media").join("card-evidence").join(card),
            None => chat_evidence_dir(data_dir, &id),
        })
    };
    owner().unwrap_or_else(|error| {
        eprintln!("[chat-evidence] owner not read: {error}");
        chat_evidence_dir(data_dir, topic_id)
    })
}

/// The chat's session and those of every sub-agent that writes into its folder.
pub fn sessions_writing_into(db: &Connection, topic_id: &str) -> rusqlite::Result<Vec<String>> {
    let mut statement = db.prepare(
        "WITH RECURSIVE writers(k) AS (SELECT session_key FROM topics WHERE id = ? \
         UNION SELECT s.session_key FROM subagents s JOIN writers w ON s.parent_session_key = w.k \
         WHERE s.session_key IS NOT NULL AND s.adopted_at IS NULL) SELECT k FROM writers",
    )?;
    let rows = statement.query_map([topic_id], |r| r.get(0))?;
    rows.collect()
}

/// What a sub-agent without the chat's context is told about the launcher's folder.
pub fn subagent_evidence_line(dir: &Path) -> String {
    format!("EVIDENCE FOLDER: screenshots, comparisons, frames and temporary files go in {} (create it).", dir.display())
}

/// A folder lighter than this is said nothing about.
const HEAVY: u64 = 1_000_000_000;

/// Links are not followed.
fn size_of(dir: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
    entries
        .flatten()
        .map(|e| match e.metadata() {
            Ok(meta) if meta.is_dir() => size_of(&e.path()),
            Ok(meta) if meta.is_file() => meta.len(),
            _ => 0,
        })
        .sum()
}

/// What a chat is told once its evidence folder is heavy: a chat that stays open
/// for weeks would grow it without limit. In whole gigabytes, so that the text of
/// the context does not change at every turn; the folder is named just above.
pub fn weight_line(evidence_dir: &Path) -> Option<String> {
    let bytes = size_of(evidence_dir);
    (bytes >= HEAVY).then(|| {
        format!(
            "- DISK: this chat's evidence folder already weighs about {} GB. Before writing more, delete from it the intermediates you can regenerate (extracted frames, raw captures, superseded renders); keep sources, finals and what you showed or attached.",
            (bytes + HEAVY / 2) / HEAVY
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers WORKTREE-23
    #[test]
    fn only_a_heavy_evidence_folder_is_told_its_weight() {
        let at = std::env::temp_dir().join(format!("evidence-weight-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&at);
        std::fs::create_dir_all(at.join("frames")).unwrap();
        assert_eq!(weight_line(&at), None);
        // Sparse: the length is what counts, no gigabyte is written.
        std::fs::File::create(at.join("frames/raw.mov")).unwrap().set_len(3 * HEAVY).unwrap();
        let said = weight_line(&at).unwrap();
        assert!(said.contains("about 3 GB"), "{said}");
        let _ = std::fs::remove_dir_all(&at);
    }
}
