//! `boot/delivery-audit.ts`, its landing half: the passes that check what reached
//! main, and when each one runs.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use serde_json::json;
use topics_server_core::js;
use topics_server_core::rusqlite::OptionalExtension;

use super::{rows, str_of, RecordError, Records, Row};
use crate::api::LandingState;
use crate::ports::{
    BootPasses, CardLife, Command, MergedCard, NewComment, Runner, UnpushedVerdict,
};

/// Between two repositories: one git at a time, with room for the system.
pub const REPO_PAUSE: Duration = Duration::from_millis(1_500);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Pass {
    LandingAudit,
    MergedPullRequests,
    ProductionCheckout,
    UnpushedLands,
}

/// When a pass runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Timer {
    pub pass: Pass,
    pub first: Duration,
    pub every: Duration,
    /// The interval counts from the first run, not from boot.
    pub every_from_first: bool,
}

/// The timers to arm. `quiet_skip` says whether quiet mode turns a pass off,
/// `boot_delay` shortens the first wait in tests (`bootTimerDelay`).
pub fn timers(
    quiet_skip: &dyn Fn(&str) -> bool,
    boot_delay: &dyn Fn(Duration) -> Duration,
) -> Vec<Timer> {
    let minutes = |n: u64| Duration::from_secs(n * 60);
    let timer = |pass, first: u64, every, every_from_first| Timer {
        pass,
        first: boot_delay(Duration::from_secs(first)),
        every,
        every_from_first,
    };
    // 31 minutes against the 30 of the worktree GC: the two drift apart.
    let mut out = vec![timer(Pass::LandingAudit, 180, minutes(31), false)];
    if !quiet_skip("merged pull requests close their cards (GitHub)") {
        out.push(timer(Pass::MergedPullRequests, 300, minutes(10), false));
    }
    if !quiet_skip("production checkout check") {
        out.push(timer(Pass::ProductionCheckout, 540, minutes(10), true));
    }
    if !quiet_skip("unpushed lands sweep (git push)") {
        out.push(timer(Pass::UnpushedLands, 240, minutes(10), true));
    }
    out
}

/// `TOPICS_DELIVERY_REF_RETENTION_DAYS`, read as `Number()`; `None` keeps every ref for ever.
pub fn ref_retention_days(env: Option<&str>, default: f64) -> Option<f64> {
    let days = match env.map(super::text::js_trim) {
        None => default,
        Some("") => 0.0,
        Some(text) => text.parse().ok()?,
    };
    (days.is_finite() && days > 0.0).then_some(days)
}

/// The last refusal said for each repository: a hook that refuses on purpose says
/// the same thing every ten minutes, and the log needs it once.
#[derive(Default)]
pub struct Refusals(HashMap<String, String>);

/// Asks the script of the server's own tree whether the live checkout is sound; the
/// script raises the alarm, its words go to the log.
pub fn check_production_checkout(runner: &dyn Runner, script: &str, live: Option<&str>) {
    let Some(live) = live else { return };
    let out = runner.run(&Command {
        argv: &["bash", script, live],
        cwd: Some(live),
        timeout: Duration::from_secs(60),
        ..Default::default()
    });
    let said = out.stdout.trim();
    if !said.is_empty() {
        eprintln!("[live-checkout] {said}");
    }
}

fn text(row: &Row, column: &str) -> Option<String> {
    str_of(row, column).map(str::to_string)
}

