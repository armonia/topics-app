//! The reconciler's memory, all of it in the database (KANBAN-RECON-02): nothing
//! that a restart must not lose lives in the process.
//!
//! `reconciler_actions` one row per (card, step, commit, round), written BEFORE
//! the effect. `reconciler_cards` the last decision per card, with the reason and
//! the time it is looked at again. `reconciler_divergences` where the shadow run
//! would have decided differently from today's code. None of them is a card
//! table, and no other module writes them.

use serde::Serialize;
use topics_server_core::rusqlite::{params, Connection, OptionalExtension, Result, Row};

use super::{ActionKey, Decision, Mode, Step};

/// `intent` = key written, outcome of the call unknown (a restart can leave it);
/// `sent` = the port accepted the request; `failed` = the port refused;
/// `done` = the state shows the effect; `dropped` = the card moved on first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActionState {
    Intent,
    Sent,
    Failed,
    Done,
    Dropped,
}

impl ActionState {
    pub fn as_str(self) -> &'static str {
        match self {
            ActionState::Intent => "intent",
            ActionState::Sent => "sent",
            ActionState::Failed => "failed",
            ActionState::Done => "done",
            ActionState::Dropped => "dropped",
        }
    }

    fn parse(text: &str) -> ActionState {
        match text {
            "sent" => ActionState::Sent,
            "failed" => ActionState::Failed,
            "done" => ActionState::Done,
            "dropped" => ActionState::Dropped,
            _ => ActionState::Intent,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActionRow {
    pub key: ActionKey,
    pub state: ActionState,
    pub attempts: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CardRecord {
    pub card_id: String,
    pub project_id: String,
    pub decision: Decision,
    /// When this very decision was first taken.
    pub since: i64,
    /// What the card looked like, to tell what today's code did meanwhile.
    pub observed: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Divergence {
    pub card_id: String,
    pub project_id: String,
    /// `today_acted` or `today_idle`.
    pub kind: String,
    /// What the reconciler would have done.
    pub mine: String,
    /// What today's code did.
    pub today: String,
    pub commit: String,
    pub round: i64,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedDivergence {
    #[serde(flatten)]
    pub divergence: Divergence,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardLine {
    pub card_id: String,
    pub decision: Decision,
    pub since: i64,
}

const WHERE_KEY: &str = "card_id = ?1 AND step = ?2 AND commit_sha = ?3 AND round = ?4";

fn action_row(r: &Row) -> Result<Option<ActionRow>> {
    let step: String = r.get("step")?;
    let state: String = r.get("state")?;
    let (card_id, commit, round) = (r.get("card_id")?, r.get("commit_sha")?, r.get("round")?);
    let (attempts, updated_at) = (r.get("attempts")?, r.get("updated_at")?);
    // A step this build does not know is not acted on.
    Ok(Step::parse(&step).map(|step| ActionRow {
        key: ActionKey { card_id, step, commit, round },
        state: ActionState::parse(&state),
        attempts,
        updated_at,
    }))
}

pub struct Ledger<'c>(pub &'c Connection);

impl Ledger<'_> {
    pub fn mode_of(&self, project_id: &str) -> Result<Mode> {
        let mode: Option<String> = self
            .0
            .query_row("SELECT mode FROM reconciler_boards WHERE project_id = ?1", [project_id], |r| r.get(0))
            .optional()?;
        Ok(match mode.as_deref() {
            Some("shadow") => Mode::Shadow,
            Some("on") => Mode::On,
            _ => Mode::Off,
        })
    }

    pub fn set_mode(&self, project_id: &str, mode: Mode, now: i64) -> Result<()> {
        self.0.execute(
            "INSERT INTO reconciler_boards (project_id, mode, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(project_id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at",
            params![project_id, mode.as_str(), now],
        )?;
        // A board switched off forgets its snapshots: switching it on again must not compare with old ones.
        if mode == Mode::Off {
            self.0.execute("DELETE FROM reconciler_cards WHERE project_id = ?1", [project_id])?;
        }
        Ok(())
    }

    /// The boards that are not off, with their mode.
    pub fn active_boards(&self) -> Result<Vec<(String, Mode)>> {
        let mut statement = self.0.prepare("SELECT project_id, mode FROM reconciler_boards WHERE mode <> 'off'")?;
        let rows = statement.query_map([], |r| {
            let mode: String = r.get(1)?;
            Ok((r.get(0)?, if mode == "on" { Mode::On } else { Mode::Shadow }))
        })?;
        rows.collect()
    }

    pub fn action(&self, key: &ActionKey) -> Result<Option<ActionRow>> {
        let found = self
            .0
            .query_row(
                &format!("SELECT * FROM reconciler_actions WHERE {WHERE_KEY}"),
                params![key.card_id, key.step.as_str(), key.commit, key.round],
                action_row,
            )
            .optional()?;
        Ok(found.flatten())
    }

    pub fn open_actions(&self, card_id: &str) -> Result<Vec<ActionRow>> {
        let mut statement = self.0.prepare(
            "SELECT * FROM reconciler_actions WHERE card_id = ?1 AND state IN ('intent','sent','failed') ORDER BY created_at",
        )?;
        let rows = statement.query_map([card_id], action_row)?;
        Ok(rows.collect::<Result<Vec<_>>>()?.into_iter().flatten().collect())
    }

    /// Writes the key before the effect. `false` = a finished row holds it: do not act.
    pub fn claim(&self, key: &ActionKey, now: i64) -> Result<bool> {
        let changes = self.0.execute(
            "INSERT INTO reconciler_actions (card_id, step, commit_sha, round, state, attempts, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'intent', 1, ?5, ?5)
             ON CONFLICT(card_id, step, commit_sha, round) DO UPDATE SET state = 'intent', attempts = attempts + 1, updated_at = excluded.updated_at, note = NULL
             WHERE reconciler_actions.state IN ('intent','sent','failed','dropped')",
            params![key.card_id, key.step.as_str(), key.commit, key.round, now],
        )?;
        Ok(changes > 0)
    }

    pub fn settle(&self, key: &ActionKey, state: ActionState, now: i64, note: Option<&str>) -> Result<()> {
        self.0.execute(
            &format!("UPDATE reconciler_actions SET state = ?5, note = ?6, updated_at = ?7 WHERE {WHERE_KEY}"),
            params![key.card_id, key.step.as_str(), key.commit, key.round, state.as_str(), note, now],
        )?;
        Ok(())
    }

    pub fn card(&self, card_id: &str) -> Result<Option<CardRecord>> {
        self.0
            .query_row("SELECT * FROM reconciler_cards WHERE card_id = ?1", [card_id], |r| {
                let kind: String = r.get("kind")?;
                let step: Option<String> = r.get("step")?;
                let reason: String = r.get::<_, Option<String>>("reason")?.unwrap_or_default();
                let resume_at: i64 = r.get::<_, Option<i64>>("resume_at")?.unwrap_or(0);
                let decision = match (kind.as_str(), step.as_deref().and_then(Step::parse)) {
                    ("act", Some(step)) => Decision::Act {
                        step,
                        commit: r.get::<_, Option<String>>("commit_sha")?.unwrap_or_default(),
                        round: r.get::<_, Option<i64>>("round")?.unwrap_or(0),
                        reason,
                    },
                    ("wait", _) => Decision::Wait { reason, resume_at },
                    ("person", _) => Decision::Person { reason, resume_at },
                    _ => Decision::None,
                };
                Ok(CardRecord {
                    card_id: r.get("card_id")?,
                    project_id: r.get("project_id")?,
                    decision,
                    since: r.get("since")?,
                    observed: r.get("observed")?,
                })
            })
            .optional()
    }

    pub fn card_ids(&self, project_id: &str) -> Result<Vec<String>> {
        let mut statement = self.0.prepare("SELECT card_id FROM reconciler_cards WHERE project_id = ?1")?;
        let rows = statement.query_map([project_id], |r| r.get(0))?;
        rows.collect()
    }

    /// Keeps `since`, and the resume time, while the same answer holds: a wait
    /// that is rewritten every pass would otherwise never come due.
    pub fn save_card(&self, card_id: &str, project_id: &str, decision: &Decision, observed: &str, now: i64) -> Result<()> {
        let prev = self.card(card_id)?;
        let without_time = |d: &Decision| match d.clone() {
            Decision::Wait { reason, .. } => Decision::Wait { reason, resume_at: 0 },
            Decision::Person { reason, .. } => Decision::Person { reason, resume_at: 0 },
            other => other,
        };
        let same = prev.as_ref().filter(|p| without_time(&p.decision) == without_time(decision));
        let mut d = decision.clone();
        if let Some(Decision::Wait { resume_at: before, .. } | Decision::Person { resume_at: before, .. }) = same.map(|p| &p.decision) {
            if *before > now {
                if let Decision::Wait { resume_at, .. } | Decision::Person { resume_at, .. } = &mut d {
                    *resume_at = (*before).min(*resume_at);
                }
            }
        }
        let (step, commit, round, reason, resume_at) = match &d {
            Decision::Act { step, commit, round, reason } => (Some(step.as_str()), Some(commit.as_str()), Some(*round), Some(reason.as_str()), None),
            Decision::Wait { reason, resume_at } | Decision::Person { reason, resume_at } => (None, None, None, Some(reason.as_str()), Some(*resume_at)),
            Decision::None => (None, None, None, None, None),
        };
        let since = same.map_or(now, |p| p.since);
        self.0.execute(
            "INSERT INTO reconciler_cards (card_id, project_id, kind, step, commit_sha, round, reason, resume_at, since, observed, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(card_id) DO UPDATE SET project_id = excluded.project_id, kind = excluded.kind, step = excluded.step, commit_sha = excluded.commit_sha,
               round = excluded.round, reason = excluded.reason, resume_at = excluded.resume_at, since = excluded.since, observed = excluded.observed, updated_at = excluded.updated_at",
            params![card_id, project_id, d.kind(), step, commit, round, reason, resume_at, since, observed, now],
        )?;
        Ok(())
    }

    pub fn forget_card(&self, card_id: &str) -> Result<()> {
        self.0.execute("DELETE FROM reconciler_cards WHERE card_id = ?1", [card_id])?;
        Ok(())
    }

    /// One row per (card, kind, mine, today, commit, round): a standing difference is not logged twice.
    pub fn record_divergence(&self, d: &Divergence, now: i64) -> Result<()> {
        self.0.execute(
            "INSERT OR IGNORE INTO reconciler_divergences (card_id, project_id, kind, mine, today, commit_sha, round, reason, at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![d.card_id, d.project_id, d.kind, d.mine, d.today, d.commit, d.round, d.reason, now],
        )?;
        Ok(())
    }

    pub fn divergences(&self, project_id: &str, limit: i64) -> Result<Vec<RecordedDivergence>> {
        let mut statement =
            self.0.prepare("SELECT * FROM reconciler_divergences WHERE project_id = ?1 ORDER BY at DESC, rowid DESC LIMIT ?2")?;
        let rows = statement.query_map(params![project_id, limit], |r| {
            Ok(RecordedDivergence {
                divergence: Divergence {
                    card_id: r.get("card_id")?,
                    project_id: r.get("project_id")?,
                    kind: r.get("kind")?,
                    mine: r.get("mine")?,
                    today: r.get("today")?,
                    commit: r.get("commit_sha")?,
                    round: r.get("round")?,
                    reason: r.get("reason")?,
                },
                at: r.get("at")?,
            })
        })?;
        rows.collect()
    }

    pub fn cards(&self, project_id: &str) -> Result<Vec<CardLine>> {
        let mut out = Vec::new();
        for card_id in self.card_ids(project_id)? {
            if let Some(c) = self.card(&card_id)? {
                out.push(CardLine { card_id, decision: c.decision, since: c.since });
            }
        }
        Ok(out)
    }
}
