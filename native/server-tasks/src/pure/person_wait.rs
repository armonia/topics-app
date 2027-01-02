//! `shared/person-wait.ts`, and the card's fields it is asked on (`client/src/lib/personWait.ts`): is a waiting card
//! really the person's? The badge of the phone counts with this what the Board, «Per te» and the bell count with the
//! other half, on the same examples (`shared/person-wait.cases.json`).

use std::sync::LazyLock;

use regex::Regex;
use serde::Deserialize;
use serde_json::Value;
use topics_server_shared::shared::ask_class::{parse_ask_class, PERSON_ASK_CLASSES};

use super::ask_alone::asks_alone;
use super::board_parking::{is_land_action_label, is_machine_note, is_publish_action_label, HUMAN_AUTHOR, LAND_ACTION_LABEL, PUBLISH_ACTION_LABEL};
use super::board_questions::{carries_server_order, is_thread_speech, parse_question_block, parse_question_blocks, pending_question_comment, Question, ThreadRow, CARRIED_QUESTION_OPENINGS};
use super::board_text::REVIEW_CARD_FIELDS;
use super::comment_author::comment_author_label;
use super::js_text::{date_parse, pattern, trim};

/// A decision nobody touched for this long is history.
const STALE_AFTER_MS: i64 = 7 * 86_400_000;
/// How long its asker has to say an unclear question again: after that the card is back in the list as it is.
const REWRITE_WITHIN_MS: i64 = 86_400_000;
/// What is never put aside for its words: a bill or a loss waits for nobody's rewriting.
/// Beside each, the last line with which a question carried to the thread says it (`ask_routing`).
const NEVER_ASIDE: [(&str, &str); 2] = [("money", "Classe: soldi"), ("irreversible", "Classe: irreversibile")]; // allow-italian: matched against server text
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
    pub human_ask_short: Value,
    pub human_ask_options: Value,
    pub unclear_until: Value,
    pub review_at: Value,
    pub wait_since: Value,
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

/// The «Decisione» line of the delivery on the card, when it leaves something to decide.
fn decision_of(words: &[ThreadRow]) -> Option<&str> {
    let by_hand = |c: &ThreadRow| c.author.as_deref() == Some(HUMAN_AUTHOR) && c.kind.as_deref() == Some("comment") && !is_machine_note(&c.content);
    let by_agent = |c: &ThreadRow| comment_author_label(c.author.as_deref()).kind == "agent" && !by_a_machine(c) && !trim(&c.content).is_empty();
    let last = |wanted: &dyn Fn(&ThreadRow) -> bool| words.iter().rev().find(|c| wanted(c)).filter(is_delivery);
    // A person's words after the delivery are newer than it; the agent's own last word is read all the same.
    let delivery = last(&|c| is_delivery(&c) || by_hand(c)).or_else(|| last(&by_agent))?;
    let line = trim(section(&delivery.content, REVIEW_CARD_FIELDS[4]).split('\n').next().unwrap_or(""));
    let none = line.to_lowercase().strip_prefix("nessuna").is_some_and(|rest| !rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')); // allow-italian: the fixed words of a technical card
    (!section(&delivery.content, REVIEW_CARD_FIELDS[0]).is_empty() && !line.is_empty() && !none).then_some(line)
}

/// Does the thread's question offer nothing but the merge orders the server carries out itself?
fn offers_only_orders(content: &str) -> bool {
    let blocks = parse_question_blocks(content);
    let orders = |options: &[String]| options.iter().all(|o| o == LAND_ACTION_LABEL || o == PUBLISH_ACTION_LABEL);
    // The reader drops «publish» from the options: a block left with none is an order only if the text offered it.
    let published = content.contains(&format!("- {PUBLISH_ACTION_LABEL}"));
    !blocks.is_empty() && blocks.iter().all(|b| if b.options.is_empty() { published } else { orders(&b.options) })
}

/// A note can stop mid sentence: it starts mid word, or leaves a quote or a bracket open.
fn is_cut(note: &str) -> bool {
    let open = |a: char, b: char| note.matches(a).count() > note.matches(b).count();
    note.starts_with(char::is_lowercase) || open('«', '»') || open('(', ')')
}

/// The review place of a card that is up to somebody.
fn place_of(card: &WaitingCard) -> Option<&Value> {
    (card.status == "review" && card.review_place["section"] == "you").then(|| &card.review_place["reason"])
}

/// Out of launches: nobody starts it again by itself, and the board asks it in its own words.
fn is_out_of_launches(card: &WaitingCard) -> bool {
    place_of(card).and_then(|p| p["key"].as_str()).is_some_and(|key| key.ends_with(".spent"))
}

/// Which question of a card is on screen (`forYouSource` of the client).
enum OnScreen<'a> {
    /// The thread's.
    Thread(Question),
    /// The first one asked at work.
    Open(&'a Value),
    /// The declared one, or what the card says with none.
    Declared,
}

fn on_screen<'a>(card: &'a WaitingCard, words: &[ThreadRow]) -> OnScreen<'a> {
    let declared = filled(&card.human_ask);
    if is_out_of_launches(card) || (declared && (filled(&card.human_ask_short) || card.human_ask_options.as_array().is_some_and(|all| !all.is_empty()))) {
        return OnScreen::Declared;
    }
    let first = Some(&card.open_questions[0]).filter(|q| q.is_object());
    let order = |o: &String| is_land_action_label(Some(o)) || is_publish_action_label(Some(o));
    let block = pending_question_comment(words).and_then(|i| parse_question_block(&words[i].content)).filter(|block| {
        !block.options.is_empty() && ((!declared && first.is_none()) || (block.question.contains('?') && !block.options.iter().all(order)))
    });
    match (block, first) {
        (Some(block), _) => OnScreen::Thread(block),
        (None, Some(open)) => OnScreen::Open(open),
        (None, None) => OnScreen::Declared,
    }
}

