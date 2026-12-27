//! `createConflictStep` (`conflict-step.ts`):
//! - a conflict only on generated lists is cured here, with no agent turn;
//! - anything else goes back to whoever wrote it, to redo the base on a branch
//!   that needs no forced push;
//! - after [`MAX_CONFLICT_ROUNDS`], or when a cap of send-backs refuses it, the
//!   card stops with the reason and is a person's;
//! - on redelivery an earlier yes holds only when the work is the same, and the
//!   card's pull request is put on the delivered commit.

use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_core::step_owners;

use super::git::{
    changed_by, main_ref_of, probe_merge, refresh_base, same_work, Delivered, MergeProbe, Refresh,
    MIGRATIONS_MANIFEST,
};
use super::log::*;
use crate::api::same_commit;
use crate::history::Git;
use crate::ports::flow::{CardBundle, FlowCards, FlowHost, FlowNote, FlowStore};
use crate::ports::{timeouts, ConflictHost, Pushed, StepMark};

/// The ports of the step, borrowed from the flow.
pub struct ConflictStep<'a> {
    pub store: &'a dyn FlowStore,
    pub cards: &'a dyn FlowCards,
    pub host: &'a dyn FlowHost,
    pub conflicts: &'a dyn ConflictHost,
}

#[derive(Clone, Debug, PartialEq)]
pub enum ConflictPlan {
    /// Cured with no agent: the card carries the new commit.
    Refreshed,
    /// Nothing to do now: GitHub is behind, or a command failed and is tried again.
    Wait(String),
    /// The cap is reached and said on the card.
    Exhausted,
    /// Send it back to its author, then [`ConflictStep::sent`] if the board took
    /// it, or [`ConflictStep::capped`] if a cap of send-backs refused it.
    Send(Box<SendBack>),
}

/// The send-back of one delivery, with the card as it was before it.
#[derive(Clone, Debug, PartialEq)]
pub struct SendBack {
    pub message: String,
    files: Vec<String>,
    new_branch: Option<String>,
    task: Value,
}

fn field<'a>(card: &'a Value, name: &str) -> &'a str {
    card[name].as_str().unwrap_or("")
}

