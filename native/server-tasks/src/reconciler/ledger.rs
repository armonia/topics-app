//! The reconciler's memory, all of it in the database (`ledger.ts`).
//!
//! `reconciler_actions` one row per (card, step, commit, round), written BEFORE
//! the effect. `reconciler_cards` the last decision per card.
//! `reconciler_divergences` where the shadow run would have decided differently
//! from today's code. None of them is a card table: this is the only writer.

use serde::Serialize;
use topics_server_core::rusqlite::{params, Connection, OptionalExtension, Result, Row};

use super::{words, ActionKey, Decision, PullStep, ReadyPull, ReconcilerMode, Step};

words!(
    /// `intent` = key written, outcome of the call unknown (a restart can leave it);
    /// `sent` = the port accepted the request; `failed` = the port refused;
    /// `done` = the state shows the effect; `dropped` = the card moved on first.
    ActionState { Intent = "intent", Sent = "sent", Failed = "failed", Done = "done", Dropped = "dropped" }
);
words!(DivergenceKind { TodayActed = "today_acted", TodayIdle = "today_idle" });

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActionRow {
    pub key: ActionKey,
    pub state: ActionState,
    pub attempts: i64,
    pub updated_at: i64,
    pub note: Option<String>,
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
    pub kind: DivergenceKind,
    /// What the reconciler would have done.
    pub mine: String,
    /// What today's code did.
    pub today: String,
    pub commit: String,
    pub round: i64,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LoggedDivergence {
    #[serde(flatten)]
    pub divergence: Divergence,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardView {
    pub card_id: String,
    pub decision: Decision,
    pub since: i64,
}

/// A ready pull request of a board, and since when it is ready.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedPull {
    pub project_id: String,
    #[serde(flatten)]
    pub pull: ReadyPull,
    pub since: i64,
}

fn action_row(r: &Row) -> Result<ActionRow> {
    let step: String = r.get("step")?;
    let state: String = r.get("state")?;
    Ok(ActionRow {
        key: ActionKey {
            card_id: r.get("card_id")?,
            step: Step::parse(&step).unwrap_or(Step::Close),
            commit: r.get("commit_sha")?,
            round: r.get("round")?,
        },
        state: ActionState::parse(&state).unwrap_or(ActionState::Dropped),
        attempts: r.get("attempts")?,
        updated_at: r.get("updated_at")?,
        note: r.get("note")?,
    })
}

const WHERE_KEY: &str = "card_id = ?1 AND step = ?2 AND commit_sha = ?3 AND round = ?4";

pub struct Ledger<'a>(pub &'a Connection);

