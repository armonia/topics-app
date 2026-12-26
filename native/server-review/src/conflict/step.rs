//! The rounds and the send back to the author.

use std::collections::HashSet;
use std::sync::Arc;

use serde_json::Value;

use super::git::{changed_by, git, main_ref_of, probe_merge, query, refresh_base, same_work, ChangedBy, MergeProbe, Refresh, Span, MIGRATIONS_MANIFEST};
use super::{ConflictCard, ConflictHost, MAX_CONFLICT_ROUNDS};

const STUCK_NOTE: &str = "Card ferma: il conflitto con main"; // allow-italian: note on the card
const HUMAN_AUTHOR: &str = "user";

/// A send back the caller has to make: then [`Conflicts::sent`] or
/// [`Conflicts::capped`].
#[derive(Clone, Debug)]
pub struct SendBack {
    pub message: String,
    card: ConflictCard,
    files: Vec<String>,
    new_branch: Option<String>,
}

#[derive(Debug)]
pub enum Plan {
    /// Cured with no agent: the card carries the new commit.
    Refreshed,
    /// Nothing to do now: a command failed and is tried again.
    Wait(String),
    /// The cap is reached and said on the card.
    Exhausted,
    Send(Box<SendBack>),
}

pub(super) fn field<'a>(comment: &'a Value, key: &str) -> &'a str {
    comment.get(key).and_then(Value::as_str).unwrap_or_default()
}

pub(super) fn same_commit(a: Option<&str>, b: Option<&str>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) if a.len() >= 7 && b.len() >= 7 => a.starts_with(b) || b.starts_with(a),
        _ => false,
    }
}

/// `from` and `to` of a status line (`from→to · reason`).
fn status_move(content: &str) -> Option<(&str, &str)> {
    let (from, rest) = content.split_once('→')?;
    Some((from.trim(), rest.split(" · ").next().unwrap_or_default().trim()))
}

/// The branch name without its `-rN`.
pub(super) fn stem_of(branch: &str) -> &str {
    match branch.rsplit_once("-r") {
        Some((stem, n)) if !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) => stem,
        _ => branch,
    }
}

/// What the author reads: the files, who changed them, how to redo the base.
pub fn instructions(files: &[String], who: &[ChangedBy], new_branch: Option<&str>, node: bool) -> String {
    let branch = match new_branch {
        _ if node => "La corsa nasce già su un ramo nuovo: resta su quello, senza cambiarlo né pubblicarlo a mano. ".to_string(), // allow-italian: the message the agent reads
        Some(b) => format!("Lavora sul ramo nuovo `{b}`: se il worktree non è già lì, `git switch -c {b}`. "), // allow-italian: the message the agent reads
        None => String::new(),
    };
    let publish = if new_branch.is_some() { "Poi pubblica il ramo nuovo con `git push -u origin HEAD` (nessun push forzato: la PR nuova sostituisce la vecchia). " } else { "" }; // allow-italian: the message the agent reads
    let mut parts = vec!["Il ramo consegnato è in conflitto con main: tocca a te, che hai scritto la modifica.".to_string()]; // allow-italian: the message the agent reads
    if !files.is_empty() {
        let list: Vec<String> = files.iter().take(20).map(|f| format!("- {f}")).collect();
        parts.push(format!("File in conflitto:\n{}", list.join("\n"))); // allow-italian: the message the agent reads
    }
    if !who.is_empty() {
        let list: Vec<String> = who.iter().map(|w| format!("- {}{}", w.card.as_ref().map(|c| format!("card {c}: ")).unwrap_or_default(), w.title)).collect();
        parts.push(format!("Su main li ha cambiati:\n{}\nIl loro lavoro deve restare, insieme al tuo.", list.join("\n"))); // allow-italian: the message the agent reads
    }
    parts.push(format!(
        "{branch}Rifai la base: `git fetch origin main && git rebase origin/main` (senza un remote: `git rebase main`), mai un merge di main nel ramo; risolvi durante la rebase e `git rebase --continue`. {publish}Infine rimetti in review." // allow-italian: the message the agent reads
    ));
    parts.join("\n\n")
}

#[derive(Clone)]
pub struct Conflicts {
    pub(super) host: Arc<dyn ConflictHost>,
}

impl Conflicts {
    pub fn new(host: Arc<dyn ConflictHost>) -> Self {
        Self { host }
    }

