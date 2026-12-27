//! The audit trail of a sight-ok given by an independent reviewer
//! (`server/services/sight-ok-delegation.ts`).

use rusqlite::Connection;

use crate::ports::{DelegatedSightOk, SightBoard};

pub const DELEGATED_NOTE_HEAD: &str = "Ok a vista delegato"; // allow-italian: the text a person reads on the card

/// The `delegation` of one card: the board's switch plus the trace writer.
pub struct SightDelegation<'a> {
    pub enabled: bool,
    board: &'a dyn SightBoard,
    project_id: &'a str,
    task_id: &'a str,
}

impl SightDelegation<'_> {
    /// Leaves ONE note per verdict.
    pub fn trace(&self, d: &DelegatedSightOk) {
        let marker = format!("[verdict:{}]", d.verdict_id.as_deref().unwrap_or(&d.reviewer));
        if self.board.has_review_note(self.project_id, self.task_id, &marker) {
            return;
        }
        let proofs: Vec<&str> = d.proofs.iter().map(|p| p.rsplit('/').next().unwrap_or_default()).collect();
        let content = format!(
            "{DELEGATED_NOTE_HEAD}: ha rivisto {}, verdetto «unire», prove: {} {marker}", // allow-italian: text a person reads
            d.reviewer,
            proofs.join(", "),
        );
        self.board.add_review_note(self.project_id, self.task_id, &content);
    }
}

pub fn sight_delegation_for<'a>(board: &'a dyn SightBoard, project_id: &'a str, task_id: &'a str) -> SightDelegation<'a> {
    SightDelegation { enabled: board.delegates_sight_ok(project_id), board, project_id, task_id }
}

/// True when the switch is on and the card carries a delegated sight-ok now.
pub fn sight_delegated_now(board: &dyn SightBoard, project_id: &str, task_id: &str) -> bool {
    board.delegates_sight_ok(project_id) && board.has_delegated_sight_ok(project_id, task_id)
}

#[derive(Debug, Clone, PartialEq)]
pub struct DelegatedSightOkRow {
    pub task_id: String,
    pub text: Option<String>,
    pub note: String,
    pub at: Option<String>,
}

/// Every delegated close of a board, newest first. Reads only.
pub fn list_delegated_sight_approvals(db: &Connection, project_id: &str) -> rusqlite::Result<Vec<DelegatedSightOkRow>> {
    db.prepare(
        "SELECT t.id AS taskId, t.text AS text, c.content AS note, c.created_at AS at
           FROM task_comments c JOIN tasks t ON t.id = c.task_id
          WHERE t.project_id = ? AND c.kind = 'review-note' AND c.content LIKE ?
          ORDER BY c.created_at DESC",
    )?
    .query_map([project_id, &format!("{DELEGATED_NOTE_HEAD}%")], |r| {
        Ok(DelegatedSightOkRow { task_id: r.get(0)?, text: r.get(1)?, note: r.get(2)?, at: r.get(3)? })
    })?
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    struct Board(bool, RefCell<Vec<String>>);
    impl SightBoard for Board {
        fn delegates_sight_ok(&self, _: &str) -> bool {
            self.0
        }
        fn has_review_note(&self, _: &str, _: &str, marker: &str) -> bool {
            self.1.borrow().iter().any(|n| n.contains(marker))
        }
        fn add_review_note(&self, _: &str, _: &str, content: &str) {
            self.1.borrow_mut().push(content.to_owned());
        }
        fn has_delegated_sight_ok(&self, _: &str, _: &str) -> bool {
            true
        }
    }

    #[test]
    fn one_note_per_verdict_and_off_means_off() {
        let board = Board(true, Default::default());
        let d = DelegatedSightOk { verdict_id: None, reviewer: "agent:r".into(), proofs: vec!["/m/a.png".into()] };
        let delegation = sight_delegation_for(&board, "p", "t");
        delegation.trace(&d);
        delegation.trace(&d);
        assert_eq!(board.1.borrow().len(), 1);
        assert!(board.1.borrow()[0].ends_with("prove: a.png [verdict:agent:r]"));
        assert!(sight_delegated_now(&board, "p", "t"));
        assert!(!sight_delegated_now(&Board(false, Default::default()), "p", "t"));
    }
}