impl Records<'_> {
    /// The audit, then the two passes that write into the repositories: refs that
    /// expired and branches of closed cards. Quiet mode keeps only the audit.
    pub fn run_landing_audit(
        &self,
        passes: &dyn BootPasses,
        retention_days: Option<f64>,
        quiet_skip: &dyn Fn(&str) -> bool,
    ) {
        passes.audit();
        if !quiet_skip("delivery and land-carry refs pruned in project repos") {
            self.prune_kept_deliveries(passes, retention_days);
        }
        if !quiet_skip("finished branches removed from origin") {
            let mut seen = HashSet::new();
            let repos: Vec<String> = passes
                .projects()
                .into_iter()
                .filter(|p| {
                    !p.is_empty() && seen.insert(p.clone()) && std::path::Path::new(p).exists()
                })
                .collect();
            passes.sweep_finished_branches(&repos, REPO_PAUSE);
        }
    }

    fn prune_kept_deliveries(&self, passes: &dyn BootPasses, retention_days: Option<f64>) {
        let Some(days) = retention_days else { return };
        // A card the database does not know is kept: a repository can carry more than one board.
        let life = |task: &str| -> Result<CardLife, String> {
            let found = self.db.query_row(
                "SELECT status, completed_at FROM tasks WHERE id = ?",
                [task],
                |r| {
                    Ok(CardLife {
                        status: r.get(0)?,
                        completed_at: r.get(1)?,
                    })
                },
            );
            Ok(found
                .optional()
                .map_err(|e| e.to_string())?
                .unwrap_or_default())
        };
        let mut seen = HashSet::new();
        for repo in passes.projects() {
            if repo.is_empty()
                || !std::path::Path::new(&repo).exists()
                || !seen.insert(repo.clone())
            {
                continue;
            }
            let pruned = passes.prune_delivery_refs(&repo, days, &life).and_then(|summary| {
                if let Some((dropped, kept)) = summary.filter(|s| s.0 > 0) {
                    println!("[delivery-refs] {dropped} ref lasciati cadere, {kept} tenuti {{ repo: {repo} }}"); // allow-italian: line of the server log
                }
                passes.prune_carry_refs(&repo)
            });
            match pruned {
                Ok(0) => {}
                Ok(expired) => {
                    println!("[land-carry] {expired} foto scadute tolte {{ repo: {repo} }}")
                } // allow-italian: line of the server log
                Err(error) => eprintln!("[delivery-refs] potatura fallita {error}"), // allow-italian: line of the server log
            }
        }
    }

    fn redraw(&self, passes: &dyn BootPasses, project: &str, id: &str) {
        if let Some(card) = self.board.card_in_full(id) {
            passes.broadcast(json!({ "type": "task:updated", "projectId": project, "task": card }));
        }
    }

    /// Lands whose push failed go to origin again, on every repository; then each
    /// waiting card is judged against the main that is now published. A push of
    /// main does not prove that the merge of a card is in it.
    pub fn sweep_unpushed_lands(
        &self,
        passes: &dyn BootPasses,
        refusals: &mut Refusals,
    ) -> Result<(), RecordError> {
        let mut seen = HashSet::new();
        let repos: Vec<String> = passes
            .selectable_projects()
            .into_iter()
            .filter(|r| seen.insert(r.clone()))
            .collect();
        let waiting = rows(self.db, "SELECT id, project_id, delivery_commit FROM tasks WHERE landing_state = 'unpushed' AND archived = 0", [])?;
        let mut pushed: Vec<(String, usize)> = vec![];
        let outcome = passes.push_unpushed_mains(&repos, REPO_PAUSE, &mut |repo, commits| {
            pushed.push((repo.to_string(), commits))
        });
        for (repo, commits) in &pushed {
            let project = passes.project_id_for_path(repo);
            if *commits > 0 {
                println!(
                    "[land-push] {commits} commit di main portati su origin {{ repo: {repo} }}"
                ); // allow-italian: line of the server log
            }
            let cards: Vec<(String, Option<String>)> = waiting
                .iter()
                .filter(|r| str_of(r, "project_id") == Some(&project))
                .filter_map(|r| Some((text(r, "id")?, text(r, "delivery_commit"))))
                .collect();
            let verdicts = passes
                .judge_unpushed(repo, &cards)
                .map_err(RecordError::Failed)?;
            for ((id, _), verdict) in cards.iter().zip(verdicts) {
                let at = js::iso_time(js::now_ms());
                let content = match verdict {
                    // Git could not answer: the card is left alone.
                    UnpushedVerdict::Unknown => continue,
                    UnpushedVerdict::OnMain => {
                        self.record_landing_state(id, LandingState::Landed, &at, true)?;
                        self.settle_landed(
                            id,
                            Some("system"),
                            "landed: the merge is on origin/main",
                        )?;
                        "Main portato su origin: il land ora è anche su GitHub."
                        // allow-italian: thread note a person reads
                    }
                    UnpushedVerdict::NotOnMain => {
                        self.record_landing_state(id, LandingState::Unlanded, &at, false)?;
                        "Main è su origin, ma il merge di questa card non c'è: il lavoro non è su main. La card resta aperta."
                        // allow-italian: thread note a person reads
                    }
                };
                self.say(NewComment {
                    task_id: id,
                    author: "system",
                    kind: Some("service"),
                    content: content.into(),
                    ..Default::default()
                });
                self.redraw(passes, &project, id);
            }
        }
        for (repo, result) in outcome {
            match result {
                Ok(()) => {
                    refusals.0.remove(&repo);
                }
                Err(why) if why.is_empty() => {
                    refusals.0.remove(&repo);
                }
                Err(why) => {
                    if refusals.0.get(&repo) != Some(&why) {
                        eprintln!("[land-push] {repo}: {why}");
                    }
                    refusals.0.insert(repo, why);
                }
            }
        }
        Ok(())
    }

    /// The cards whose pull request may have entered main, whatever their column.
    pub fn merged_pull_request_cards(
        &self,
        passes: &dyn BootPasses,
    ) -> Result<Vec<MergedCard>, RecordError> {
        let repos: HashMap<String, String> = passes
            .selectable_projects()
            .into_iter()
            .map(|dir| (passes.project_id_for_path(&dir), dir))
            .collect();
        let found = rows(
            self.db,
            "SELECT id, project_id, status, landing_state, COALESCE(NULLIF(TRIM(delivery_branch), ''), NULLIF(TRIM(prior_branch), '')) AS branch,
                    COALESCE(NULLIF(TRIM(delivery_commit), ''), NULLIF(TRIM(prior_commit), '')) AS commit_sha, reopened_at
               FROM tasks WHERE archived = 0 AND (status != 'done' OR landing_state = 'unlanded')
                AND COALESCE(NULLIF(TRIM(delivery_branch), ''), NULLIF(TRIM(prior_branch), '')) IS NOT NULL",
            [],
        )?;
        let card = |r: &Row| {
            let project_id = text(r, "project_id")?;
            Some(MergedCard {
                id: text(r, "id")?,
                status: text(r, "status")?,
                landing_state: text(r, "landing_state"),
                branch: text(r, "branch")?,
                repo_path: repos.get(&project_id)?.clone(),
                project_id,
                delivery_commit: text(r, "commit_sha"),
                reopened_at: text(r, "reopened_at"),
            })
        };
        Ok(found.iter().filter_map(card).collect())
    }

    /// A card whose pull request entered main closes as done.
    pub fn sweep_merged_pull_requests(&self, passes: &dyn BootPasses) -> Result<(), RecordError> {
        let cards = self.merged_pull_request_cards(passes)?;
        if !cards.is_empty() {
            passes.settle_merged(&cards, &mut |card| {
                self.redraw(passes, &card.project_id, &card.id)
            });
        }
        Ok(())
    }
}
