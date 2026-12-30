//! A delivery that says the work was not done, on a branch that holds nothing,
//! is no delivery: the card goes back to the queue with the reason, with no
//! review and no question to a person. After [`MAX_REQUEUES`] rounds it stops.

use serde_json::{json, Value};

use crate::api::Reply;
use crate::call::{reply, str_of, Call};
use crate::ports::PortError;

/// Requeues of one card before it is parked.
const MAX_REQUEUES: usize = 2;

const REQUEUED_NOTE: &str = "Consegna senza lavoro"; // allow-italian: note on the card
const STOPPED_NOTE: &str = "Consegne senza lavoro finite"; // allow-italian: note on the card

/// Enough on their own: each says the whole work is missing. «No code» alone is
/// not here: a delivery of analysis says it too.
const NOT_DONE: [&str; 9] = [
    "lavoro non fatto",          // allow-italian: matched in the delivery
    "lavoro non svolto",         // allow-italian: matched in the delivery
    "lavoro non eseguito",       // allow-italian: matched in the delivery
    "non ho fatto il lavoro",    // allow-italian: matched in the delivery
    "non ho svolto il lavoro",   // allow-italian: matched in the delivery
    "va rimessa in coda",        // allow-italian: matched in the delivery
    "va rimesso in coda",        // allow-italian: matched in the delivery
    "work not done",
    "back to the queue",
];

/// These two count only together: a part left out («was not done») or a
/// checkout left alone («nothing changed», the fix is elsewhere) is a delivery.
const SOMETHING_NOT_DONE: [&str; 3] = ["was not done", "wasn't done", "has not been done"];
const NOTHING_CHANGED: [&str; 5] = [
    "nulla è cambiato",      // allow-italian: matched in the delivery
    "non è cambiato niente", // allow-italian: matched in the delivery
    "non è cambiato nulla",  // allow-italian: matched in the delivery
    "nothing changed",
    "nothing has changed",
];

/// Asking to close the card is a result somebody has to read.
const CLOSE_IT: [&str; 9] = [
    "chiudere la card",     // allow-italian: matched in the delivery
    "chiudere questa card", // allow-italian: matched in the delivery
    "chiudi la card",       // allow-italian: matched in the delivery
    "card va chiusa",       // allow-italian: matched in the delivery
    "card da chiudere",     // allow-italian: matched in the delivery
    "close the card",
    "close this card",
    "card can be closed",
    "card should be closed",
];

/// How much of the agent's own text the note on the card carries.
const QUOTED_CHARS: usize = 600;

/// A delivery with no commit that is legitimate says where its result is, and
/// may well say that something was not done: it is read by a reviewer.
const ELSEWHERE_WORDS: [&str; 4] = ["analisi", "analysis", "repo", "repository"]; // allow-italian: matched in the delivery
const ELSEWHERE: [&str; 3] = [
    "già su main", // allow-italian: matched in the delivery
    "già in main", // allow-italian: matched in the delivery
    "already on main",
];

/// «non è stato fatto» and its genders and numbers, with «svolto» and «eseguito».
fn says_it_was_not_done(words: &[&str]) -> bool {
    let inflected = |word: &str, stem: &str| word.strip_prefix(stem).is_some_and(|end| matches!(end, "o" | "a" | "i" | "e"));
    words.windows(4).any(|w| {
        w[0] == "non" // allow-italian: matched in the delivery
            && matches!(w[1], "è" | "sono") // allow-italian: matched in the delivery
            && inflected(w[2], "stat")
            && ["fatt", "svolt", "eseguit"].iter().any(|stem| inflected(w[3], stem)) // allow-italian: matched in the delivery
    })
}

/// The text under one bold heading of the delivery card, up to the next one.
fn field<'a>(summary: &'a str, heading: &str) -> Option<&'a str> {
    let rest = &summary[summary.find(heading)? + heading.len()..];
    Some(&rest[..rest.find("\n**").unwrap_or(rest.len())])
}

