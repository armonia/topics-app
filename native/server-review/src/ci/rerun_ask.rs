//! The card that waits for a broken CI unblocks itself: the review sweep asks
//! GitHub to run the empty runs of its commit again, within the ceiling kept on
//! the card, and says it on the card.

use std::sync::Arc;

use serde_json::Value;
use topics_server_core::js::now_ms;

use super::github::GithubPort;
use super::js;
use super::phase::{updated, Publish};
use super::zero_job::{rerun_zero_job_runs, ZeroJobRerun, ZERO_JOB_RERUN_MAX};
use crate::ports::ci::{Board, Got, Lands, NewComment, RerunStore, Task, TaskPatch, TaskUpdate};

pub struct CiRerunAsk {
    pub board: Arc<dyn Board>,
    pub lands: Arc<dyn Lands>,
    pub github: Arc<dyn GithubPort>,
    pub store: Arc<dyn RerunStore>,
    pub publish: Publish,
}

impl CiRerunAsk {
    /// One line replaced at every attempt, and a question for a person once the
    /// ceiling is spent: from there nothing moves by itself.
    pub async fn ask(&self, task: &Task) {
        let Some(commit) = task.filled("deliveryCommit").filter(|_| self.lands.offers().integration_repo) else { return };
        let Some(repo_path) = self.lands.integration_repo(task.id()).await.filter(|r| !r.is_empty()) else { return };
        let Some(repo) = self.github.repo(&repo_path).await.ok().filter(|r| !r.is_empty()) else { return };
        let out = rerun_zero_job_runs(&*self.github, &*self.store, task.id(), &repo, commit, false, now_ms()).await;
        let (short, id) = (js::cut(commit, 8), js::cut(task.id(), 8));
        match out {
            ZeroJobRerun::Rerun { runs, tries, .. } if !runs.is_empty() => {
                eprintln!("[ci-rerun] {id}: {} run a zero job rilanciate ({tries}/{ZERO_JOB_RERUN_MAX})", runs.len());
                if let Err(e) = self.say(task, &short, tries).await {
                    eprintln!("[ci-rerun] nota non scritta per {}: {e}", task.id());
                }
            }
            ZeroJobRerun::Capped { .. } if !task.asks_a_person() => {
                let human_ask = format!(
                    "La CI non parte su `{short}`: {ZERO_JOB_RERUN_MAX} rilanci e le run chiudono senza nessun job. Guarda il file del workflow su GitHub e decidi se atterrare comunque."
                );
                let patch = TaskPatch { human_ask: Some(human_ask), ..TaskPatch::default() };
                let update = TaskUpdate { task_id: task.id().into(), actor: "human".into(), by: "system".into(), project_id: Some(task.project_id().into()), patch, status_reason: None };
                // It stays in review either way.
                if let Ok(asked) = self.board.update(update).await {
                    self.tell(task, asked.0);
                }
            }
            _ => {}
        }
    }

    async fn say(&self, task: &Task, short: &str, tries: i64) -> Got<()> {
        let words = format!(
            "CI senza job: rilanciata su `{short}` (tentativo {tries} di {ZERO_JOB_RERUN_MAX}). Appena dà un esito la barra si rimisura e la card atterra con la decisione che era già stata presa."
        );
        self.board.add_comment(NewComment::service(task.id(), words).replacing(&["CI senza job: rilanciata"])).await?;
        if let Some(card) = self.board.get(task.id(), Some(task.project_id())).await? {
            self.tell(task, card.task.0);
        }
        Ok(())
    }

    fn tell(&self, task: &Task, fresh: Value) {
        (self.publish)(updated(task.project_id(), fresh));
    }
}