/// Is the question about money, or about what cannot be undone? By the class of the card, or the one it says itself.
fn never_aside(card: &WaitingCard) -> bool {
    is_never_aside(class_of(card))
        || match on_screen(card, &words_of(card)) {
            OnScreen::Thread(block) => NEVER_ASIDE.iter().any(|(_, line)| trim(&block.question).ends_with(line)),
            OnScreen::Open(open) => is_never_aside(&open["class"]),
            OnScreen::Declared => false,
        }
}

/// What the card's row asks, in its asker's words (`forYouAsk` of the client). `None`: the asker said it in one
/// sentence, or the board asks it in its own.
pub fn unsaid_ask(card: &WaitingCard) -> Option<String> {
    if is_out_of_launches(card) {
        return None;
    }
    let declared = filled(&card.human_ask);
    let words = words_of(card);
    let text = |value: &Value| value.as_str().map(|said| trim(said).to_string());
    let shown = on_screen(card, &words);
    // The card's own sentence is about the declared question: it is not said under another one.
    if filled(&card.human_ask_short) && (!declared || matches!(shown, OnScreen::Declared)) {
        return None;
    }
    let place = place_of(card);
    let asked = match shown {
        OnScreen::Thread(block) => {
            let said = CARRIED_QUESTION_OPENINGS.iter().find_map(|o| block.question.strip_prefix(o)).unwrap_or(&block.question);
            Some(trim(said).to_string())
        }
        OnScreen::Open(open) if filled(&open["short"]) => return None,
        OnScreen::Open(open) => text(&open["question"]),
        OnScreen::Declared if declared => text(&card.human_ask),
        OnScreen::Declared => {
            if let Some(quoted) = place.and_then(|p| text(&p["vars"]["question"])).filter(|q| !q.is_empty()) {
                Some(quoted)
            } else if card.status == "review" && (place.is_some() || card.review_place.is_null()) {
                decision_of(&words).map(str::to_string)
            } else {
                text(&card.wait_on_person["detail"])
            }
        }
    };
    Some(asked.unwrap_or_default())
}

/// Is the card's row a comment that offers an order of the server, and not a question of its own (`waitsOnOrder`)?
fn waits_on_order(card: &WaitingCard) -> bool {
    let words = match (card.status.as_str(), on_screen(card, &words_of(card))) {
        (_, OnScreen::Open(_)) => return false,
        (_, OnScreen::Declared) if filled(&card.human_ask) => return false,
        (Some("in_progress" | "review"), _) => words_of(card),
        // A card in another column draws no thread, and waits on its question all the same.
        _ => card.recent_comments.as_array().into_iter().flatten().filter_map(|c| serde_json::from_value(c.clone()).ok()).collect(),
    };
    pending_question_comment(&words).is_some_and(|i| carries_server_order(&words[i].content))
}

/// Does the card's row say what is asked (`asksReadably`)? With its asker's sentence, or a question that stands by itself.
/// A plan and a merge order are not read as questions: they say what they are by their answers.
fn asks_readably(card: &WaitingCard) -> bool {
    let Some(ask) = unsaid_ask(card).filter(|_| !waits_on_order(card)) else { return true };
    let wait = &card.wait_on_person;
    let note = wait["detail"].as_str().filter(|_| wait["reason"] == "waits" && !filled(&card.human_ask)).map(trim);
    asks_alone(&ask) && !(note == Some(ask.as_str()) && is_cut(&ask))
}

/// `whyNotPerson`: why somebody else, or nobody, has to deal with a card that waits. `None`: it is the person's.
/// `unclear`: it is for them, but its row would not say what is asked, and its asker still has time to say it again.
pub fn why_not_person(card: &WaitingCard, now: i64) -> Option<&'static str> {
    let over = || card.unclear_until.as_str().and_then(date_parse).is_some_and(|until| until <= now);
    not_for_person(card, now).or_else(|| (!never_aside(card) && !over() && !asks_readably(card)).then_some("unclear"))
}

/// The class of the question on the card, or of the first one asked at work.
fn class_of(card: &WaitingCard) -> &Value {
    if card.human_ask_class.is_null() { &card.open_questions[0]["class"] } else { &card.human_ask_class }
}

