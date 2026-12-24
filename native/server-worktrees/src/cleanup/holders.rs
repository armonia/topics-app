//! `server/services/worktree-gc-holders.ts`: who holds a folder, the one answer
//! every pass that removes or moves one asks.
//!
//! The sessions Topics knows are at work (`busy`, asked by the runner), any other
//! process of the machine working there, and any chat that is not archived.

use std::path::Path;

use topics_server_core::Db;

use super::disk::{canonical_text, inside};
use super::process_cwds::ProcessRead;

/// Followed by the name of the command, shown as it is.
pub const PROCESS_INSIDE_REASON: &str = "processo nella cartella: ";
pub const LIVE_SESSION_REASON: &str = "sessione viva nella cartella";

struct OpenChat {
    worktree_id: Option<String>,
    path: Option<String>,
}

/// One read of the processes and of the open chats.
pub(super) struct Seen {
    processes: ProcessRead,
    chats: Option<Vec<OpenChat>>,
}

impl Default for Seen {
    fn default() -> Self {
        Seen { processes: Err("mai letti".into()), chats: None }
    }
}

fn open_chats(db: &Db) -> Option<Vec<OpenChat>> {
    db.read_blocking(|c| {
        c.prepare("SELECT worktree_id, project_path FROM topics WHERE archived = 0 AND (worktree_id IS NOT NULL OR project_path IS NOT NULL)")?
            .query_map([], |r| {
                let path: Option<String> = r.get(1)?;
                Ok(OpenChat { worktree_id: r.get(0)?, path: path.filter(|p| !p.is_empty()).map(|p| canonical_text(&p)) })
            })?
            .collect()
    })
    .ok()
}

/// Every spelling of a folder: as stored, resolved, as the volume stores it.
fn names_of(path: &str) -> Vec<String> {
    let mut names = vec![path.to_owned(), canonical_text(path)];
    if let Ok(real) = Path::new(path).canonicalize() {
        names.push(real.to_string_lossy().into_owned());
    }
    names.dedup();
    names
}

impl Seen {
    pub(super) fn read(db: &Db, processes: ProcessRead) -> Self {
        Seen { processes, chats: open_chats(db) }
    }

    /// `None` when the processes could not be read.
    pub(super) fn process_inside(&self, path: &str) -> Option<bool> {
        let names = names_of(path);
        let all = self.processes.as_ref().ok()?;
        Some(all.iter().any(|p| names.iter().any(|n| inside(&p.cwd, n))))
    }

    /// Somebody seen by this read: a reason to keep the folder, or `None`.
    pub(super) fn seen(&self, path: &str, row_id: Option<&str>) -> Option<String> {
        let names = names_of(path);
        let within = |p: &str| names.iter().any(|n| inside(p, n));
        if let Some(found) = self.processes.iter().flatten().find(|p| within(&p.cwd)) {
            let name = if found.command.is_empty() { "senza nome" } else { &found.command };
            return Some(format!("{PROCESS_INSIDE_REASON}{name}"));
        }
        let chat = self.chats.iter().flatten().any(|c| (row_id.is_some() && c.worktree_id.as_deref() == row_id) || c.path.as_deref().is_some_and(within));
        chat.then(|| "chat non archiviata sulla cartella".to_owned())
    }

    /// Why this read cannot say that nobody is there.
    pub(super) fn blind(&self) -> Option<String> {
        match (&self.processes, &self.chats) {
            (Err(who), _) => Some(format!("processi non leggibili ({who}): nel dubbio resta")),
            (_, None) => Some("chat non leggibili: nel dubbio resta".into()),
            _ => None,
        }
    }
}
