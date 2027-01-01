//! `shared/person-wait.ts`, and the card's fields it is asked on (`client/src/lib/personWait.ts`): is a waiting card
//! really the person's? The badge of the phone counts with this what the Board, «Per te» and the bell count with the
//! other half, on the same examples (`shared/person-wait.cases.json`).

use std::sync::LazyLock;

use regex::Regex;
use serde::Deserialize;
use serde_json::Value;
use topics_server_shared::shared::ask_class::{parse_ask_class, PERSON_ASK_CLASSES};

use super::board_parking::{is_machine_note, HUMAN_AUTHOR, LAND_ACTION_LABEL, PUBLISH_ACTION_LABEL};
use super::board_questions::{is_thread_speech, parse_question_block, parse_question_blocks, pending_question_comment, ThreadRow};
use super::board_text::REVIEW_CARD_FIELDS;
use super::comment_author::comment_author_label;
use super::js_text::{date_parse, pattern, trim};

/// A decision nobody touched for this long is history.
const STALE_AFTER_MS: i64 = 7 * 86_400_000;
/// The kinds an asker declares for what only a person's hands can do.
const HANDS_KINDS: [&str; 3] = ["password", "phone", "hands"];
/// Places of a review card where somebody has to unblock it, not to judge it.
const STUCK: [&str; 5] = ["run_error", "bounce_cap", "land_failed", "conflict_stuck", "checks_red"];

/// A card as the feed of the board says it. Plain values: one odd field never costs the whole feed.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WaitingCard {
    pub id: Value,
    pub text: Value,
    pub status: Value,
    pub archived: Value,
    pub created_by: Value,
    pub wait_on_person: Value,
    pub review_place: Value,
    pub open_questions: Value,
    pub awaiting_answer: Value,
    pub human_ask: Value,
    pub human_ask_author: Value,
    pub human_ask_class: Value,
    pub human_ask_kind: Value,
    pub review_at: Value,
    pub updated_at: Value,
    pub recent_comments: Value,
    pub subtask_count: Value,
    pub subtask_done_count: Value,
    pub assigned_topic_id: Value,
}

fn filled(value: &Value) -> bool {
    value.as_str().is_some_and(|text| !trim(text).is_empty())
}

/// A row the machine wrote around a delivery: evidence or a notice, never a question of the board.
fn is_around(row: &ThreadRow) -> bool {
    row.kind.as_deref() == Some("review-note") || (row.author.as_deref() == Some("system") && !row.content.contains("```question"))
}

fn by_a_machine(row: &ThreadRow) -> bool {
    row.kind.as_deref() == Some("review-note") || matches!(comment_author_label(row.author.as_deref()).kind, "system" | "dispatcher" | "verifier")
}