/// Is a question of this class never put aside, nor sent back, for its words?
pub fn is_never_aside(class: &Value) -> bool {
    class.as_str().is_some_and(|class| NEVER_ASIDE.iter().any(|(name, _)| *name == class))
}

/// Until when an unclear card is put aside: a day from its question, or from `rule_since` when it was asked before the
/// rule. The date of the question is the one its row shows. `None`: the card is not put aside for its words.
pub fn unclear_until(card: &WaitingCard, rule_since: i64, now: i64) -> Option<i64> {
    if never_aside(card) || !is_unreadable(card, now) {
        return None;
    }
    let asked = [&card.open_questions[0]["createdAt"], &card.review_at, &card.wait_since, &card.updated_at];
    let asked = asked.into_iter().find_map(|at| at.as_str().and_then(date_parse)).unwrap_or(rule_since);
    Some(asked.max(rule_since) + REWRITE_WITHIN_MS)
}

fn not_for_person(card: &WaitingCard, now: i64) -> Option<&'static str> {
    let wait = &card.wait_on_person;
    let reason = wait["reason"].as_str();
    let note = wait["detail"].as_str().filter(|d| !d.is_empty() && matches!(reason, Some("waits" | "parked")));
    let place = place_of(card);
    let first = &card.open_questions[0];
    let in_fields = first.is_object() || filled(&card.human_ask) || card.awaiting_answer == true;
    let words = words_of(card);
    let in_thread = pending_question_comment(&words).map(|i| words[i].content.as_str());
    let from_job = card.created_by.as_str().is_some_and(|by| by.starts_with("cron:"));
    if from_job && !is_out_of_launches(card) && card.human_ask_author.is_null() && filled(&card.human_ask) && in_thread.is_none() {
        return Some("automatic");
    }
    let kind = card.human_ask_kind.as_str();
    if kind == Some("news") {
        return Some("news");
    }
    if place.and_then(|p| p["key"].as_str()).and_then(|key| key.rsplit('.').next()).is_some_and(|code| STUCK.contains(&code)) {
        return Some("stopped");
    }
    let class = class_of(card);
    if class == "technical" || class == "system" {
        return Some("sorted");
    }
    if kind.is_some_and(|k| HANDS_KINDS.contains(&k)) {
        return None;
    }
    // The note of a wait asks when it has a «?»: a server's or a reviewer's note has none.
    let asked = in_fields || reason == Some("question") || note.is_some_and(|n| n.contains('?')) || in_thread.is_some_and(|c| parse_question_block(c).is_some());
    let quoted = || place.is_some_and(|p| p["vars"]["question"].as_str().is_some_and(|q| !q.is_empty()));
    if !(asked || note.is_some() || quoted() || decision_of(&words).is_some()) {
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

/// Does the card stop on somebody, whoever it is?
fn waits(card: &WaitingCard) -> bool {
    let stopped = match card.status.as_str() {
        Some("done") | None => false,
        // In review the place answers; without one the card is the person's, as the column shows it.
        Some("review") if card.review_place.is_null() => true,
        Some("review") => card.review_place["section"] == "you",
        _ => !card.wait_on_person.is_null(),
    };
    stopped && card.archived != true
}

/// `cardStanding(..) === 'needsYou'`: the card waits, and for the person.
pub fn is_persons(card: &WaitingCard, now: i64) -> bool {
    waits(card) && why_not_person(card, now).is_none()
}

/// The card waits for the person, and its row cannot say what it asks: its question is to be said again, in time or not.
pub fn is_unreadable(card: &WaitingCard, now: i64) -> bool {
    waits(card) && not_for_person(card, now).is_none() && !asks_readably(card)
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

    /// @covers HOLD-31
    #[test]
    fn an_unclear_question_is_back_a_day_after_it_was_asked_or_after_the_rule_came() {
        const HOUR: i64 = 3_600_000;
        let rule = date_parse("2026-10-15T12:00:00.000Z").unwrap();
        let card = |class: &str, asked: &str| -> WaitingCard {
            let ask = "The copies take 6 GB. Do I delete the old ones?";
            serde_json::from_value(serde_json::json!({ "status": "review", "humanAsk": ask, "humanAskClass": class, "reviewAt": asked, "updatedAt": asked })).unwrap()
        };
        let until = |card: &WaitingCard| unclear_until(card, rule, rule).map(|at| (at - rule) / HOUR);
        assert_eq!(until(&card("decision", "2026-10-14T12:00:00.000Z")), Some(24), "asked before the rule: a whole day from it");
        assert_eq!(until(&card("decision", "2026-10-15T22:00:00.000Z")), Some(34), "a day from the question");
        assert_eq!((until(&card("money", "2026-10-14T12:00:00.000Z")), until(&card("irreversible", "2026-10-14T12:00:00.000Z"))), (None, None));
        let mut aside = card("decision", "2026-10-14T12:00:00.000Z");
        aside.unclear_until = topics_server_core::js::iso_time(rule + 24 * HOUR).into();
        assert_eq!((why_not_person(&aside, rule + 23 * HOUR), why_not_person(&aside, rule + 24 * HOUR)), (Some("unclear"), None));
    }
}