impl Ledger<'_> {
    pub fn mode_of(&self, project_id: &str) -> Result<ReconcilerMode> {
        let mode: Option<String> =
            self.0.query_row("SELECT mode FROM reconciler_boards WHERE project_id = ?", [project_id], |r| r.get(0)).optional()?;
        Ok(mode.and_then(|m| ReconcilerMode::parse(&m)).unwrap_or(ReconcilerMode::Off))
    }

    pub fn set_mode(&self, project_id: &str, mode: ReconcilerMode, now: i64) -> Result<()> {
        self.0.execute(
            "INSERT INTO reconciler_boards (project_id, mode, updated_at) VALUES (?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at",
            params![project_id, mode.as_str(), now],
        )?;
        // A board switched off forgets its snapshots: switching it on again must not compare with old ones.
        if mode == ReconcilerMode::Off {
            self.0.execute("DELETE FROM reconciler_cards WHERE project_id = ?", [project_id])?;
            self.0.execute("DELETE FROM reconciler_pulls WHERE project_id = ?", [project_id])?;
        }
        Ok(())
    }

    /// Replaces a board's list; a pull request already on it keeps the time it was first seen ready.
    pub fn save_pulls(&self, project_id: &str, pulls: &[ReadyPull], now: i64) -> Result<()> {
        let at_once = self.0.unchecked_transaction()?;
        let seen = self.pulls(Some(project_id))?;
        self.0.execute("DELETE FROM reconciler_pulls WHERE project_id = ?", [project_id])?;
        for p in pulls {
            let since = seen.iter().find(|s| s.pull.number == p.number).map_or(now, |s| s.since);
            self.0.execute(
                "INSERT OR REPLACE INTO reconciler_pulls (project_id, number, title, url, owner, next_step, since) VALUES (?, ?, ?, ?, ?, ?, ?)",
                params![project_id, p.number, p.title, p.url, p.owner, p.next.as_str(), since],
            )?;
        }
        at_once.commit()
    }

    /// Oldest first; every board when none is named.
    pub fn pulls(&self, project_id: Option<&str>) -> Result<Vec<ListedPull>> {
        let mut query = self.0.prepare(
            "SELECT project_id, number, title, url, owner, next_step, since
               FROM reconciler_pulls WHERE ?1 IS NULL OR project_id = ?1 ORDER BY since, number",
        )?;
        let rows = query.query_map([project_id], |r| {
            let next: String = r.get(5)?;
            Ok(ListedPull {
                project_id: r.get(0)?,
                pull: ReadyPull { number: r.get(1)?, title: r.get(2)?, url: r.get(3)?, owner: r.get(4)?, next: PullStep::parse(&next).unwrap_or(PullStep::Review) },
                since: r.get(6)?,
            })
        })?;
        rows.collect()
    }

    pub fn active_boards(&self) -> Result<Vec<(String, ReconcilerMode)>> {
        let mut query = self.0.prepare("SELECT project_id, mode FROM reconciler_boards WHERE mode <> 'off'")?;
        let rows = query.query_map([], |r| {
            let mode: String = r.get(1)?;
            Ok((r.get::<_, String>(0)?, ReconcilerMode::parse(&mode).unwrap_or(ReconcilerMode::Off)))
        })?;
        rows.collect()
    }

    pub fn action(&self, key: &ActionKey) -> Result<Option<ActionRow>> {
        self.0
            .query_row(
                &format!("SELECT * FROM reconciler_actions WHERE {WHERE_KEY}"),
                params![key.card_id, key.step.as_str(), key.commit, key.round],
                action_row,
            )
            .optional()
    }

    pub fn open_actions(&self, card_id: &str) -> Result<Vec<ActionRow>> {
        let mut query = self
            .0
            .prepare("SELECT * FROM reconciler_actions WHERE card_id = ? AND state IN ('intent','sent','failed') ORDER BY created_at")?;
        let rows = query.query_map([card_id], action_row)?;
        rows.collect()
    }

    /// Writes the key before the effect. `false` = a finished row holds it: do not act.
    pub fn claim(&self, key: &ActionKey, now: i64) -> Result<bool> {
        let changed = self.0.execute(
            "INSERT INTO reconciler_actions (card_id, step, commit_sha, round, state, attempts, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'intent', 1, ?5, ?5)
             ON CONFLICT(card_id, step, commit_sha, round) DO UPDATE SET state = 'intent', attempts = attempts + 1, updated_at = excluded.updated_at, note = NULL
             WHERE reconciler_actions.state IN ('intent','sent','failed','dropped')",
            params![key.card_id, key.step.as_str(), key.commit, key.round, now],
        )?;
        Ok(changed > 0)
    }

    pub fn settle(&self, key: &ActionKey, state: ActionState, now: i64, note: Option<&str>) -> Result<()> {
        self.0.execute(
            &format!("UPDATE reconciler_actions SET state = ?5, note = ?6, updated_at = ?7 WHERE {WHERE_KEY}"),
            params![key.card_id, key.step.as_str(), key.commit, key.round, state.as_str(), note, now],
        )?;
        Ok(())
    }

    /// Forgets the attempts of one key: a new request starts the count again.
    pub fn reset(&self, key: &ActionKey) -> Result<()> {
        self.0.execute(&format!("DELETE FROM reconciler_actions WHERE {WHERE_KEY}"), params![key.card_id, key.step.as_str(), key.commit, key.round])?;
        Ok(())
    }

    pub fn card(&self, card_id: &str) -> Result<Option<CardRecord>> {
        self.0
            .query_row("SELECT * FROM reconciler_cards WHERE card_id = ?", [card_id], |r| {
                let kind: String = r.get("kind")?;
                let reason = r.get::<_, Option<String>>("reason")?.unwrap_or_default();
                let resume_at = r.get::<_, Option<i64>>("resume_at")?.unwrap_or(0);
                let decision = match kind.as_str() {
                    "act" => Decision::Act {
                        step: r.get::<_, Option<String>>("step")?.and_then(|s| Step::parse(&s)).unwrap_or(Step::Close),
                        commit: r.get::<_, Option<String>>("commit_sha")?.unwrap_or_default(),
                        round: r.get::<_, Option<i64>>("round")?.unwrap_or(0),
                        reason,
                    },
                    "wait" => Decision::Wait { reason, resume_at, busy: false },
                    "person" => Decision::Person { reason, resume_at },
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
        let mut query = self.0.prepare("SELECT card_id FROM reconciler_cards WHERE project_id = ?")?;
        let rows = query.query_map([project_id], |r| r.get(0))?;
        rows.collect()
    }

    /// Keeps `since`, and the resume time, while the same answer holds: a wait
    /// that is rewritten every pass would otherwise never come due.
    pub fn save_card(&self, card_id: &str, project_id: &str, decision: &Decision, observed: &str, now: i64) -> Result<Decision> {
        let prev = self.card(card_id)?;
        let without_time = |d: &Decision| {
            let mut d = d.clone();
            if let Decision::Wait { resume_at, .. } | Decision::Person { resume_at, .. } = &mut d {
                *resume_at = 0;
            }
            d
        };
        let same = prev.as_ref().is_some_and(|p| without_time(&p.decision) == without_time(decision));
        let mut d = decision.clone();
        if let (true, Some(Decision::Wait { resume_at: held, .. } | Decision::Person { resume_at: held, .. })) =
            (same, prev.as_ref().map(|p| &p.decision))
        {
            if *held > now {
                if let Decision::Wait { resume_at, .. } | Decision::Person { resume_at, .. } = &mut d {
                    *resume_at = (*held).min(*resume_at);
                }
            }
        }
        let (kind, step, commit, round, reason, resume_at) = match &d {
            Decision::Act { step, commit, round, reason } => ("act", Some(step.as_str()), Some(commit.as_str()), Some(*round), Some(reason.as_str()), None),
            Decision::Wait { reason, resume_at, .. } => ("wait", None, None, None, Some(reason.as_str()), Some(*resume_at)),
            Decision::Person { reason, resume_at } => ("person", None, None, None, Some(reason.as_str()), Some(*resume_at)),
            Decision::None => ("none", None, None, None, None, None),
        };
        let since = prev.as_ref().filter(|_| same).map_or(now, |p| p.since);
        self.0.execute(
            "INSERT INTO reconciler_cards (card_id, project_id, kind, step, commit_sha, round, reason, resume_at, since, observed, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(card_id) DO UPDATE SET project_id = excluded.project_id, kind = excluded.kind, step = excluded.step, commit_sha = excluded.commit_sha,
               round = excluded.round, reason = excluded.reason, resume_at = excluded.resume_at, since = excluded.since, observed = excluded.observed, updated_at = excluded.updated_at",
            params![card_id, project_id, kind, step, commit, round, reason, resume_at, since, observed, now],
        )?;
        Ok(d)
    }

    pub fn forget_card(&self, card_id: &str) -> Result<()> {
        self.0.execute("DELETE FROM reconciler_cards WHERE card_id = ?", [card_id])?;
        Ok(())
    }

    /// One row per (card, kind, mine, today, commit, round): a standing difference is not logged twice.
    pub fn record_divergence(&self, d: &Divergence, now: i64) -> Result<()> {
        self.0.execute(
            "INSERT OR IGNORE INTO reconciler_divergences (card_id, project_id, kind, mine, today, commit_sha, round, reason, at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![d.card_id, d.project_id, d.kind.as_str(), d.mine, d.today, d.commit, d.round, d.reason, now],
        )?;
        Ok(())
    }

    pub fn divergences(&self, project_id: &str) -> Result<Vec<LoggedDivergence>> {
        let mut query = self.0.prepare(
            "SELECT card_id, project_id, kind, mine, today, commit_sha, round, reason, at
               FROM reconciler_divergences WHERE project_id = ? ORDER BY at DESC, rowid DESC LIMIT 200",
        )?;
        let rows = query.query_map([project_id], |r| {
            let kind: String = r.get(2)?;
            Ok(LoggedDivergence {
                divergence: Divergence {
                    card_id: r.get(0)?,
                    project_id: r.get(1)?,
                    kind: DivergenceKind::parse(&kind).unwrap_or(DivergenceKind::TodayActed),
                    mine: r.get(3)?,
                    today: r.get(4)?,
                    commit: r.get(5)?,
                    round: r.get(6)?,
                    reason: r.get(7)?,
                },
                at: r.get(8)?,
            })
        })?;
        rows.collect()
    }

    pub fn cards(&self, project_id: &str) -> Result<Vec<CardView>> {
        let mut out = Vec::new();
        for id in self.card_ids(project_id)? {
            if let Some(c) = self.card(&id)? {
                out.push(CardView { card_id: id, decision: c.decision, since: c.since });
            }
        }
        Ok(out)
    }
}
