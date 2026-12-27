//! "Done" must mean "it is in the product". The commit recorded at delivery is
//! asked of the repo, by content. A commit the repo lost is `unverifiable`, never
//! `unlanded`: a false alarm costs trust as fast as a false "all good" costs work.

use super::landing_verdict::LandingOutcome;
use super::text::{filled, head};
use crate::api::{classify_landing, CommitStatus, LandingState};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AuditTask {
    pub id: String,
    pub project_id: String,
    pub delivery_branch: Option<String>,
    pub delivery_commit: Option<String>,
    /// `review` or `done`; empty when the caller does not know.
    pub status: String,
}

/// Only `Outside` accuses; the other two are the absence of an accusation.
pub fn classify_landing_outcome(outcome: LandingOutcome) -> LandingState {
    match outcome {
        LandingOutcome::Inside => LandingState::Landed,
        LandingOutcome::Outside => LandingState::Unlanded,
        LandingOutcome::Superseded | LandingOutcome::Undecidable => LandingState::Unverifiable,
    }
}

/// Is the delivery commit inside the main the verdict is asked of.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OnMain {
    /// This audit does not ask: the deduction stands.
    NotAsked,
    Yes,
    No,
    Unknown,
}

/// Where the audit gets its answers. The questions with a default are optional:
/// without them the audit is stricter, never more lenient.
pub trait AuditSources {
    fn candidates(&self) -> Result<Vec<AuditTask>, String>;
    fn repo_path(&self, project_id: &str) -> Option<String>;
    fn commit_status(&self, repo: &str, commit: &str) -> Result<CommitStatus, String>;
    /// The second question, paid only for "outside" and for an empty commit.
    fn debt_verdict(&self, _task: &AuditTask, _repo: &str) -> Option<LandingState> {
        None
    }
    /// The land's own merge on main names the card and outlives branch and commit.
    /// `None`: no merge found, which denies nothing.
    fn landed_merge(&self, _task: &AuditTask, _repo: &str) -> Option<bool> {
        None
    }
    /// On the local main but not on the published one.
    fn local_only(&self, _task: &AuditTask, _repo: &str) -> bool {
        false
    }
    fn on_main(&self, _repo: &str, _commit: &str) -> OnMain {
        OnMain::NotAsked
    }
    fn record(&self, task_id: &str, state: LandingState, checked_at: &str) -> Result<(), String>;
    /// Once per card that turned `unlanded`.
    fn newly_unlanded(&self, _task: &AuditTask) {}
    fn previous_state(&self, task_id: &str) -> Option<LandingState>;
    fn now(&self) -> String;
    fn log(&self, line: &str);
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct AuditSummary {
    pub checked: usize,
    pub landed: usize,
    pub unlanded: usize,
    pub unverifiable: usize,
    pub superseded: usize,
    pub unpushed: usize,
}

impl AuditSummary {
    fn count(&mut self, state: LandingState) {
        *match state {
            LandingState::Landed => &mut self.landed,
            LandingState::Unlanded => &mut self.unlanded,
            LandingState::Unverifiable => &mut self.unverifiable,
            LandingState::Superseded => &mut self.superseded,
            LandingState::Unpushed => &mut self.unpushed,
        } += 1;
    }
}

fn verdict_of(from: &dyn AuditSources, task: &AuditTask) -> Result<LandingState, String> {
    let commit = filled(task.delivery_commit.as_deref());
    let repo = from.repo_path(&task.project_id).filter(|r| !r.is_empty());
    let Some(repo) = repo.as_deref() else {
        return Ok(LandingState::Unverifiable);
    };
    let status = commit.map(|c| from.commit_status(repo, c)).transpose()?;
    let mut state = status.map_or(LandingState::Unverifiable, classify_landing);
    // An accusation gets one more question before it is written; an empty commit is
    // an acquittal nobody earned. `Reverted` already answers about the content.
    if matches!(status, Some(CommitStatus::Unmerged | CommitStatus::Empty)) {
        state = from.debt_verdict(task, repo).unwrap_or(state);
    }
    if state == LandingState::Unverifiable && from.landed_merge(task, repo) == Some(true) {
        state = LandingState::Landed;
    }
    // A card still in review was not landed by the board: whatever landed it has to
    // be visible as a merge, a guess by content is not enough there.
    if let (LandingState::Landed, "review", Some(commit)) = (state, task.status.as_str(), commit) {
        let seen = match from.on_main(repo, commit) {
            OnMain::NotAsked | OnMain::Yes => true,
            OnMain::No | OnMain::Unknown => from.landed_merge(task, repo) == Some(true),
        };
        if !seen {
            state = LandingState::Unverifiable;
        }
    }
    if state != LandingState::Landed && from.local_only(task, repo) {
        state = LandingState::Unpushed;
    }
    Ok(state)
}

/// One pass. A hiccup on one card never stops the others.
pub fn audit_landings(from: &dyn AuditSources) -> Result<AuditSummary, String> {
    let mut summary = AuditSummary::default();
    let (mut debt, mut in_review) = (0, 0);
    let checked_at = from.now();
    for task in from.candidates()? {
        let before = from.previous_state(&task.id);
        // With no commit there is nothing to verify, but an accusation already
        // written is WITHDRAWN: a land stamps it when asked and counts on this pass.
        if filled(task.delivery_commit.as_deref()).is_none()
            && before != Some(LandingState::Unlanded)
        {
            continue;
        }
        let state = match verdict_of(from, &task)
            .and_then(|state| from.record(&task.id, state, &checked_at).map(|()| state))
        {
            Ok(state) => state,
            Err(error) => {
                summary.unverifiable += 1;
                from.log(&format!("[landing-audit] error on {}: {error}", task.id));
                continue;
            }
        };
        summary.checked += 1;
        summary.count(state);
        if state != LandingState::Unlanded {
            continue;
        }
        *if task.status == "review" {
            &mut in_review
        } else {
            &mut debt
        } += 1;
        if before != Some(LandingState::Unlanded) {
            from.log(&format!(
                "[landing-audit] {}: consegnato su {} ({}) ma NON su main", // allow-italian: the log line of Bun
                task.id,
                task.delivery_branch.as_deref().unwrap_or("?"),
                task.delivery_commit
                    .as_deref()
                    .map_or("senza commit", |c| head(c, 8)), // allow-italian: the log line of Bun
            ));
            from.newly_unlanded(&task);
        }
    }
    // The debt (done) apart from what a card in review is by definition, and the
    // denominator named: these are the cards asked in THIS pass.
    if summary.unlanded > 0 || summary.unpushed > 0 {
        from.log(&format!(
            "[landing-audit] not on the published main: {debt} done (debt), {in_review} in review (not landed yet, expected); \
             {} only on the local main; {} landed, {} unverifiable, of the {} cards re-asked this pass \
             (settled verdicts are re-asked once a day and are not in this count)",
            summary.unpushed, summary.landed, summary.unverifiable, summary.checked
        ));
    }
    // A broken audit hides here: said, not only counted.
    if summary.unverifiable > 0 {
        from.log(&format!(
            "[landing-audit] {}/{} non verificabili (commit potato o progetto non risolto)", // allow-italian: the log line of Bun
            summary.unverifiable, summary.checked
        ));
    }
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;
    use LandingState::{Landed, Unlanded, Unpushed, Unverifiable};

    struct Fake {
        task: AuditTask,
        repo: bool,
        status: Result<CommitStatus, String>,
        debt: Option<LandingState>,
        merge: Option<bool>,
        on_main: OnMain,
        local: bool,
        before: Option<LandingState>,
        said: RefCell<Vec<String>>,
        recorded: RefCell<Vec<LandingState>>,
    }

    fn fake(status: CommitStatus) -> Fake {
        let task = AuditTask {
            id: "t".into(),
            project_id: "p".into(),
            delivery_branch: Some("b".into()),
            delivery_commit: Some("abcdef1234".into()),
            status: "done".into(),
        };
        Fake {
            task,
            repo: true,
            status: Ok(status),
            debt: None,
            merge: None,
            on_main: OnMain::NotAsked,
            local: false,
            before: None,
            said: RefCell::default(),
            recorded: RefCell::default(),
        }
    }

    impl AuditSources for Fake {
        fn candidates(&self) -> Result<Vec<AuditTask>, String> {
            Ok(vec![self.task.clone()])
        }
        fn repo_path(&self, _: &str) -> Option<String> {
            self.repo.then(|| "/r".into())
        }
        fn commit_status(&self, _: &str, _: &str) -> Result<CommitStatus, String> {
            self.status.clone()
        }
        fn debt_verdict(&self, _: &AuditTask, _: &str) -> Option<LandingState> {
            self.said.borrow_mut().push("debt".into());
            self.debt
        }
        fn landed_merge(&self, _: &AuditTask, _: &str) -> Option<bool> {
            self.merge
        }
        fn local_only(&self, _: &AuditTask, _: &str) -> bool {
            self.local
        }
        fn on_main(&self, _: &str, _: &str) -> OnMain {
            self.on_main
        }
        fn record(&self, _: &str, state: LandingState, _: &str) -> Result<(), String> {
            self.recorded.borrow_mut().push(state);
            Ok(())
        }
        fn newly_unlanded(&self, _: &AuditTask) {
            self.said.borrow_mut().push("announced".into());
        }
        fn previous_state(&self, _: &str) -> Option<LandingState> {
            self.before
        }
        fn now(&self) -> String {
            "now".into()
        }
        fn log(&self, line: &str) {
            self.said.borrow_mut().push(line.into());
        }
    }

    fn state(fake: &Fake) -> Option<LandingState> {
        audit_landings(fake).unwrap();
        fake.recorded.borrow().last().copied()
    }

    fn heard(fake: &Fake, what: &str) -> bool {
        fake.said.borrow().iter().any(|s| s == what)
    }

    #[test]
    fn the_second_question_is_asked_of_outside_and_empty_only() {
        for (status, debt, want, asked) in [
            (CommitStatus::Merged, Some(Unlanded), Landed, false),
            (CommitStatus::Reverted, Some(Landed), Unlanded, false),
            (CommitStatus::Unmerged, Some(Landed), Landed, true),
            (CommitStatus::Unmerged, None, Unlanded, true),
            (CommitStatus::Empty, Some(Unlanded), Unlanded, true),
            (CommitStatus::Empty, None, Unverifiable, true),
            (CommitStatus::Gone, Some(Unlanded), Unverifiable, false),
        ] {
            let got = Fake {
                debt,
                ..fake(status)
            };
            assert_eq!(
                (state(&got), heard(&got, "debt")),
                (Some(want), asked),
                "{status:?}"
            );
        }
    }

    #[test]
    fn a_card_in_review_is_landed_only_by_a_merge_that_can_be_seen() {
        for (on_main, merge, want) in [
            (OnMain::No, None, Unverifiable),
            (OnMain::Unknown, Some(false), Unverifiable),
            (OnMain::Yes, None, Landed),
            (OnMain::No, Some(true), Landed),
            (OnMain::NotAsked, None, Landed),
        ] {
            let mut got = Fake {
                on_main,
                merge,
                ..fake(CommitStatus::Merged)
            };
            got.task.status = "review".into();
            assert_eq!(state(&got), Some(want), "{on_main:?} {merge:?}");
        }
        assert_eq!(
            state(&Fake {
                on_main: OnMain::No,
                ..fake(CommitStatus::Merged)
            }),
            Some(Landed)
        );
    }

    #[test]
    fn the_land_merge_answers_when_the_commit_is_gone_and_a_local_land_is_unpushed() {
        assert_eq!(
            state(&Fake {
                merge: Some(true),
                ..fake(CommitStatus::Gone)
            }),
            Some(Landed)
        );
        assert_eq!(
            state(&Fake {
                merge: Some(false),
                ..fake(CommitStatus::Gone)
            }),
            Some(Unverifiable)
        );
        assert_eq!(
            state(&Fake {
                local: true,
                ..fake(CommitStatus::Unmerged)
            }),
            Some(Unpushed)
        );
        assert_eq!(
            state(&Fake {
                local: true,
                ..fake(CommitStatus::Merged)
            }),
            Some(Landed)
        );
        assert_eq!(
            state(&Fake {
                repo: false,
                ..fake(CommitStatus::Unmerged)
            }),
            Some(Unverifiable)
        );
    }

    #[test]
    fn without_a_commit_only_an_accusation_is_looked_at_and_it_is_withdrawn() {
        let mut silent = fake(CommitStatus::Merged);
        silent.task.delivery_commit = None;
        assert_eq!(state(&silent), None);
        silent.before = Some(Unlanded);
        assert_eq!(state(&silent), Some(Unverifiable));
    }

    #[test]
    fn a_new_debt_is_announced_once_and_an_error_stops_nothing() {
        let first = fake(CommitStatus::Unmerged);
        state(&first);
        assert!(heard(&first, "announced"));
        let again = Fake {
            before: Some(Unlanded),
            ..fake(CommitStatus::Unmerged)
        };
        state(&again);
        assert!(!heard(&again, "announced"));
        let broken = Fake {
            status: Err("git broke".into()),
            ..fake(CommitStatus::Gone)
        };
        let summary = audit_landings(&broken).unwrap();
        assert_eq!((summary.checked, summary.unverifiable), (0, 1));
        assert!(heard(&broken, "[landing-audit] error on t: git broke"));
    }
}