    /// A person's yes to the land is taken back by what they do after it: a word
    /// on the card, or sending it back from review.
    pub(super) fn yes_withdrawn(&self, comments: &[Value], since: &str) -> bool {
        comments.iter().any(|c| {
            if field(c, "createdAt") < since {
                return false;
            }
            if self.host.is_person_word(c) {
                return true;
            }
            if field(c, "kind") != "status" || field(c, "author") != HUMAN_AUTHOR || matches!(field(c, "origin"), "api" | "mcp") {
                return false;
            }
            status_move(field(c, "content")).is_some_and(|(from, to)| from == "review" && to != "done")
        })
    }

    /// Rounds since a person last wrote on the card.
    fn rounds(&self, card: &ConflictCard) -> usize {
        let since = card.comments.iter().filter(|c| self.host.is_person_word(c)).map(|c| field(c, "createdAt")).max().unwrap_or_default();
        self.host.log_rows(&card.id, "conflict_round").iter().filter(|r| r.at.as_str() > since).count()
    }

    /// The branch this card's work moved to from `from`, as the step ordered it.
    pub fn redone_branch(&self, task_id: &str, from: &str) -> String {
        let orders = self.host.log_rows(task_id, "conflict_branch");
        let mut seen = HashSet::from([from.to_string()]);
        let mut name = from.to_string();
        while let Some(next) = orders.iter().rev().find(|o| o.owner.as_deref() == Some(name.as_str())).and_then(|o| o.quote.clone()) {
            if !seen.insert(next.clone()) {
                break;
            }
            name = next;
        }
        name
    }

