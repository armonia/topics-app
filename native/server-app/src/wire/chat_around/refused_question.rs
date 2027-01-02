//! What a question asked in a chat is told when it cannot be read: how it is asked, and, when the chat works on a card,
//! that the one line of the card would not say what it asks. Both at once, and once (`ask_once.rs` of the tasks crate).

use serde_json::Value;
use topics_server_core::card_questions::card_question_refusal;
use topics_server_core::rusqlite::Connection;
use topics_server_shared::shared::ask_class::parse_person_ask_class;
use topics_server_shared::shared::ask_shape::{chat_question_refusals, is_no_question, panel_refusal};
use topics_server_tasks::pure::person_wait::is_never_aside;
use topics_server_tasks::{is_refused_now, torn_question_refusal, AskedAt, Fault};

/// What is wrong with the questions of one call.
pub(crate) struct Told {
    pub why: Vec<String>,
    pub fault: Fault,
}

impl Told {
    fn new(why: Vec<String>, nothing: bool) -> Self {
        let fault = match (why.is_empty(), nothing) {
            (true, _) => Fault::Nothing,
            (_, true) => Fault::NoQuestion,
            _ => Fault::BadlyAsked,
        };
        Told { why, fault }
    }
}

/// Why the line of a card would not say what is asked. Never of money or of what cannot be undone: the class as the
/// doors read it, «Money » is money.
fn torn(asked: &[Value], by_short: bool) -> Option<String> {
    let class = |one: &Value| parse_person_ask_class(&one["class"]).map(Value::from);
    if asked.iter().any(|one| class(one).is_some_and(|class| is_never_aside(&class))) {
        return None;
    }
    asked.iter().filter_map(|one| one["question"].as_str()).find_map(|question| torn_question_refusal(question, by_short))
}

/// The question that stops its asker.
pub(crate) fn panel_told(asked: &[Value], on_card: bool) -> Told {
    let (shape, nothing) = panel_refusal(asked).map_or((None, false), |refused| (Some(refused.why), refused.always));
    let torn = torn(asked, false).filter(|_| on_card).map(|why| format!("ask_user_question: {why}"));
    Told::new(shape.into_iter().chain(torn).collect(), nothing)
}

/// The question pinned above a chat. `others`: what is wrong with its two sentences.
pub(crate) fn pin_told(body: &Value, question: &str, answers: &[Value], on_card: bool, others: Vec<String>) -> Told {
    let asked = [serde_json::json!({ "question": question, "class": body["class"] })];
    let mut why: Vec<String> = chat_question_refusals(question, answers.len()).into_iter().map(|reason| format!("question: {reason}")).collect();
    if on_card {
        why.extend(torn(&asked, true).filter(|_| body["short"].is_null()).map(|reason| format!("question: {reason}")));
    }
    why.extend(others);
    if on_card {
        why.extend(card_question_refusal(answers).map(String::from));
    }
    Told::new(why, is_no_question(question, answers.len()))
}

/// The refusal to send, when this asker was not told already.
pub(crate) fn refused_once(db: &Connection, card: Option<&str>, topic: &str, asked: &[Value], told: Told) -> Option<String> {
    let at = card.map_or(AskedAt::chat(topic), |card| AskedAt::card(card, topic));
    let words: Vec<&str> = asked.iter().filter_map(|one| one["question"].as_str()).collect();
    is_refused_now(db, at, &words, told.fault).then(|| told.why.join(" "))
}
