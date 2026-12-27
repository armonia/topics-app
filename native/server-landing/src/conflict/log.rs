//! What the conflict step remembers and says (`conflict-step.ts`): the rounds
//! and the branch names it ordered live in `card_step_log`, so a restart loses
//! none.

use serde_json::Value;
use topics_server_core::rusqlite::{self, Connection};
use topics_server_core::step_owners::has_tables;

use super::git::ChangedBy;
use crate::api::same_commit;

pub const MAX_CONFLICT_ROUNDS: usize = 3;
pub const STUCK_NOTE: &str = "Card ferma: il conflitto con main"; // allow-italian: user-facing board comment

pub(crate) const ROUND: &str = "conflict_round";
pub(super) const EXHAUSTED: &str = "conflict_exhausted";
pub(super) const BRANCH: &str = "conflict_branch";
pub(super) const SETTLED: &str = "delivery_settled";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Row {
    pub quote: Option<String>,
    pub owner: Option<String>,
    pub at: String,
}

pub fn rows(db: &Connection, card_id: &str, step: &str) -> rusqlite::Result<Vec<Row>> {
    db.prepare(
        "SELECT quote, owner, at FROM card_step_log WHERE card_id = ? AND step = ? ORDER BY rowid",
    )?
    .query_map([card_id, step], |r| {
        Ok(Row {
            quote: r.get(0)?,
            owner: r.get(1)?,
            at: r.get(2)?,
        })
    })?
    .collect()
}

fn text<'a>(comment: &'a Value, field: &str) -> &'a str {
    comment[field].as_str().unwrap_or("")
}

fn by_hand(comment: &Value) -> bool {
    text(comment, "author") == "user" && !matches!(text(comment, "origin"), "api" | "mcp")
}

/// `isPersonWord`: a word a person wrote on the card by hand.
fn is_person_word(comment: &Value) -> bool {
    by_hand(comment) && comment["kind"].as_str().unwrap_or("comment") == "comment"
}

/// A person's yes to the land is taken back by what they do after it: a word on
/// the card, or sending it back from review (a reject with no comment leaves
/// only the status row). `since`: when that yes was last known to stand.
pub fn yes_withdrawn(comments: &[Value], since: &str) -> bool {
    comments
        .iter()
        .filter(|c| text(c, "createdAt") >= since)
        .any(|c| {
            if is_person_word(c) {
                return true;
            }
            if text(c, "kind") != "status" || !by_hand(c) {
                return false;
            }
            let Some((from, rest)) = text(c, "content").split_once('→') else {
                return false;
            };
            let to = rest.split(" · ").next().unwrap_or("");
            from.trim() == "review" && to.trim() != "done"
        })
}

/// Rounds since a person last wrote on the card.
pub fn conflict_rounds(
    db: &Connection,
    card_id: &str,
    comments: &[Value],
) -> rusqlite::Result<usize> {
    let since = comments
        .iter()
        .filter(|c| is_person_word(c))
        .map(|c| text(c, "createdAt"))
        .max()
        .unwrap_or("");
    Ok(rows(db, card_id, ROUND)?
        .iter()
        .filter(|r| r.at.as_str() > since)
        .count())
}

/// The yes a round keeps: the one given now, else the one an earlier round of
/// the same commit kept, unless it was taken back in between.
pub fn held_yes(
    db: &Connection,
    card_id: &str,
    commit: &str,
    comments: &[Value],
    held: Option<&str>,
) -> rusqlite::Result<Option<String>> {
    if let Some(held) = held {
        return Ok(Some(held.to_owned()));
    }
    let before = rows(db, card_id, ROUND)?
        .into_iter()
        .rfind(|r| r.quote.as_deref() == Some(commit));
    Ok(before
        .filter(|r| !yes_withdrawn(comments, &r.at))
        .and_then(|r| r.owner))
}

/// The delivered commit the cap left to a person.
pub fn stuck_conflict_commit(db: &Connection, card_id: &str) -> rusqlite::Result<Option<String>> {
    Ok(rows(db, card_id, EXHAUSTED)?.pop().and_then(|r| r.quote))
}