    /// Drops the branches left behind by a redone base: their tip is a delivery sent back for its conflict.
    pub async fn without_redone(&self, task_id: &str, worktree: &str, stray: Vec<String>) -> Vec<String> {
        let sent_back: Vec<Option<String>> = self.host.log_rows(task_id, "conflict_round").into_iter().map(|r| r.quote).collect();
        let mut kept = Vec::new();
        for branch in stray {
            let tip = query(&*self.host, worktree, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")]).await;
            if !sent_back.iter().any(|c| same_commit(c.as_deref(), Some(tip.stdout.trim()))) {
                kept.push(branch);
            }
        }
        kept
    }

    /// A name past every `-rN` the card has, here or on origin.
    async fn next_branch(&self, repo: &str, card: &ConflictCard, current: &str) -> String {
        let stem = stem_of(current);
        let host = &*self.host;
        let here = query(host, repo, &["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes/origin"]).await;
        let there = git(host, repo, &["ls-remote", "--heads", "origin", &format!("refs/heads/{stem}-r*")], Span::Write).await;
        let listed = format!("{}\n{}", here.stdout, there.stdout);
        let prefix = format!("{stem}-r");
        let taken = std::iter::once(current)
            .chain(card.past_branches.iter().map(String::as_str))
            .chain(listed.lines())
            .filter_map(|line| {
                let name = line.split_whitespace().last()?;
                let name = name.strip_prefix("refs/heads/").or_else(|| name.strip_prefix("refs/remotes/origin/")).unwrap_or(name);
                name.strip_prefix(&prefix)?.parse::<u64>().ok()
            })
            .max()
            .unwrap_or(1);
        format!("{stem}-r{}", taken.max(1) + 1)
    }

    fn exhaust(&self, card: &ConflictCard, files: &[String], after: &str) -> Plan {
        let commit = card.delivery_commit.clone().unwrap_or_default();
        self.host.mark_for_person(&card.id, &commit);
        let stuck = self.host.log_rows(&card.id, "conflict_exhausted").pop().and_then(|r| r.quote);
        if !same_commit(stuck.as_deref(), Some(&commit)) {
            self.host.log(&card.id, "conflict_exhausted", None, &commit);
            self.host.set_land_intent(&card.id, None);
            let named = if files.is_empty() { String::new() } else { format!(" File: {}.", files.iter().take(20).cloned().collect::<Vec<_>>().join(", ")) };
            self.host.say(&card.id, &format!("{STUCK_NOTE} c'è ancora {after}.{named} Tocca a: una persona."), Some(STUCK_NOTE)); // allow-italian: note on the card
        }
        Plan::Exhausted
    }

    fn exhaust_at_cap(&self, card: &ConflictCard, files: &[String]) -> Plan {
        self.exhaust(card, files, &format!("dopo {MAX_CONFLICT_ROUNDS} giri")) // allow-italian: note on the card
    }

    fn send(card: ConflictCard, message: String, files: Vec<String>, new_branch: Option<String>) -> Plan {
        Plan::Send(Box::new(SendBack { message, card, files, new_branch }))
    }

    /// The board took the send back: the only moment the card's worktree moves.
    pub async fn sent(&self, send: &SendBack) {
        let card = &send.card;
        if let (Some(to), Some(from)) = (&send.new_branch, &card.delivery_branch) {
            self.host.log(&card.id, "conflict_branch", Some(from), to);
        }
        // A person's "land it" was about this content: it waits to see what comes back.
        let asked = card.land_intent.as_deref() == Some("human");
        let comments = self.host.card(&card.id).map(|c| c.comments).unwrap_or_default();
        let held = asked && !card.land_intent_at.as_deref().is_some_and(|at| self.yes_withdrawn(&comments, at));
        let commit = card.delivery_commit.clone().unwrap_or_default();
        // The same commit handed in again keeps the yes, unless it was taken back in between.
        let before = self.host.log_rows(&card.id, "conflict_round").into_iter().rev().find(|r| r.quote.as_deref() == Some(commit.as_str()));
        let carried = before.filter(|r| !self.yes_withdrawn(&comments, &r.at)).and_then(|r| r.owner);
        let owner = held.then(|| "human".to_string()).or(carried);
        self.host.log(&card.id, "conflict_round", owner.as_deref(), &commit);
        if asked {
            self.host.set_land_intent(&card.id, None);
        }
        if let Some(to) = &send.new_branch {
            self.host.switch_branch(&card.id, to).await;
        }
    }

    /// A cap of send backs refused it.
    pub fn capped(&self, send: &SendBack) {
        self.exhaust(&send.card, &send.files, "e la card è al tetto dei rimandi"); // allow-italian: note on the card
    }

    /// `files` are the ones the caller saw conflict, when it knows them;
    /// `force` = the land itself saw a conflict.
    pub async fn plan(&self, task_id: &str, files: Vec<String>, force: bool) -> Plan {
        let host = &*self.host;
        let Some((card, branch, commit)) = host.card(task_id).and_then(|c| Some((c.clone(), c.delivery_branch?, c.delivery_commit?))) else {
            return Plan::Wait("the card carries no delivery".into());
        };
        let mut files = files;
        let Some(repo) = host.repo_of(task_id) else {
            // No checkout to read: back to the author with what the caller saw.
            if self.rounds(&card) >= MAX_CONFLICT_ROUNDS {
                return self.exhaust_at_cap(&card, &files);
            }
            let message = instructions(&files, &[], None, false);
            return Self::send(card, message, files, None);
        };
        let base = main_ref_of(host, &repo).await;
        let probe = probe_merge(host, &repo, &base, &commit).await;
        if let MergeProbe::Conflict(seen) = &probe {
            for file in seen {
                if !files.contains(file) {
                    files.push(file.clone());
                }
            }
        }

        if files.iter().all(|f| f == MIGRATIONS_MANIFEST) && probe != MergeProbe::Unknown {
            match refresh_base(host, &repo, &base, &branch, &commit).await {
                // A cure that fails while a merge is being made counts as a round: the author takes it.
                Refresh::Failed(why) | Refresh::Blocked(why) if !force => return Plan::Wait(why),
                Refresh::NeedsAuthor(seen) => files = seen,
                Refresh::Nothing if !force => return Plan::Wait("main is already in the branch".into()),
                Refresh::Refreshed(fresh) => {
                    let reviewed = host.review_ok(task_id);
                    let same = same_work(host, &repo, &base, &commit, &fresh).await;
                    host.capture(task_id);
                    if same && same_commit(reviewed.as_deref(), Some(&commit)) {
                        host.set_review_ok(task_id, &fresh);
                    }
                    if !same && card.land_intent.as_deref() == Some("human") {
                        host.set_land_intent(task_id, None);
                    }
                    let short: String = fresh.chars().take(10).collect();
                    host.say(task_id, &format!("Main è stato unito nel ramo `{branch}` e l'elenco delle migrazioni rigenerato, senza un turno di agente (commit `{short}`)."), None); // allow-italian: note on the card
                    return Plan::Refreshed;
                }
                _ => {}
            }
        }

        if self.rounds(&card) >= MAX_CONFLICT_ROUNDS {
            return self.exhaust_at_cap(&card, &files);
        }
        let node = host.on_node(task_id);
        let tracking = format!("refs/remotes/origin/{branch}");
        let published = !node && query(host, &repo, &["rev-parse", "--verify", "--quiet", &tracking]).await.code == 0;
        let new_branch = if published { Some(self.next_branch(&repo, &card, &branch).await) } else { None };
        let who = changed_by(host, &repo, &base, &commit, &files).await;
        let message = instructions(&files, &who, new_branch.as_deref(), node);
        Self::send(card, message, files, new_branch)
    }
}
