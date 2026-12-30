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

/// What an agent writes when it has nothing to deliver. «No code» alone is not
/// here: a delivery of analysis says it too.
const NOT_DONE: [&str; 17] = [
    "lavoro non fatto",            // allow-italian: matched in the delivery
    "lavoro non svolto",           // allow-italian: matched in the delivery
    "lavoro non eseguito",         // allow-italian: matched in the delivery
    "non ho fatto il lavoro",      // allow-italian: matched in the delivery
    "non ho svolto il lavoro",     // allow-italian: matched in the delivery
    "nulla è cambiato",            // allow-italian: matched in the delivery
    "non è cambiato niente",       // allow-italian: matched in the delivery
    "non è cambiato nulla",        // allow-italian: matched in the delivery
    "va rimessa in coda",          // allow-italian: matched in the delivery
    "va rimesso in coda",          // allow-italian: matched in the delivery
    "work not done",
    "was not done",
    "wasn't done",
    "has not been done",
    "nothing changed",
    "nothing has changed",
    "back to the queue",
];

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
    if words.iter().any(|w| ELSEWHERE_WORDS.contains(w)) || ELSEWHERE.iter().any(|phrase| said.contains(phrase)) {
        return false;
    }
    says_it_was_not_done(&words) || NOT_DONE.iter().any(|phrase| said.contains(phrase))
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
    let Some(card) = card.filter(|_| str_of(body, "summary").is_some_and(declares_not_done)) else { return Ok(None) };
    let comments = card["comments"].as_array().map(Vec::as_slice).unwrap_or_default();
    if str_of(&card["task"], "status") != Some("in_progress") {
        // The turn that was sent back and delivers again anyway.
        let sent_back = comments.iter().any(|c| c["author"] == json!("system") && c["content"].as_str().is_some_and(|t| t.starts_with(REQUEUED_NOTE) || t.starts_with(STOPPED_NOTE)));
        return Ok(if sent_back { refused("this card was already taken back: end your turn now, do not deliver again") } else { None });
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