/// The branch this card's work moved to from `from`, as the step ordered it.
pub fn redone_branch(db: &Connection, card_id: &str, from: &str) -> rusqlite::Result<String> {
    if !has_tables(db)? {
        return Ok(from.to_owned());
    }
    let orders = rows(db, card_id, BRANCH)?;
    let mut seen = vec![from.to_owned()];
    let mut name = from.to_owned();
    loop {
        let next = orders
            .iter()
            .rfind(|o| o.owner.as_deref() == Some(&name))
            .and_then(|o| o.quote.clone());
        let Some(next) = next.filter(|n| !n.is_empty() && !seen.contains(n)) else {
            return Ok(name);
        };
        seen.push(next.clone());
        name = next;
    }
}

/// Drops the branches left behind by a redone base: their tip is a delivery sent
/// back for its conflict. `tip_of`: where a branch points now.
pub fn without_redone_branches(
    db: &Connection,
    card_id: &str,
    stray: Vec<String>,
    tip_of: &dyn Fn(&str) -> Option<String>,
) -> rusqlite::Result<Vec<String>> {
    if stray.is_empty() || !has_tables(db)? {
        return Ok(stray);
    }
    let sent_back = rows(db, card_id, ROUND)?;
    let left_behind = |branch: &String| {
        let tip = tip_of(branch);
        sent_back
            .iter()
            .any(|r| same_commit(r.quote.as_deref(), tip.as_deref()))
    };
    Ok(stray
        .into_iter()
        .filter(|branch| !left_behind(branch))
        .collect())
}

pub struct Instructions<'a> {
    pub files: &'a [String],
    pub who: &'a [ChangedBy],
    /// The branch to rebase on; `None` = the current one, never published.
    pub new_branch: Option<&'a str>,
    /// A run on another machine: it stays on its branch, and the board publishes it.
    pub node: bool,
}

/// What the author reads: the files, who changed them, and how to redo the base.
pub fn conflict_instructions(i: &Instructions<'_>) -> String {
    let branch = match i.new_branch {
        _ if i.node => "La corsa nasce già su un ramo nuovo: resta su quello, senza cambiarlo né pubblicarlo a mano. ".to_owned(), // allow-italian: the message the agent reads
        // The worktree may already be there: the board moves it once the send back is accepted.
        Some(new) => format!("Lavora sul ramo nuovo `{new}`: se il worktree non è già lì, `git switch -c {new}`. "), // allow-italian: the message the agent reads
        None => String::new(),
    };
    let publish = if i.new_branch.is_some() {
        "Poi pubblica il ramo nuovo con `git push -u origin HEAD` (nessun push forzato: la PR nuova sostituisce la vecchia). "
    // allow-italian: the message the agent reads
    } else {
        ""
    };
    let mut parts = vec![
        "Il ramo consegnato è in conflitto con main: tocca a te, che hai scritto la modifica."
            .to_owned(),
    ]; // allow-italian: the message the agent reads
    if !i.files.is_empty() {
        let files: Vec<String> = i.files.iter().take(20).map(|f| format!("- {f}")).collect();
        parts.push(format!("File in conflitto:\n{}", files.join("\n"))); // allow-italian: the message the agent reads
    }
    if !i.who.is_empty() {
        let who: Vec<String> = i
            .who
            .iter()
            .map(|w| {
                format!(
                    "- {}{}",
                    w.card
                        .as_ref()
                        .map(|c| format!("card {c}: "))
                        .unwrap_or_default(),
                    w.title
                )
            })
            .collect();
        parts.push(format!(
            "Su main li ha cambiati:\n{}\nIl loro lavoro deve restare, insieme al tuo.",
            who.join("\n")
        )); // allow-italian: the message the agent reads
    }
    parts.push(format!("{branch}Rifai la base: `git fetch origin main && git rebase origin/main` (senza un remote: `git rebase main`), mai un merge di main nel ramo; risolvi durante la rebase e `git rebase --continue`. {publish}Infine rimetti in review.")); // allow-italian: the message the agent reads
    parts.join("\n\n")
}
