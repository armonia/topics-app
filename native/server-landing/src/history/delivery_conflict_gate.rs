//! The node door of the conflict step (`delivery-conflict-gate.ts`): a delivery
//! that does not merge into origin's main goes back to its agent, not into review.
//! Fails open: the land still refuses a branch that does not merge.

use serde_json::Value;
use topics_server_core::rusqlite::{Connection, OptionalExtension};

use super::Git;
use crate::auto_merge::generated_baseline_script;
use crate::conflict::git::{changed_by, probe_merge, MergeProbe};
use crate::conflict::log::{conflict_rounds, held_yes, ROUND};
use crate::conflict::{conflict_instructions, Instructions, MAX_CONFLICT_ROUNDS};
use crate::ports::history::LandText;
use crate::ports::{timeouts, ConflictHost, Runner, StepMark};

/// The card whose delivery is at the door: its round is counted as at the others.
pub struct GateCard<'a> {
    pub db: &'a Connection,
    pub conflicts: &'a dyn ConflictHost,
    pub task_id: &'a str,
    pub comments: &'a [Value],
    /// `conflict = ai_ask`: a person says yes before what comes back lands.
    pub ask_after: bool,
}

/// The message for the run, or `None` when the branch may go on. At the cap the
/// delivery enters review, where the step stops the card.
pub fn conflict_refusal_for_branch(
    runner: &dyn Runner,
    text: &dyn LandText,
    repo: &str,
    branch: &str,
    card: Option<&GateCard<'_>>,
) -> Option<String> {
    // A fetch that fails compares against the main this machine has: stale, never wrong.
    Git {
        runner,
        timeout: timeouts::WRITE,
    }
    .run(repo, &["fetch", "--quiet", "origin", "main"]);
    let MergeProbe::Conflict(files) = probe_merge(
        runner,
        &|out| text.conflicted_files(out),
        repo,
        "origin/main",
        branch,
    ) else {
        return None;
    };
    // The land regenerates the baselines by itself.
    if !files.is_empty() && files.iter().all(|f| generated_baseline_script(f).is_some()) {
        return None;
    }
    let tip = Git::query(runner).run(
        repo,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{branch}^{{commit}}"),
        ],
    );
    let commit = Some(tip.stdout.trim())
        .filter(|sha| !sha.is_empty())
        .unwrap_or(branch);
    let delivered = |sha: &str| {
        let known = "SELECT id, text FROM tasks WHERE delivery_commit = ? LIMIT 1";
        card.and_then(|c| {
            c.db.query_row(known, [sha], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()
                .ok()
                .flatten()
        })
    };
    let who = changed_by(runner, repo, "origin/main", commit, &files, &delivered);
    let message = conflict_instructions(&Instructions {
        files: &files,
        who: &who,
        new_branch: None,
        node: true,
    });
    match card.map(|card| take_round(card, commit)) {
        // Past the cap, or a round that could not be counted: never an uncounted send-back.
        Some(Ok(false) | Err(_)) => None,
        None | Some(Ok(true)) => Some(message),
    }
}

/// `false`: the rounds are over.
fn take_round(card: &GateCard<'_>, commit: &str) -> Result<bool, String> {
    let (db, id) = (card.db, card.task_id);
    if conflict_rounds(db, id, card.comments).map_err(|e| e.to_string())? >= MAX_CONFLICT_ROUNDS {
        return Ok(false);
    }
    let owner = held_yes(db, id, commit, card.comments, None).map_err(|e| e.to_string())?;
    card.conflicts.mark(
        id,
        StepMark::Log {
            step: ROUND,
            quote: commit,
            owner: owner.as_deref(),
        },
    )?;
    if card.ask_after {
        card.conflicts.mark(id, StepMark::ConflictByAi)?;
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::super::fakes::{Scripted, Text};
    use super::*;

    fn ask(code: i32, stdout: &str) -> Option<String> {
        let stdout = stdout.to_owned();
        let runner = Scripted::new(move |args| {
            if args[0] == "fetch" {
                (1, String::new())
            } else {
                (code, stdout.clone())
            }
        });
        conflict_refusal_for_branch(&runner, &Text, "/r", "topics/x", None)
    }

    #[test]
    fn a_conflict_sends_the_card_back_with_its_files() {
        let tree = "a".repeat(40);
        assert!(ask(1, &format!("{tree}\nsrc/a.ts\n\nCONFLICT"))
            .unwrap()
            .contains("- src/a.ts"));
        assert!(ask(
            1,
            &format!("{tree}\nscripts/bloat-baseline.json\nsrc/a.ts\n\nx")
        )
        .is_some());
        assert!(ask(1, &format!("{tree}\n")).is_some());
    }

    #[test]
    fn baselines_alone_and_no_answer_let_it_through() {
        let tree = "a".repeat(40);
        assert_eq!(
            ask(
                1,
                &format!("{tree}\nscripts/bloat-baseline.json\n\nCONFLICT")
            ),
            None
        );
        assert_eq!(ask(0, &tree), None);
        assert_eq!(ask(1, ""), None);
        assert_eq!(ask(128, &tree), None);
    }
}
