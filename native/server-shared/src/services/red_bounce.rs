//! `server/services/red-bounce.ts`: a red card goes back to its agent by
//! itself. Pure: the router reads the card and executes.

use crate::ports::{js_text, BoardText};
use crate::shared::person_copy::NO_BRANCH_REQUEUE_NOTE;

pub const MAX_AUTO_BOUNCES: usize = 3;
pub const RED_BOUNCE_NOTE: &str = "Rimandata da sola all'agente: i check sono rossi";
pub const NODE_PRE_REVIEW_RED_NOTE: &str = "Consegna dal nodo non entrata in review: i check sono rossi";
pub const SCHEDULED_BOUNCE_NOTE: &str = "Rimandata dal ripasso a orario";
pub const REVIEWER_ANSWER_NOTE: &str = "Risposta del revisore alla tua domanda";
/// A delivery refused in the background, for any reason but a red check.
pub const DELIVERY_REFUSED_NOTE: &str = "Consegna rifiutata in background";
pub const MAIN_RED_NOTE: &str = "La CI su main è rossa dopo il land";
/// First words of the note of a cloud delivery refused for want of pictures (`cloud-visual-proof.ts`).
const NO_PICTURES_NOTE: &str = "Consegna dal cloud non entrata in review: mancano le immagini"; // allow-italian: board comment text
/// How the two notes of a conflict met by the land END: they open with what was found, so the ending is the mark.
const CONFLICT_SEND_BACK_ENDS: [&str; 2] = ["Rimando all'agent per risolvere.", "Rimando all'agent per riconciliare."]; // allow-italian: the note on the card
pub const INHERITED_RED_WAIT: &str = "rosso ereditato da main: ";
const INHERITED_RED_CARDS: usize = 3;
pub const INHERITED_RED_WINDOW_MS: i64 = 3 * 3_600_000;

pub fn is_system_send_back(content: &str) -> bool {
    let opens = [RED_BOUNCE_NOTE, NODE_PRE_REVIEW_RED_NOTE, SCHEDULED_BOUNCE_NOTE, REVIEWER_ANSWER_NOTE, DELIVERY_REFUSED_NOTE, NO_PICTURES_NOTE, NO_BRANCH_REQUEUE_NOTE];
    opens.iter().any(|note| content.starts_with(note)) || CONFLICT_SEND_BACK_ENDS.iter().any(|end| content.ends_with(end))
}

pub fn node_pre_review_red_message(round: usize, red: &str) -> String {
    format!("{NODE_PRE_REVIEW_RED_NOTE} ({round} di {MAX_AUTO_BOUNCES}).\n\n{}\n\nSistema il rosso nel tuo ramo e riconsegna.", js_text::trim(red))
}

pub fn node_pre_review_exhausted_reason(name: &str, red: &str) -> String {
    let first = js_text::trim(js_text::trim(red).split('\n').next().unwrap_or(""));
    let first = js_text::slice(first, 0, 200);
    format!("La consegna del nodo «{name}» non entra in review: rifiutata {MAX_AUTO_BOUNCES} volte di fila e il controllo è ancora rosso ({first}); serve una persona.")
}

#[derive(Clone, Debug, Default, serde::Deserialize)]
pub struct RedBounceComment {
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    /// `api` and `mcp` are automation writing as the user.
    #[serde(default)]
    pub origin: Option<String>,
    pub content: String,
}

fn by_hand(c: &RedBounceComment) -> bool {
    !matches!(c.origin.as_deref(), Some("api" | "mcp"))
}

/// A word a person wrote on the card.
pub fn is_person_word(board: &dyn BoardText, c: &RedBounceComment) -> bool {
    c.author.as_deref() == Some(board.human_author()) && by_hand(c) && c.kind.as_deref().unwrap_or("comment") == "comment"
}

/// The comments that `counts`, from the newest back to the first that `stops`.
fn count_back_to(comments: &[RedBounceComment], stops: impl Fn(&RedBounceComment) -> bool, counts: impl Fn(&RedBounceComment) -> bool) -> usize {
    comments.iter().rev().take_while(|c| !stops(c)).filter(|c| counts(c)).count()
}

fn from_system(c: &RedBounceComment, notes: &[&str]) -> bool {
    c.author.as_deref() == Some("system") && notes.iter().any(|note| c.content.starts_with(note))
}