/// `isSettledParkedQuestion`: the server's question about the steps nobody works on, once they are all closed.
fn is_settled(row: &ThreadRow, card: &WaitingCard) -> bool {
    static PARKED: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?m)^Fermo (?:su|di nuovo sugli stessi) [0-9]+ sottotask(?-u:\b)")); // allow-italian: matched against server text
    static FENCE: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i)^```question[{S}]*"));
    let (total, done) = (card.subtask_count.as_i64().unwrap_or(0), card.subtask_done_count.as_i64().unwrap_or(0));
    trim(row.author.as_deref().unwrap_or("")).eq_ignore_ascii_case("system") && PARKED.is_match(trim(&FENCE.replace(&row.content, ""))) && (total == 0 || done >= total)
}

/// The rows a card is drawn from, oldest first (`cardCommentsFromRow`). A card at work is its agent's last word.
fn words_of(card: &WaitingCard) -> Vec<ThreadRow> {
    let rows = card.recent_comments.as_array().map(Vec::as_slice).unwrap_or_default();
    let speech = rows.iter().filter_map(|c| serde_json::from_value::<ThreadRow>(c.clone()).ok()).filter(|c| is_thread_speech(c.kind.as_deref()));
    match card.status.as_str() {
        Some("in_progress") => speech.filter(|c| c.author.as_deref() != Some(HUMAN_AUTHOR) && !by_a_machine(c) && !trim(&c.content).is_empty()).next_back().into_iter().collect(),
        Some("review") => {
            let (words, around): (Vec<_>, Vec<_>) = speech.partition(|c| !is_around(c) && !is_settled(c, card));
            if words.is_empty() { around } else { words }
        }
        _ => Vec::new(),
    }
}

fn is_delivery(row: &&ThreadRow) -> bool {
    row.kind.as_deref() == Some("delivery")
}

/// What stands under one heading of a delivery summary.
fn section<'a>(text: &'a str, heading: &str) -> &'a str {
    let Some(at) = text.find(heading) else { return "" };
    let rest = &text[at + heading.len()..];
    let end = REVIEW_CARD_FIELDS.iter().filter_map(|h| rest.find(h)).min().unwrap_or(rest.len());
    let body = trim(&rest[..end]);
    trim(body.strip_prefix(':').unwrap_or(body))
}

/// Does the delivery on the card carry a «Decisione» line that leaves something to decide?
fn delivery_decides(words: &[ThreadRow]) -> bool {
    let by_hand = |c: &ThreadRow| c.author.as_deref() == Some(HUMAN_AUTHOR) && c.kind.as_deref() == Some("comment") && !is_machine_note(&c.content);
    let by_agent = |c: &ThreadRow| comment_author_label(c.author.as_deref()).kind == "agent" && !by_a_machine(c) && !trim(&c.content).is_empty();
    let last = |wanted: &dyn Fn(&ThreadRow) -> bool| words.iter().rev().find(|c| wanted(c)).filter(is_delivery);
    // A person's words after the delivery are newer than it; the agent's own last word is read all the same.
    let Some(delivery) = last(&|c| is_delivery(&c) || by_hand(c)).or_else(|| last(&by_agent)) else { return false };
    let line = trim(section(&delivery.content, REVIEW_CARD_FIELDS[4]).split('\n').next().unwrap_or("")).to_lowercase();
    let none = line.strip_prefix("nessuna").is_some_and(|rest| !rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')); // allow-italian: the fixed words of a technical card
    !section(&delivery.content, REVIEW_CARD_FIELDS[0]).is_empty() && !line.is_empty() && !none
}

/// Does the thread's question offer nothing but the merge orders the server carries out itself?
fn offers_only_orders(content: &str) -> bool {
    let blocks = parse_question_blocks(content);
    let orders = |options: &[String]| options.iter().all(|o| o == LAND_ACTION_LABEL || o == PUBLISH_ACTION_LABEL);
    // The reader drops «publish» from the options: a block left with none is an order only if the text offered it.
    let published = content.contains(&format!("- {PUBLISH_ACTION_LABEL}"));
    !blocks.is_empty() && blocks.iter().all(|b| if b.options.is_empty() { published } else { orders(&b.options) })
}

/// `whyNotPerson`: why somebody else, or nobody, has to deal with a card that waits. `None`: it is the person's.
pub fn why_not_person(card: &WaitingCard, now: i64) -> Option<&'static str> {
    let wait = &card.wait_on_person;
    let reason = wait["reason"].as_str();
    let note = wait["detail"].as_str().filter(|d| !d.is_empty() && matches!(reason, Some("waits" | "parked")));
    let place = (card.status == "review" && card.review_place["section"] == "you").then(|| &card.review_place["reason"]);
    let first = &card.open_questions[0];
    let in_fields = first.is_object() || filled(&card.human_ask) || card.awaiting_answer == true;
    let words = words_of(card);
    let in_thread = pending_question_comment(&words).map(|i| words[i].content.as_str());
    let from_job = card.created_by.as_str().is_some_and(|by| by.starts_with("cron:"));
    if from_job && card.human_ask_author.is_null() && filled(&card.human_ask) && in_thread.is_none() {
        return Some("automatic");
    }
    let kind = card.human_ask_kind.as_str();
    if kind == Some("news") {
        return Some("news");
    }
    if place.and_then(|p| p["key"].as_str()).and_then(|key| key.rsplit('.').next()).is_some_and(|code| STUCK.contains(&code)) {
        return Some("stopped");
    }
    let class = if card.human_ask_class.is_null() { &first["class"] } else { &card.human_ask_class };
    if class == "technical" || class == "system" {
        return Some("sorted");
    }
    if kind.is_some_and(|k| HANDS_KINDS.contains(&k)) {
        return None;
    }
    // The note of a wait asks when it has a «?»: a server's or a reviewer's note has none.
    let asked = in_fields || reason == Some("question") || note.is_some_and(|n| n.contains('?')) || in_thread.is_some_and(|c| parse_question_block(c).is_some());
    let quoted = || place.is_some_and(|p| p["vars"]["question"].as_str().is_some_and(|q| !q.is_empty()));
    if !(asked || note.is_some() || quoted() || delivery_decides(&words)) {
        return Some("noQuestion");
    }
    let at = if card.review_at.is_null() { &card.updated_at } else { &card.review_at };
    let stale = at.as_str().and_then(date_parse).is_some_and(|since| now - since > STALE_AFTER_MS);
    match parse_ask_class(class) {
        // A question written to the person counts with no class too, and ages like a decision. A bare merge order and a
        // delivery's own line stay with whoever runs the board.
        None if !asked || (!in_fields && in_thread.is_some_and(offers_only_orders)) => Some("sorted"),
        Some(class) if !PERSON_ASK_CLASSES.contains(&class) => Some("sorted"),
        None | Some("decision") if stale => Some("old"),
        _ => None,
    }
}

/// `cardStanding(..) === 'needsYou'`: the card waits, and for the person.
pub fn is_persons(card: &WaitingCard, now: i64) -> bool {
    let waits = match card.status.as_str() {
        Some("done") | None => false,
        // In review the place answers; without one the card is the person's, as the column shows it.
        Some("review") if card.review_place.is_null() => true,
        Some("review") => card.review_place["section"] == "you",
        _ => !card.wait_on_person.is_null(),
    };
    waits && card.archived != true && why_not_person(card, now).is_none()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers HOLD-31, HUBBR-06
    #[test]
    fn the_cases_of_the_typescript_half() {
        let table: Value = serde_json::from_str(include_str!("../../../../shared/person-wait.cases.json")).unwrap();
        let now = date_parse(table["now"].as_str().unwrap()).unwrap();
        let cases = table["cases"].as_array().unwrap();
        let read = |case: &Value| serde_json::from_value::<WaitingCard>(case["card"].clone()).unwrap();
        for case in cases {
            assert_eq!(why_not_person(&read(case), now), case["why"].as_str(), "{}", case["name"]);
            assert_eq!(is_persons(&read(case), now), case["yours"] == true, "{}", case["name"]);
        }
        assert_eq!(cases.iter().filter(|case| is_persons(&read(case), now)).count() as i64, table["count"].as_i64().unwrap());
    }
}
