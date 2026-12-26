//! A card back in review after a conflict: the yes that survives an identical
//! redo, and the pull request put on the delivered commit.

use super::git::{main_ref_of, query, same_work};
use super::step::{same_commit, stem_of, Conflicts};
use super::ConflictCard;
use crate::ci::api::Pushed;

impl Conflicts {
    /// Once per delivered commit: keeps or drops the yes given before the
    /// conflict and aligns the pull request. `true` = the card changed.
    pub async fn settle(&self, task_id: &str) -> bool {
        let host = &*self.host;
        let Some(card) = host.card(task_id).filter(|c| c.status == "review") else { return false };
        let (Some(branch), Some(commit)) = (card.delivery_branch.clone(), card.delivery_commit.clone()) else { return false };
        if host.log_rows(task_id, "delivery_settled").iter().any(|r| r.quote.as_deref() == Some(commit.as_str())) {
            return false;
        }
        let Some(repo) = host.repo_of(task_id) else { return false };
        let mut changed = false;
        let last = host.log_rows(task_id, "conflict_round").pop();
        if let Some(last) = last.filter(|l| l.owner.as_deref() == Some("human")) {
            if let Some(before) = last.quote.filter(|q| !same_commit(Some(q), Some(&commit))) {
                let base = main_ref_of(host, &repo).await;
                let same = same_work(host, &repo, &base, &before, &commit).await;
                // Read after the git calls: a word written while they ran counts too.
                let comments = host.card(task_id).map(|c| c.comments).unwrap_or_default();
                let withdrawn = self.yes_withdrawn(&comments, &last.at);
                if same && !withdrawn {
                    host.set_land_intent(task_id, Some("human"));
                }
                let said = if !same {
                    "Il contenuto è cambiato rifacendo la base: l'approvazione di prima non vale, la consegna si rivede." // allow-italian: note on the card
                } else if withdrawn {
                    "Base rifatta con contenuto identico, ma dopo il conflitto hai scritto sulla card o l'hai rimandata: l'approvazione di prima non vale." // allow-italian: note on the card
                } else {
                    "Base rifatta con contenuto identico: l'approvazione dell'unione resta valida." // allow-italian: note on the card
                };
                host.say(task_id, said, None);
                changed = true;
            }
        }
        let aligned = self.align_pull_request(&repo, &card, branch, &commit).await;
        if aligned.is_some() {
            host.log(task_id, "delivery_settled", None, &commit);
        }
        changed || aligned == Some(true)
    }

    /// The open pull request of the card shows the delivered commit, with no
    /// forced push. `None` = try again, `Some(true)` = it moved.
    async fn align_pull_request(&self, repo: &str, card: &ConflictCard, mut branch: String, commit: &str) -> Option<bool> {
        let host = &*self.host;
        let origin = query(host, repo, &["remote", "get-url", "origin"]).await;
        if origin.code != 0 || !origin.stdout.to_lowercase().contains("github.com") {
            return Some(false);
        }
        let port = host.github()?;
        let name = port.repo(repo).await.ok()?;
        let current = port.open_pull_request(repo, &name, &branch).await.ok()?;
        let past: Vec<&String> = card.past_branches.iter().filter(|b| **b != branch).collect();
        let mut olds = Vec::new();
        for old in past.iter().skip(past.len().saturating_sub(3)) {
            if let Some(found) = port.open_pull_request(repo, &name, old).await.ok()? {
                olds.push(found.number);
            }
        }
        let head = current.as_ref().and_then(|c| c.head_ref_oid.clone()).filter(|h| !h.is_empty());
        let stale = head.as_deref().is_some_and(|h| !same_commit(Some(h), Some(commit)));
        if !stale && olds.is_empty() {
            return Some(false);
        }
        if port.push(repo, commit, &branch, None).await.ok()? == Pushed::NonFastForward {
            // Commits on origin that the delivery does not have: a person's push is theirs to keep.
            let (current, head) = (current?, head?);
            if port.contains(repo, commit, &head).await.ok()? {
                return Some(false);
            }
            let fresh = format!("{}-{}", stem_of(&branch), commit.chars().take(7).collect::<String>());
            if port.push(repo, commit, &fresh, None).await.ok()? != Pushed::Done {
                return None;
            }
            query(host, repo, &["branch", "--force", &fresh, commit]).await;
            host.switch_branch(&card.id, &fresh).await;
            host.set_delivery_branch(&card.id, &fresh);
            host.log(&card.id, "conflict_branch", Some(&branch), &fresh);
            olds.push(current.number);
            branch = fresh;
        }
        if olds.is_empty() {
            return Some(true);
        }
        let title = format!("{} (card {})", card.text, card.id.chars().take(8).collect::<String>());
        let made = port.draft_pull_request(repo, &name, &branch, &title, "Replaces the earlier pull request of this card: its base was redone.").await.ok()?;
        for old in olds.iter().filter(|n| **n != made.number) {
            port.close_pull_request(repo, &name, *old, &format!("Superseded by #{}.", made.number)).await.ok()?;
        }
        let replaced: Vec<String> = olds.iter().map(|n| format!("#{n}")).collect();
        host.say(&card.id, &format!("La PR #{} porta la consegna nuova e sostituisce {}.", made.number, replaced.join(", ")), None); // allow-italian: note on the card
        Some(true)
    }
}