pub fn node_pre_review_bounces(board: &dyn BoardText, comments: &[RedBounceComment]) -> usize {
    count_back_to(
        comments,
        |c| {
            if is_person_word(board, c) {
                return true;
            }
            if c.kind.as_deref() != Some("status") {
                return false;
            }
            let left_review = board.parse_status_event(&c.content).is_some_and(|(from, to)| from == "review" && to != "review");
            left_review || (c.author.as_deref() == Some(board.human_author()) && by_hand(c))
        },
        |c| c.kind.as_deref() != Some("status") && from_system(c, &[NODE_PRE_REVIEW_RED_NOTE]),
    )
}

pub fn reopened_by_main_red(board: &dyn BoardText, comments: &[RedBounceComment]) -> bool {
    for c in comments.iter().rev() {
        if is_person_word(board, c) {
            return false;
        }
        if from_system(c, &[MAIN_RED_NOTE]) {
            return true;
        }
    }
    false
}

pub fn inherited_red_check(wait_reason: Option<&str>) -> Option<String> {
    wait_reason?.strip_prefix(INHERITED_RED_WAIT).map(String::from)
}

/// `MAIN_JOBS_OF_CHECK`.
fn job_of_check(check: &str, job: &str) -> bool {
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    match check {
        // `check` runs the unit suite; `unit` is its job in the runs made before that.
        "unit-ci" | "test:touched:review" => job == "check" || job == "unit",
        "e2e-ci" => job == "e2e" || job.strip_prefix("e2e (").and_then(|r| r.strip_suffix(')')).is_some_and(digits),
        "gates-ci" | "gates:fast" => job == "gates" || job.strip_prefix("gates-").is_some_and(digits),
        _ => false,
    }
}

pub fn main_shows_check_red(check: &str, main_failed: &[String]) -> bool {
    main_failed.iter().any(|job| job == check || job_of_check(check, job))
}

/// The failing check that is not the card's fault.
pub fn inherited_red(failed_checks: &[String], main_failed: &[String], other_cards_red: impl Fn(&str) -> usize) -> Option<String> {
    let all = failed_checks.iter().all(|name| main_shows_check_red(name, main_failed) || other_cards_red(name) + 1 >= INHERITED_RED_CARDS);
    failed_checks.first().filter(|_| all).cloned()
}

#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedBounceCard {
    pub status: String,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub checks_state: Option<String>,
    #[serde(default)]
    pub checks_commit: Option<String>,
    #[serde(default)]
    pub delivery_commit: Option<String>,
    /// A card that asks a person something is that person's.
    #[serde(default)]
    pub human_ask: Option<String>,
    #[serde(default)]
    pub failed_check: Option<String>,
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(untagged)]
pub enum RedBounceVerdict {
    Bounce {
        bounce: bool,
        round: usize,
    },
    Stay {
        bounce: bool,
        reason: String,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        exhausted: bool,
    },
}

fn same_commit(a: Option<&str>, b: Option<&str>) -> bool {
    let (Some(a), Some(b)) = (a, b) else { return false };
    let n = js_text::len(a).min(js_text::len(b)).min(40);
    n >= 7 && js_text::slice(a, 0, n) == js_text::slice(b, 0, n)
}

/// Bounces since the last word a person wrote on the card.
pub fn bounces_since_human(board: &dyn BoardText, comments: &[RedBounceComment]) -> usize {
    count_back_to(comments, |c| is_person_word(board, c), |c| from_system(c, &[RED_BOUNCE_NOTE, SCHEDULED_BOUNCE_NOTE, DELIVERY_REFUSED_NOTE]))
}