/// The branch without its `-rN`.
fn stem(branch: &str) -> &str {
    match branch.rsplit_once("-r") {
        Some((stem, n)) if !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) => stem,
        _ => branch,
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Aligned {
    Moved,
    Same,
    Retry,
}

impl ConflictStep<'_> {
    fn read<T>(&self, query: impl Fn(&Connection) -> rusqlite::Result<T>) -> Result<T, String> {
        let mut out = Err("the database did not answer".to_owned());
        self.store
            .with(&mut |db| out = query(db).map_err(|e| e.to_string()));
        out
    }

    fn card(&self, task_id: &str) -> Option<CardBundle> {
        self.cards.get(task_id, None)
    }

    fn git(&self) -> Git<'_> {
        Git::query(self.conflicts.runner())
    }

    fn write(
        &self,
        task_id: &str,
        step: &str,
        quote: &str,
        owner: Option<&str>,
    ) -> Result<(), String> {
        self.conflicts
            .mark(task_id, StepMark::Log { step, quote, owner })
            .map(drop)
    }

    fn say(&self, task_id: &str, content: &str, replaces: Option<&str>) -> Result<(), String> {
        self.cards.add_comment(&FlowNote {
            task_id,
            author: "system",
            kind: Some("service"),
            content,
            replaces,
            once: replaces.is_some(),
        })?;
        if let Some(CardBundle { task, .. }) = self.card(task_id) {
            self.host.broadcast(
                json!({ "type": "task:updated", "projectId": task["projectId"], "task": task }),
            );
        }
        Ok(())
    }

    /// A name past every `-rN` the card has, here or on origin: the rounds
    /// restart, the names never do.
    fn next_branch(&self, repo: &str, task: &Value) -> String {
        let branch = field(task, "deliveryBranch");
        let stem = stem(branch);
        let here = self
            .git()
            .run(
                repo,
                &[
                    "for-each-ref",
                    "--format=%(refname)",
                    "refs/heads",
                    "refs/remotes/origin",
                ],
            )
            .stdout;
        let writes = Git {
            timeout: timeouts::WRITE,
            ..self.git()
        };
        let there = writes
            .run(
                repo,
                &[
                    "ls-remote",
                    "--heads",
                    "origin",
                    &format!("refs/heads/{stem}-r*"),
                ],
            )
            .stdout;
        let past = task["pastDeliveryBranches"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str);
        let taken = past
            .chain([branch])
            .chain(here.lines())
            .chain(there.lines())
            .filter_map(|line| line.split_whitespace().last())
            .map(|name| {
                name.strip_prefix("refs/heads/")
                    .or_else(|| name.strip_prefix("refs/remotes/origin/"))
                    .unwrap_or(name)
            })
            .filter_map(|name| {
                name.strip_prefix(stem)?
                    .strip_prefix("-r")?
                    .parse::<u64>()
                    .ok()
            });
        format!(
            "{stem}-r{}",
            taken.max().unwrap_or(1).max(1).saturating_add(1)
        )
    }

    fn exhaust(&self, task: &Value, files: &[String], after: &str) -> Result<ConflictPlan, String> {
        let (id, commit) = (field(task, "id"), field(task, "deliveryCommit"));
        self.conflicts
            .mark(id, StepMark::ConflictForPerson(Some(commit)))?;
        // Every time, a land asked again on the same stuck commit too: left in place, the sweep queues it forever.
        self.cards.set_land_intent(id, None)?;
        if !same_commit(
            self.read(|db| stuck_conflict_commit(db, id))?.as_deref(),
            Some(commit),
        ) {
            self.write(id, EXHAUSTED, commit, None)?;
            let named = files
                .iter()
                .take(20)
                .cloned()
                .collect::<Vec<_>>()
                .join(", ");
            let on = if named.is_empty() {
                String::new()
            } else {
                format!(" File: {named}.")
            };
            self.say(
                id,
                &format!("{STUCK_NOTE} c'è ancora {after}.{on} Tocca a: una persona."),
                Some(STUCK_NOTE),
            )?; // allow-italian: user-facing board comment
        }
        Ok(ConflictPlan::Exhausted)
    }

    fn out_of_rounds(&self, task: &Value, files: &[String]) -> Result<ConflictPlan, String> {
        self.exhaust(task, files, &format!("dopo {MAX_CONFLICT_ROUNDS} giri")) // allow-italian: user-facing board comment
    }

    /// `files`: the ones the caller saw conflict. `force`: the land itself saw a
    /// conflict, so "nothing mechanical to do" is the author's.
    pub fn plan(
        &self,
        task_id: &str,
        files: &[String],
        force: bool,
    ) -> Result<ConflictPlan, String> {
        let Some(CardBundle { task, comments, .. }) = self.card(task_id) else {
            return Ok(ConflictPlan::Wait("the card is gone".into()));
        };
        let (branch, commit) = (
            field(&task, "deliveryBranch").to_owned(),
            field(&task, "deliveryCommit").to_owned(),
        );
        if branch.is_empty() || commit.is_empty() {
            return Ok(ConflictPlan::Wait("the card carries no delivery".into()));
        }
        let mut files = files.to_vec();
        let rounds = || self.read(|db| conflict_rounds(db, task_id, &comments));
        let Some(repo) = self.host.integration_repo(task_id) else {
            // No checkout to read: back to the author with what the caller saw, rounds counted all the same.
            if rounds()? >= MAX_CONFLICT_ROUNDS {
                return self.out_of_rounds(&task, &files);
            }
            let message = conflict_instructions(&Instructions {
                files: &files,
                who: &[],
                new_branch: None,
                node: false,
            });
            return Ok(ConflictPlan::Send(Box::new(SendBack {
                message,
                files,
                new_branch: None,
                task,
            })));
        };
        let runner = self.conflicts.runner();
        let base = main_ref_of(runner, &repo);
        let probe = probe_merge(
            runner,
            &|out| self.conflicts.conflicted_files(out),
            &repo,
            base,
            &commit,
        );
        if let MergeProbe::Conflict(seen) = &probe {
            for file in seen
                .iter()
                .filter(|f| !files.contains(f))
                .cloned()
                .collect::<Vec<_>>()
            {
                files.push(file);
            }
        }
        if files.iter().all(|f| f == MIGRATIONS_MANIFEST) && probe != MergeProbe::Unknown {
            let at = Delivered {
                repo: &repo,
                base,
                branch: &branch,
                commit: &commit,
            };
            match refresh_base(runner, &at, &self.conflicts.realign_dir()?, &|cwd| {
                self.conflicts.regenerate_manifest(cwd)
            }) {
                Refresh::Refreshed(fresh) => {
                    self.adopt(&task, &at, &fresh)?;
                    return Ok(ConflictPlan::Refreshed);
                }
                // A cure that fails while a merge is being made counts as a round: the author takes it.
                Refresh::Failed(why) if !force => return Ok(ConflictPlan::Wait(why)),
                Refresh::Nothing if !force => {
                    return Ok(ConflictPlan::Wait("main is already in the branch".into()))
                }
                Refresh::NeedsAuthor(unmerged) => files = unmerged,
                Refresh::Failed(_) | Refresh::Nothing | Refresh::Blocked => {}
            }
        }
        if rounds()? >= MAX_CONFLICT_ROUNDS {
            return self.out_of_rounds(&task, &files);
        }
        let node = self.conflicts.on_node(&task);
        let published = !node
            && self
                .git()
                .run(
                    &repo,
                    &[
                        "rev-parse",
                        "--verify",
                        "--quiet",
                        &format!("refs/remotes/origin/{branch}"),
                    ],
                )
                .code
                == 0;
        let new_branch = published.then(|| self.next_branch(&repo, &task));
        let who = changed_by(runner, &repo, base, &commit, &files, &|sha| {
            self.card_of(sha)
        });
        let message = conflict_instructions(&Instructions {
            files: &files,
            who: &who,
            new_branch: new_branch.as_deref(),
            node,
        });
        Ok(ConflictPlan::Send(Box::new(SendBack {
            message,
            files,
            new_branch,
            task,
        })))
    }

    /// The card a commit on main was delivered by.
    fn card_of(&self, sha: &str) -> Option<(String, String)> {
        self.read(|db| {
            db.query_row(
                "SELECT id, text FROM tasks WHERE delivery_commit = ? LIMIT 1",
                [sha],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
        })
        .ok()
        .flatten()
    }

    /// The card takes the commit of the cure. A yes moves with the same work only.
    fn adopt(&self, task: &Value, at: &Delivered<'_>, fresh: &str) -> Result<(), String> {
        let id = field(task, "id");
        let reviewed = self.read(|db| step_owners::review_ok_commit(db, id))?;
        let same = same_work(self.conflicts.runner(), at.repo, at.base, at.commit, fresh);
        self.host.capture_delivery(id)?;
        if same && same_commit(reviewed.as_deref(), Some(at.commit)) {
            self.conflicts.mark(id, StepMark::ReviewOk(fresh))?;
        }
        if !same && field(task, "landIntent") == "human" {
            self.cards.set_land_intent(id, None)?;
        }
        let short: String = fresh.chars().take(10).collect();
        self.say(id, &format!("Main è stato unito nel ramo `{}` e l'elenco delle migrazioni rigenerato, senza un turno di agente (commit `{short}`).", at.branch), None)
        // allow-italian: user-facing board comment
    }

    /// The board took the send-back: the round is counted, and only now the
    /// card's worktree moves to the new branch.
    pub fn sent(&self, back: &SendBack) -> Result<(), String> {
        let (id, commit) = (field(&back.task, "id"), field(&back.task, "deliveryCommit"));
        if let Some(new) = &back.new_branch {
            self.write(id, BRANCH, new, Some(field(&back.task, "deliveryBranch")))?;
        }
        // A person's "land it" was about this content: it waits to see what comes back.
        let asked = field(&back.task, "landIntent") == "human";
        let comments = self.card(id).map(|b| b.comments).unwrap_or_default();
        let asked_at: Option<String> = self
            .read(|db| {
                db.query_row("SELECT land_intent_at FROM tasks WHERE id = ?", [id], |r| {
                    r.get(0)
                })
                .optional()
            })?
            .flatten();
        let held =
            (asked && !asked_at.is_some_and(|at| yes_withdrawn(&comments, &at))).then_some("human");
        let owner = self.read(|db| held_yes(db, id, commit, &comments, held))?;
        self.write(id, ROUND, commit, owner.as_deref())?;
        if asked {
            self.cards.set_land_intent(id, None)?;
        }
        if let Some(new) = &back.new_branch {
            if let Err(error) = self.conflicts.switch_branch(id, new) {
                self.host.log(&format!(
                    "[conflict] {id}: worktree not moved to {new}: {error}"
                ));
            }
        }
        Ok(())
    }

    /// A cap of send-backs refused it: the card stops, and says so.
    pub fn capped(&self, back: &SendBack) -> Result<(), String> {
        self.exhaust(&back.task, &back.files, "e la card è al tetto dei rimandi")
            .map(drop) // allow-italian: user-facing board comment
    }

    /// A card back in review: once per delivered commit, keeps or drops the yes
    /// given before the conflict and puts the pull request on the new commit.
    /// `true` = something on the card changed.
    pub fn settle(&self, task_id: &str) -> Result<bool, String> {
        // The row and the log first: the sweep asks every review card, and reading one loads its whole thread.
        type Row = (Option<String>, Option<String>, Option<String>);
        let row: Option<Row> = self.read(|db| {
            db.query_row(
                "SELECT status, delivery_branch, delivery_commit FROM tasks WHERE id = ?",
                [task_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
        })?;
        let Some((Some(status), Some(branch), Some(commit))) = row else {
            return Ok(false);
        };
        if status != "review"
            || branch.is_empty()
            || commit.is_empty()
            || self
                .read(|db| rows(db, task_id, SETTLED))?
                .iter()
                .any(|r| r.quote.as_deref() == Some(&commit))
        {
            return Ok(false);
        }
        let Some(CardBundle { task, .. }) = self.card(task_id) else {
            return Ok(false);
        };
        let Some(repo) = self.host.integration_repo(task_id) else {
            return Ok(false);
        };
        let mut changed = false;
        let last = self
            .read(|db| rows(db, task_id, ROUND))?
            .pop()
            .filter(|r| r.owner.as_deref() == Some("human"));
        if let Some((before, at)) = last
            .and_then(|r| Some((r.quote?, r.at)))
            .filter(|(before, _)| !same_commit(Some(before), Some(&commit)))
        {
            let runner = self.conflicts.runner();
            let same = same_work(runner, &repo, main_ref_of(runner, &repo), &before, &commit);
            // Read after the git calls: a word written while they ran counts too.
            let withdrawn = yes_withdrawn(
                &self.card(task_id).map(|b| b.comments).unwrap_or_default(),
                &at,
            );
            if same && !withdrawn {
                self.cards.set_land_intent(task_id, Some("human"))?;
            }
            let words = if !same {
                "Il contenuto è cambiato rifacendo la base: l'approvazione di prima non vale, la consegna si rivede."
            // allow-italian: user-facing board comment
            } else if withdrawn {
                "Base rifatta con contenuto identico, ma dopo il conflitto hai scritto sulla card o l'hai rimandata: l'approvazione di prima non vale."
            // allow-italian: user-facing board comment
            } else {
                "Base rifatta con contenuto identico: l'approvazione dell'unione resta valida."
                // allow-italian: user-facing board comment
            };
            self.say(task_id, words, None)?;
            changed = true;
        }
        let aligned = self.align_pull_request(&repo, &task)?;
        if aligned != Aligned::Retry {
            self.write(task_id, SETTLED, &commit, None)?;
        }
        Ok(changed || aligned == Aligned::Moved)
    }

    /// The open pull request of the card shows the delivered commit, with no
    /// forced push. GitHub not answering is asked again.
    fn align_pull_request(&self, repo: &str, task: &Value) -> Result<Aligned, String> {
        let origin = self.git().run(repo, &["remote", "get-url", "origin"]);
        if origin.code != 0 || !origin.stdout.to_lowercase().contains("github.com") {
            return Ok(Aligned::Same);
        }
        let (id, commit) = (field(task, "id"), field(task, "deliveryCommit"));
        let mut branch = field(task, "deliveryBranch").to_owned();
        let port = self.conflicts.pulls()?;
        let Ok(name) = port.repo(repo) else {
            return Ok(Aligned::Retry);
        };
        let Ok(current) = port.open_pull_request(repo, &name, &branch) else {
            return Ok(Aligned::Retry);
        };
        let mut olds = Vec::new();
        let past: Vec<&str> = task["pastDeliveryBranches"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|b| *b != branch)
            .collect();
        for old in &past[past.len().saturating_sub(3)..] {
            match port.open_pull_request(repo, &name, old) {
                Ok(found) => olds.extend(found.map(|pr| pr.number)),
                Err(_) => return Ok(Aligned::Retry),
            }
        }
        let head = current
            .as_ref()
            .and_then(|pr| pr.head_ref_oid.as_deref())
            .filter(|h| !h.is_empty());
        let stale = head.is_some_and(|h| !same_commit(Some(h), Some(commit)));
        if !stale && olds.is_empty() {
            return Ok(Aligned::Same);
        }
        match port.push(repo, commit, &branch, None) {
            Err(_) => return Ok(Aligned::Retry),
            Ok(Pushed::Pushed) => {}
            Ok(Pushed::NonFastForward) => {
                // Commits on origin that the delivery does not have: a person's push is theirs to keep.
                let (Some(open), Some(Ok(ahead))) =
                    (&current, head.map(|h| port.contains(repo, commit, h)))
                else {
                    return Ok(Aligned::Retry);
                };
                if ahead {
                    return Ok(Aligned::Same);
                }
                let fresh = format!(
                    "{}-{}",
                    stem(&branch),
                    commit.chars().take(7).collect::<String>()
                );
                if port.push(repo, commit, &fresh, None) != Ok(Pushed::Pushed) {
                    return Ok(Aligned::Retry);
                }
                self.git().run(repo, &["branch", "--force", &fresh, commit]);
                if let Err(error) = self.conflicts.switch_branch(id, &fresh) {
                    self.host.log(&format!(
                        "[conflict] {id}: worktree not moved to {fresh}: {error}"
                    ));
                }
                self.conflicts.set_delivery_branch(id, &fresh)?;
                self.write(id, BRANCH, &fresh, Some(&branch))?;
                olds.push(open.number);
                branch = fresh;
            }
        }
        if olds.is_empty() {
            return Ok(Aligned::Moved);
        }
        let title = format!(
            "{} (card {})",
            field(task, "text"),
            id.chars().take(8).collect::<String>()
        );
        let Ok(made) = port.draft_pull_request(
            repo,
            &name,
            &branch,
            &title,
            "Replaces the earlier pull request of this card: its base was redone.",
        ) else {
            return Ok(Aligned::Retry);
        };
        for old in olds.iter().filter(|n| **n != made) {
            if port
                .close_pull_request(repo, &name, *old, &format!("Superseded by #{made}."))
                .is_err()
            {
                return Ok(Aligned::Retry);
            }
        }
        let replaced = olds
            .iter()
            .map(|n| format!("#{n}"))
            .collect::<Vec<_>>()
            .join(", ");
        self.say(
            id,
            &format!("La PR #{made} porta la consegna nuova e sostituisce {replaced}."),
            None,
        )?; // allow-italian: user-facing board comment
        Ok(Aligned::Moved)
    }
}