/// Read where the delivery speaks for itself: what changed and what is asked.
/// The risk and proof fields quote failures that are not this card's.
fn declares_not_done(summary: &str) -> bool {
    let summary = summary.to_lowercase();
    let what = field(&summary, "**cosa e perché**"); // allow-italian: heading of the card
    let said = match what {
        Some(what) => format!("{what}\n{}", field(&summary, "**decisione**").unwrap_or("")), // allow-italian: heading of the card
        None => summary.clone(),
    };
    let words: Vec<&str> = said.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).collect();
    let any = |phrases: &[&str]| phrases.iter().any(|phrase| said.contains(phrase));
    if words.iter().any(|w| ELSEWHERE_WORDS.contains(w)) || any(&ELSEWHERE) || any(&CLOSE_IT) {
        return false;
    }
    any(&NOT_DONE) || (any(&NOTHING_CHANGED) && (says_it_was_not_done(&words) || any(&SOMETHING_NOT_DONE)))
}

/// What the agent wrote, for the note: the card goes back and the delivery is
/// not stored anywhere else.
fn quoted(summary: &str) -> String {
    let text = summary.trim();
    let cut: String = text.chars().take(QUOTED_CHARS).collect();
    let more = if cut.len() < text.len() { "…" } else { "" };
    format!("\nConsegna dell'agente: «{cut}{more}»") // allow-italian: note on the card
}

/// Requeues since the last stop: a person who puts a parked card back gets new rounds.
fn requeues(comments: &[Value]) -> usize {
    comments
        .iter()
        .rev()
        .filter(|c| c["author"] == json!("system"))
        .filter_map(|c| c["content"].as_str())
        .take_while(|c| !c.starts_with(STOPPED_NOTE))
        .filter(|c| c.starts_with(REQUEUED_NOTE))
        .count()
}

fn refused(error: &str) -> Option<Reply> {
    Some(reply(&json!({ "error": error, "code": "review_work_not_done" }), 409))
}

/// `card` is what `get` answered before this delivery.
pub(crate) fn gate(call: &mut Call, task_id: &str, project_id: &str, body: &Value, card: Option<&Value>, timeout: i64) -> Result<Option<Reply>, PortError> {
    let summary = str_of(body, "summary").unwrap_or_default();
    let Some(card) = card.filter(|_| declares_not_done(summary)) else { return Ok(None) };
    let comments = card["comments"].as_array().map(Vec::as_slice).unwrap_or_default();
    if str_of(&card["task"], "status") != Some("in_progress") {
        // The turn that was sent back and delivers again anyway.
        let sent_back = comments.iter().any(|c| c["author"] == json!("system") && c["content"].as_str().is_some_and(|t| t.starts_with(REQUEUED_NOTE) || t.starts_with(STOPPED_NOTE)));
        return Ok(if sent_back { refused("this card was already taken back: end your turn now, do not deliver again") } else { None });
    }
    // A question for a person is delivered to that person.
    if ["human_ask", "humanAsk"].iter().any(|key| str_of(body, key).is_some_and(|ask| !ask.trim().is_empty())) {
        return Ok(None);
    }
    // Unknown is not empty: a slow or failed git lets the delivery through.
    if call.ports.task_left_nothing(json!(task_id), json!(timeout)).unwrap_or(Value::Null) != json!(true) {
        return Ok(None);
    }
    let done = requeues(comments);
    let back = done < MAX_REQUEUES;
    let reason = if back {
        format!("{REQUEUED_NOTE} (giro {} di {MAX_REQUEUES}): l'agente dichiara il lavoro non fatto e il ramo non ha commit. Torna in coda, senza revisione.", done + 1) // allow-italian: note on the card
    } else {
        format!("{STOPPED_NOTE}: dopo {MAX_REQUEUES} ritorni in coda il lavoro risulta ancora non fatto. La card si ferma qui, in backlog: non riparte da sola.") // allow-italian: note on the card
    };
    let reason = reason + &quoted(summary);
    let parked = if back { Value::Null } else { json!("failed") };
    let task = call.ports.svc_release(json!({
        "taskId": task_id, "requeue": back, "rollbackAttempt": back, "parkState": parked, "reason": reason,
    }))?;
    call.task_updated(project_id, task)?;
    if back && call.has("dispatcher")? {
        call.ports.dispatcher_on_enter_todo(json!(project_id), json!(task_id))?;
    }
    Ok(refused(if back {
        "no work to review: the card went back to the queue and will be taken again. End your turn now, do not deliver again"
    } else {
        "no work to review and no requeue left: the card is parked. End your turn now, do not deliver again"
    }))
}