/// `uncapped`: the single count of the reconciler caps the send-back, not this one.
pub fn red_bounce_verdict(board: &dyn BoardText, card: &RedBounceCard, comments: &[RedBounceComment], turn_live: bool, uncapped: bool) -> RedBounceVerdict {
    let no = |reason: &str| RedBounceVerdict::Stay { bounce: false, reason: reason.into(), exhausted: false };
    if card.archived {
        return no("archived");
    }
    if card.status != "review" {
        return no("not in review");
    }
    if card.checks_state.as_deref() != Some("fail") {
        return no("checks are not red");
    }
    // A realign that conflicts stops before any command and records no commit.
    let realign_red = card.failed_check.as_deref() == Some("realign") && card.checks_commit.as_deref().is_none_or(str::is_empty);
    if !realign_red && !same_commit(card.checks_commit.as_deref(), card.delivery_commit.as_deref()) {
        return no("the red is about another commit");
    }
    if turn_live {
        return no("an agent turn is open on the card");
    }
    if !js_text::trim(card.human_ask.as_deref().unwrap_or("")).is_empty() {
        return no("the card asks a person something");
    }
    let done = bounces_since_human(board, comments);
    if !uncapped && done >= MAX_AUTO_BOUNCES {
        return RedBounceVerdict::Stay { bounce: false, reason: format!("{done} bounces already, a person decides"), exhausted: true };
    }
    RedBounceVerdict::Bounce { bounce: true, round: done + 1 }
}

pub fn scheduled_bounce_message(round: usize, why: &str) -> String {
    [
        format!("{SCHEDULED_BOUNCE_NOTE} (giro {round} di {MAX_AUTO_BOUNCES}). Nessuno deve guardarla finché non lo risolvi."),
        why.to_string(),
        "Correggi nel tuo ramo, committa e rimetti in review con update_task(status=\"review\"). Se per uscirne serve una decisione di una persona, dillo con human_ask: solo allora la card aspetta qualcuno.".to_string(),
    ]
    .join("\n\n")
}

pub fn red_exhausted_message(round: usize, log: &str) -> String {
    [
        format!("{RED_BOUNCE_NOTE} (giro {round}, oltre i {MAX_AUTO_BOUNCES} previsti). Nessuno deve guardarla finché sono rossi."),
        log.to_string(),
        "I giri di prima non hanno risolto: cambia approccio invece di ripetere lo stesso rimedio. Committa nel tuo ramo e rimetti in review con update_task(status=\"review\"). Se per uscirne serve davvero una decisione di una persona, dillo con human_ask: solo allora la card aspetta qualcuno.".to_string(),
    ]
    .join("\n\n")
}

pub fn no_outcome_message(commit: &str, tries: usize) -> String {
    format!("La barra non ha dato un esito su `{}` dopo {tries} misure. La card resta in review: per misurarla ancora serve un commit nuovo.", js_text::slice(commit, 0, 8))
}

pub fn red_bounce_message(round: usize, checks_comment: &str, fail_lines: &[String]) -> String {
    let mut parts = vec![
        format!("{RED_BOUNCE_NOTE} (giro {round} di {MAX_AUTO_BOUNCES}). Nessuno deve guardarla finché sono rossi."),
        checks_comment.to_string(),
    ];
    // The log rows that name the failing tests.
    if !fail_lines.is_empty() {
        let mut rows = vec!["Righe `(fail)` del log (il rosso è nel tuo codice, un merge di main non lo cura):".to_string()];
        rows.extend(fail_lines.iter().map(|l| format!("  {l}")));
        parts.push(rows.join("\n"));
    }
    parts.push("Sistema il rosso nel tuo ramo, committa e rimetti in review con update_task(status=\"review\"). Se per uscirne serve una decisione di una persona, dillo con human_ask: solo allora la card aspetta qualcuno.".to_string());
    parts.join("\n\n")
}

#[cfg(test)]
mod tests {
    use super::is_system_send_back;
    use crate::shared::person_copy::no_branch_requeue_note;

    /// The notes the server writes when it hands a card back with no red-bounce prefix.
    #[test]
    fn a_conflict_at_land_a_run_with_no_branch_and_a_delivery_with_no_pictures_are_send_backs() {
        for note in [
            "Merge automatico in conflitto con main su 1 file: a.ts. Rimando all'agent per risolvere.".to_owned(), // allow-italian: the note on the card
            "Il ramo era indietro di 3 commit su main e riportare main dentro il ramo ha fatto conflitto su 1 file: a.ts. Non ho landato niente. Rimando all'agent per riconciliare.".to_owned(), // allow-italian: the note on the card
            no_branch_requeue_note("pc", Some("push refused")),
            "Consegna dal cloud non entrata in review: mancano le immagini.".to_owned(), // allow-italian: the note on the card
        ] {
            assert!(is_system_send_back(&note), "{note}");
        }
        assert!(!is_system_send_back("Non ho portato niente su main: il conflitto tocca a una persona.")); // allow-italian: the note on the card
    }
}
