//! THE RULE FOR A QUESTION TO A PERSON (`tasks/ask-fields.ts`). Beside the question the asker says it in one sentence,
//! what a yes does, what kind of thing is asked, the answers of a choice and which questions go with it. What is
//! missing or unreadable is refused, saying how to rewrite it, and none of it is read out of the long text. Kept on the
//! row (`tasks.human_ask_fields`) with the question they belong to: a rewritten question drops them.

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{params, Connection, OptionalExtension};
use topics_server_shared::shared::ask_forms::form_refusals;
use topics_server_shared::shared::ask_shape::{last_paragraph_asks, nothing_to_decide, several_questions, title_refusals, title_within};
use topics_server_shared::shared::workflow::{ask_needs_person, is_approval_only};

use crate::pure::ask_alone::asks_alone;
use crate::pure::board_parking::offers_server_order;
use crate::pure::board_questions::{parse_question_block, pending_question_comment, question_asks_human, question_block, ThreadRow};
use crate::pure::js_text;
use crate::pure::person_wait::{is_unreadable, unsaid_ask, WaitingCard};
use crate::service::ask_once::{is_refused_now, AskedAt, Fault};
use crate::service::thread_text::BoardWords;

pub const ASK_KINDS: [&str; 6] = ["choice", "open", "password", "phone", "hands", "news"];
const MIN_ASK_OPTIONS: usize = 2;
const MAX_ASK_OPTIONS: usize = 6;
/// Lengths are UTF-16 units, as `String.length` counts them.
const MAX_ASK_OPTION_CHARS: usize = 200;
pub use topics_server_shared::shared::ask_shape::MAX_ASK_SHORT_CHARS;
pub const MAX_ASK_YES_CHARS: usize = 140;
const MAX_ASK_TOPIC_CHARS: usize = 60;

fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

fn joined(reasons: Vec<String>) -> Option<String> {
    (!reasons.is_empty()).then(|| reasons.join(" "))
}

fn line_refusals(value: &Value, max: usize) -> Vec<String> {
    let text = value.as_str().filter(|v| !js_text::trim(v).is_empty() && !v.contains('\n'));
    let Some(text) = text.map(js_text::trim) else { return vec!["one sentence on one line, not empty.".into()] };
    let long = (units(text) > max).then(|| format!("at most {max} characters, got {}: the detail stays in the long text.", units(text)));
    long.into_iter().chain(form_refusals(text)).collect()
}

/// Why a sentence for a person cannot be taken, with every reason, or none.
pub fn sentence_refusal(value: &Value, max: usize) -> Option<String> {
    joined(line_refusals(value, max))
}

/// Why the sentence a question is shown by cannot be taken. `asks`: it has to say what is asked, its kind asking
/// something and no answers saying it; `long`: the whole question.
pub fn short_refusal(value: &Value, asks: bool, long: &str) -> Option<String> {
    let mut reasons = line_refusals(value, MAX_ASK_SHORT_CHARS);
    reasons.extend(title_refusals(value.as_str().unwrap_or_default(), asks, long));
    joined(reasons)
}

/// The fields as a call carries them; `Null` where it sends none.
#[derive(Default, Clone)]
pub struct Sent {
    pub options: Value,
    pub short: Value,
    pub yes: Value,
    pub kind: Value,
    pub topic: Value,
}

impl Sent {
    fn any(&self) -> bool {
        [&self.options, &self.short, &self.yes, &self.kind, &self.topic].iter().any(|v| !v.is_null())
    }

    /// Beside its answers, which a comment may send empty.
    fn says_a_question(&self) -> bool {
        [&self.short, &self.yes, &self.kind, &self.topic].iter().any(|v| !v.is_null())
    }

    fn read(of: &dyn Fn(&str, &str) -> Value) -> Self {
        Sent {
            options: of("human_ask_options", "humanAskOptions"),
            short: of("human_ask_short", "humanAskShort"),
            yes: of("human_ask_yes", "humanAskYes"),
            kind: of("human_ask_kind", "humanAskKind"),
            topic: of("human_ask_topic", "humanAskTopic"),
        }
    }
}

/// A request body's value under its wire name, snake or camel.
fn said(body: &Value, snake: &str, camel: &str) -> Value {
    body.get(snake).filter(|v| !v.is_null()).or_else(|| body.get(camel)).cloned().unwrap_or(Value::Null)
}

/// A comment's options are its own (`options`): the other fields go by the delivery's names.
fn sent_from_body(body: &Value) -> Sent {
    let mut sent = Sent::read(&|snake, camel| said(body, snake, camel));
    if sent.options.is_null() {
        sent.options = body.get("options").cloned().unwrap_or(Value::Null);
    }
    sent
}

fn listed(options: &Value) -> Option<&Vec<Value>> {
    options.as_array().filter(|a| !a.is_empty())
}

fn answers_of(sent: &Sent) -> usize {
    listed(&sent.options).map_or(0, Vec::len)
}

fn options_refusal(options: &Value, kind: &str) -> Option<String> {
    let Some(list) = options.as_array().filter(|a| a.iter().all(Value::is_string)) else { return Some("expected a list of strings".into()) };
    if kind == "news" {
        return Some("news has one answer, «I read it»: send no options".into());
    }
    if !(MIN_ASK_OPTIONS..=MAX_ASK_OPTIONS).contains(&list.len()) {
        return Some(format!("expected {MIN_ASK_OPTIONS} to {MAX_ASK_OPTIONS} answers, got {}", list.len()));
    }
    let unfit = |o: &str| js_text::trim(o).is_empty() || o.contains('\n') || units(o) > MAX_ASK_OPTION_CHARS;
    list.iter().filter_map(Value::as_str).any(unfit).then(|| format!("each answer is one line, not empty, at most {MAX_ASK_OPTION_CHARS} characters"))
}

/// What is wrong with the fields of the question `ask`. `required`: it is a person's, so what its kind needs must be
/// there, in a shape a person reads at a glance.
fn field_errors(sent: &Sent, required: bool, ask: &str) -> Vec<(&'static str, String)> {
    let known = sent.kind.is_null() || sent.kind.as_str().is_some_and(|k| ASK_KINDS.contains(&k));
    let kind = sent.kind.as_str().unwrap_or("choice");
    let (choice, asks) = (kind == "choice", matches!(kind, "choice" | "open"));
    let mut errors = Vec::new();
    let mut refuse = |field: &'static str, reason: Option<String>| {
        if let Some(reason) = reason {
            errors.push((field, reason));
        }
    };
    refuse("human_ask_kind", (!known).then(|| format!("expected one of: {}.", ASK_KINDS.join(", "))));
    let short = sent.short.as_str().unwrap_or_default();
    if let Some(words) = Some(short).into_iter().chain([ask]).find_map(nothing_to_decide).filter(|_| required && asks) {
        let title = title_within(short, false).or_else(|| title_within(ask, false)).map(|t| format!(", human_ask_short=\"{t}\"")).unwrap_or_default();
        refuse("human_ask_kind", Some(format!("the text says «{words}», so there is nothing to answer: send human_ask_kind=\"news\"{title}, with no answers and no human_ask_yes. If there is something to decide, take those words out.")));
    }
    if !sent.short.is_null() {
        refuse("human_ask_short", if required { short_refusal(&sent.short, asks && answers_of(sent) < MIN_ASK_OPTIONS, ask) } else { sentence_refusal(&sent.short, MAX_ASK_SHORT_CHARS) });
    } else if required {
        let example = title_within(ask, asks).unwrap_or("Unisco la modifica dei colori?"); // allow-italian: an example for the agent
        refuse("human_ask_short", Some(format!("a question for a person comes in one sentence of at most {MAX_ASK_SHORT_CHARS} characters, e.g. human_ask_short=\"{example}\".")));
    }
    if !known {
        return errors;
    }
    if !sent.yes.is_null() {
        refuse("human_ask_yes", if choice { sentence_refusal(&sent.yes, MAX_ASK_YES_CHARS) } else { Some("read only with human_ask_kind=\"choice\": leave it out.".into()) });
    } else if required && choice {
        refuse("human_ask_yes", Some(format!("say what a yes does, in one sentence of at most {MAX_ASK_YES_CHARS} characters, e.g. human_ask_yes=\"La modifica entra e arriva a tutti col prossimo aggiornamento.\".")));
    }
    if !sent.options.is_null() {
        refuse("human_ask_options", options_refusal(&sent.options, kind));
    } else if required && choice {
        refuse("human_ask_options", Some(format!("a choice comes with its answers as buttons, words in the text («answer merge») are not one: human_ask_options=[\"<your pick> (recommended)\", \"<the other answer>\"] ({MIN_ASK_OPTIONS} to {MAX_ASK_OPTIONS}, one line each; \" (consigliata)\" in Italian). Not a choice? Say what it is with human_ask_kind=\"open\" (free words), \"password\", \"phone\", \"hands\" or \"news\" (nothing to decide).")));
    }
    if !sent.topic.is_null() {
        let fits = sent.topic.as_str().is_some_and(|t| !js_text::trim(t).is_empty() && !t.contains('\n') && units(t) <= MAX_ASK_TOPIC_CHARS);
        refuse("human_ask_topic", (!fits).then(|| format!("a short key on one line, at most {MAX_ASK_TOPIC_CHARS} characters.")));
    }
    errors
}

/// The errors of a question for a person as it is asked: its fields', and that its long text asks one thing.
fn asked_errors(field: &'static str, sent: &Sent, ask: &str) -> Vec<(&'static str, String)> {
    let asks = sent.kind.is_null() || matches!(sent.kind.as_str(), Some("choice" | "open"));
    let mut errors = field_errors(sent, true, ask);
    errors.extend(several_questions(ask).filter(|_| asks).map(|reason| (field, reason)));
    errors
}

/// What its `errors` make of the question `ask`. On a card every text may be a request («Look at the photos»), and an
/// agent that cannot say it better has to be able to deliver: only a call with no question in it is refused every time.
fn fault_of(errors: &[(&'static str, String)], ask: &str) -> Fault {
    match errors {
        [] => Fault::Nothing,
        _ if js_text::trim(ask).is_empty() => Fault::NoQuestion,
        _ => Fault::BadlyAsked,
    }
}

/// Takes out of `sent` the fields a person could not be shown, when the question goes as it is: the card then says by
/// itself that it has to be rewritten. The names of those taken out, as a PATCH calls them.
fn leave_out_unfit(sent: &mut Sent, ask: &str, person: bool) -> Vec<&'static str> {
    let mut out = Vec::new();
    // Twice: an unknown kind hides what is wrong with the rest.
    for _pass in 0..2 {
        for (field, _) in field_errors(sent, person, ask) {
            let (value, name) = match field {
                "human_ask_short" => (&mut sent.short, "humanAskShort"),
                "human_ask_yes" => (&mut sent.yes, "humanAskYes"),
                "human_ask_kind" => (&mut sent.kind, "humanAskKind"),
                "human_ask_options" => (&mut sent.options, "humanAskOptions"),
                "human_ask_topic" => (&mut sent.topic, "humanAskTopic"),
                _ => continue,
            };
            if !value.is_null() {
                *value = Value::Null;
                out.push(name);
            }
        }
    }
    out
}

fn alone() -> Vec<(&'static str, String)> {
    vec![("human_ask", "these fields say a question: send `human_ask` in the same call.".into())]
}

/// The server's own reading of whose question it is: a technical one goes back to an agent, not to a person.
fn is_persons(ask: &str, ask_class: &Value) -> bool {
    ask_needs_person(&BoardWords, ask, ask_class.as_str())
}

/// An agent's `human_ask` and its fields.
fn delivery_errors(ask: &Value, ask_class: &Value, sent: &Sent) -> Vec<(&'static str, String)> {
    let Some(ask) = ask.as_str().filter(|a| !js_text::trim(a).is_empty()) else {
        return if sent.any() { alone() } else { Vec::new() };
    };
    if is_persons(ask, ask_class) {
        return asked_errors("human_ask", sent, ask);
    }
    field_errors(sent, false, ask)
}

fn error_text(errors: &[(&str, String)]) -> String {
    errors.iter().map(|(field, reason)| format!("{field}: {reason}")).collect::<Vec<_>>().join(" ")
}

fn sent_from_patch(patch: &Value) -> Sent {
    let get = |key: &str| patch.get(key).cloned().unwrap_or(Value::Null);
    Sent { options: get("humanAskOptions"), short: get("humanAskShort"), yes: get("humanAskYes"), kind: get("humanAskKind"), topic: get("humanAskTopic") }
}

/// `askPatchErrors`: the errors of a PATCH, as `[{field, reason}]`. A person writing on the board is asking themselves
/// or an agent: only an agent's question must be whole.
pub fn ask_patch_errors(agent: bool, patch: &Value) -> Value {
    let (ask, sent) = (patch.get("humanAsk").unwrap_or(&Value::Null), sent_from_patch(patch));
    let errors = if agent {
        delivery_errors(ask, patch.get("humanAskClass").unwrap_or(&Value::Null), &sent)
    } else if sent.any() && ask.as_str().is_none_or(str::is_empty) {
        alone()
    } else {
        field_errors(&sent, false, "")
    };
    json!(errors.into_iter().map(|(field, reason)| json!({ "field": field, "reason": reason })).collect::<Vec<_>>())
}

/// `ask_patch_errors` for the agent at `at`, refused once: none when its question goes as it is, and then the fields a
/// person could not be shown, as `{leaveOut}`.
pub fn ask_patch_errors_once(db: &Connection, at: AskedAt, patch: &Value) -> Value {
    let errors = ask_patch_errors(true, patch);
    let mut sent = sent_from_patch(patch);
    let ask = patch.get("humanAsk").and_then(Value::as_str).unwrap_or_default();
    let class = patch.get("humanAskClass").unwrap_or(&Value::Null);
    let (wrong, person) = (delivery_errors(&json!(ask), class, &sent), is_persons(ask, class));
    if js_text::trim(ask).is_empty() && wrong.is_empty() {
        return errors;
    }
    if is_refused_now(db, at, &[ask], fault_of(&wrong, ask)) {
        return errors;
    }
    if wrong.is_empty() {
        return json!([]);
    }
    json!(leave_out_unfit(&mut sent, ask, person).into_iter().map(|field| json!({ "leaveOut": field })).collect::<Vec<_>>())
}

fn weigh_delivery(body: &Value) -> (Option<String>, Fault, String) {
    let (ask, sent) = (said(body, "human_ask", "humanAsk"), sent_from_body(body));
    let class = said(body, "human_ask_class", "humanAskClass");
    let errors = delivery_errors(&ask, &class, &sent);
    let ask = ask.as_str().unwrap_or_default().to_string();
    ((!errors.is_empty()).then(|| error_text(&errors)), fault_of(&errors, &ask), ask)
}

/// Why the question of a delivery cannot be taken, before any check runs. The agent at `at` hears it once.
pub fn delivery_ask_refusal_once(db: &Connection, at: AskedAt, body: &Value) -> Option<String> {
    let (why, fault, ask) = weigh_delivery(body);
    if why.is_none() && js_text::trim(&ask).is_empty() {
        return None;
    }
    is_refused_now(db, at, &[&ask], fault).then_some(why).flatten()
}

/// Is this comment a question for a person? One whose options a person has to choose between, or one they must read that
/// asks in its last paragraph («Do I send it? Answer yes.») or comes with the fields of a question.
fn comment_asks_person(content: &Value, for_person: &Value, sent: &Sent) -> bool {
    let Some(content) = content.as_str() else { return false };
    if let Some(list) = listed(&sent.options) {
        let words: Vec<String> = list.iter().filter_map(Value::as_str).map(str::to_string).collect();
        return question_asks_human(Some(&words)) && !is_approval_only(&BoardWords, Some(content), &words);
    }
    for_person == &Value::Bool(true) && (sent.says_a_question() || last_paragraph_asks(content))
}

/// What is wrong with an agent's comment: a question for a person carries the same fields as a delivery's. `None`: it
/// asks a person nothing.
fn weigh_comment(body: &Value) -> Option<(Option<String>, Fault)> {
    let sent = sent_from_body(body);
    let get = |key: &str| body.get(key).cloned().unwrap_or(Value::Null);
    let ordered: Vec<&str> = listed(&sent.options).into_iter().flatten().filter_map(Value::as_str).collect();
    if offers_server_order(&ordered) || !comment_asks_person(&get("content"), &get("forPerson"), &sent) {
        return None;
    }
    let content = get("content");
    let asked = content.as_str().unwrap_or_default();
    let errors = asked_errors("content", &sent, asked);
    Some(((!errors.is_empty()).then(|| error_text(&errors).replace("human_ask_options", "options")), fault_of(&errors, asked)))
}

/// Why an agent's comment cannot be taken. The agent at `at` hears it once.
pub fn comment_ask_refusal_once(db: &Connection, at: AskedAt, body: &Value) -> Option<String> {
    let (why, fault) = weigh_comment(body)?;
    is_refused_now(db, at, &[body["content"].as_str().unwrap_or_default()], fault).then_some(why).flatten()
}

/// The value of the column; none when there is nothing to keep. The key order is the one Bun stores.
fn encode(ask: Option<&str>, sent: &Sent, by: Option<&str>) -> Option<String> {
    let ask = ask.filter(|a| !a.is_empty())?;
    if !sent.any() {
        return None;
    }
    let line = |value: &Value| value.as_str().map(js_text::trim).filter(|v| !v.is_empty()).map(|v| Value::from(v));
    let mut kept = Map::new();
    kept.insert("ask".into(), ask.into());
    if let Some(list) = listed(&sent.options) {
        kept.insert("options".into(), list.iter().filter_map(Value::as_str).map(js_text::trim).collect::<Vec<_>>().into());
    }
    for (key, value) in [("short", line(&sent.short)), ("yes", line(&sent.yes))] {
        if let Some(value) = value {
            kept.insert(key.into(), value);
        }
    }
    kept.insert("kind".into(), line(&sent.kind).unwrap_or_else(|| "choice".into()));
    if let Some(topic) = line(&sent.topic) {
        kept.insert("topic".into(), topic);
    }
    if let Some(by) = by {
        kept.insert("by".into(), by.into());
    }
    Some(Value::Object(kept).to_string())
}

/// The kept fields, when they belong to one of the questions the card asks now.
fn decode(raw: Option<&str>, asked: &[&str]) -> Option<Map<String, Value>> {
    let Value::Object(mut kept) = serde_json::from_str(raw?).ok()? else { return None };
    let ask = kept.shift_remove("ask")?;
    asked.contains(&ask.as_str()?).then_some(kept)
}

/// What a write of `human_ask` does to the column: the fields it sends, else the kept ones when they are of this very
/// question, else none. Outer none: nothing to write, so a schema without the column keeps working.
pub(crate) fn next_ask_fields(kept: Option<&str>, ask: Option<&str>, sent: &Sent, by: &str) -> Option<Option<String>> {
    if sent.any() {
        return Some(encode(ask, sent, Some(by)));
    }
    let raw = kept?;
    Some(decode(Some(raw), &ask.into_iter().collect::<Vec<_>>()).map(|_| raw.to_string()))
}

/// The fields a card read carries, under their wire names. Of its `human_ask`; with none, of the question its thread
/// ends on (asked in a comment while the agent works).
pub(crate) fn fields_of_row(raw: Option<&str>, ask: Option<&str>, thread: Option<&Vec<Value>>) -> Map<String, Value> {
    let kept = raw.and_then(|raw| {
        if let Some(ask) = ask.filter(|a| !a.is_empty()) {
            return decode(Some(raw), &[ask]);
        }
        let rows: Vec<ThreadRow> = thread.into_iter().flatten().filter_map(|c| serde_json::from_value(c.clone()).ok()).collect();
        let pending = pending_question_comment(&rows).and_then(|i| parse_question_block(&rows[i].content)).map(|q| q.question);
        let last = rows.last().map(|r| js_text::trim(&r.content).to_string());
        decode(Some(raw), &[pending.as_deref(), last.as_deref()].into_iter().flatten().collect::<Vec<_>>())
    });
    let names = [("options", "humanAskOptions"), ("short", "humanAskShort"), ("yes", "humanAskYes"), ("kind", "humanAskKind"), ("topic", "humanAskTopic"), ("by", "humanAskBy")];
    let mut out = Map::new();
    if let Some(mut kept) = kept {
        for (from, to) in names {
            if let Some(value) = kept.shift_remove(from) {
                out.insert(to.into(), value);
            }
        }
    }
    out
}

/// For who reads the card `task` again: why its question cannot be read in the person's list, and how to say it. The same words the
/// question would be refused with today; one asked before the rule was never told them.
pub fn unclear_ask(task: &Value, now: i64) -> Option<String> {
    let card = serde_json::from_value::<WaitingCard>(task.clone()).ok().filter(|card| is_unreadable(card, now))?;
    Some(error_text(&asked_errors("human_ask", &sent_from_patch(task), &unsaid_ask(&card)?)))
}

/// Why a question asked in the middle of the work cannot go on a card: its row would not say what is asked. The asker is
/// still there, so it asks again at once. `by_short`: this question can carry its one sentence beside it.
pub fn torn_question_refusal(question: &str, by_short: bool) -> Option<String> {
    if asks_alone(question) {
        return None;
    }
    let example = title_within(question, true).filter(|said| asks_alone(said)).unwrap_or("Unisco la modifica dei colori nuovi?"); // allow-italian: an example for the agent
    let short = if by_short { format!("send short=\"{example}\", at most {MAX_ASK_SHORT_CHARS} characters, or ") } else { String::new() };
    Some(format!("on a card the person reads one sentence, in a list, and this one does not say by itself what is asked. Nothing was asked: ask again now, in this turn. To do it, {short}open the question with that one sentence, e.g. \"{example}\": five words or more, naming what it is about, with the reasons after it."))
}

/// A question a comment asks a person with no answers to press, as the thread keeps a question: a plain line of a card
/// at work is nobody's to answer. `None`: the comment is written as it came.
pub fn comment_as_question(body: &Value) -> Option<String> {
    let sent = sent_from_body(body);
    let content = body["content"].as_str()?;
    let asks = comment_asks_person(&body["content"], &body["forPerson"], &sent) && sent.kind.as_str() != Some("news");
    (asks && listed(&sent.options).is_none() && !content.contains("```")).then(|| question_block::<&str>(content, &[]))
}

/// Keeps on the card how a comment's question is said, under the question itself. A card whose delivery asks something
/// else keeps its own.
pub fn store_comment_ask(db: &Connection, task_id: &str, body: &Value, by: &str) -> topics_server_core::rusqlite::Result<()> {
    let mut sent = sent_from_body(body);
    let get = |key: &str| body.get(key).cloned().unwrap_or(Value::Null);
    let asks = comment_asks_person(&get("content"), &get("forPerson"), &sent);
    // One that goes as it is keeps only what a person can be shown.
    leave_out_unfit(&mut sent, body["content"].as_str().unwrap_or_default(), true);
    if sent.short.is_null() || !asks {
        return Ok(());
    }
    let ask = js_text::trim(body.get("content").and_then(Value::as_str).unwrap_or_default());
    // Under the words the thread gives back: a block holds its question on one line.
    let kept = (sent.kind.as_str() != Some("news")).then(|| parse_question_block(&question_block::<&str>(ask, &[]))).flatten().map_or(ask.to_string(), |q| q.question);
    db.execute("UPDATE tasks SET human_ask_fields = ? WHERE id = ? AND (human_ask IS NULL OR human_ask = ?)", params![encode(Some(&kept), &sent, Some(by)), task_id, ask])?;
    Ok(())
}

/// `writeAskFields`: the fields of the question a card already asks, over what was kept for it. `{ok: true}`, or
/// `{ok: false, status, code, error}`.
pub fn write_ask_fields(db: &Connection, task_id: &str, body: &Value, by: &str) -> topics_server_core::rusqlite::Result<Value> {
    let row: Option<(Option<String>, Option<String>)> =
        db.query_row("SELECT human_ask, human_ask_fields FROM tasks WHERE id = ?", [task_id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    let (ask, raw) = row.unwrap_or_default();
    let read = body.get("human_ask").and_then(Value::as_str).map_or("", js_text::trim);
    let Some(ask) = ask.filter(|a| !a.is_empty() && a == read) else {
        return Ok(json!({ "ok": false, "status": 409, "code": "ask_changed", "error": "send `human_ask` as the card asks it now: it asks something else, or nothing. Read it again." }));
    };
    let sent = sent_from_body(body);
    // Over the kept ones: a field this call does not send stays as it was.
    let kept = decode(raw.as_deref(), &[&ask]).unwrap_or_default();
    let or_kept = |value: &Value, key: &str| if value.is_null() { kept.get(key).cloned().unwrap_or(Value::Null) } else { value.clone() };
    let kind = or_kept(&sent.kind, "kind");
    let choice = kind.is_null() || kind == "choice";
    let merged = Sent {
        short: or_kept(&sent.short, "short"),
        yes: if choice { or_kept(&sent.yes, "yes") } else { sent.yes.clone() },
        options: if kind == "news" { sent.options.clone() } else { or_kept(&sent.options, "options") },
        topic: or_kept(&sent.topic, "topic"),
        kind,
    };
    let errors = field_errors(&merged, true, &ask);
    if !errors.is_empty() {
        return Ok(json!({ "ok": false, "status": 400, "code": "ask_incomplete", "error": error_text(&errors) }));
    }
    db.execute("UPDATE tasks SET human_ask_fields = ? WHERE id = ?", params![encode(Some(&ask), &merged, Some(by)), task_id])?;
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn delivery_ask_refusal(body: &Value) -> Option<String> {
        weigh_delivery(body).0
    }

    fn comment_ask_refusal(body: &Value) -> Option<String> {
        weigh_comment(body)?.0
    }

    const ASK: &str = "Merge without the check, or fix the payment first?";

    /// @covers KANBAN-REVIEW-OPTIONS-01
    #[test]
    fn a_sentence_holds_nothing_only_an_agent_reads() {
        for (text, form) in [
            ("Unisco la #437?", "a card or pull request number"),
            ("Merge PR 6784?", "a card or pull request number"),
            ("Torno alla versione 9f86d08?", "a hash or an id"),
            ("Cancello /srv/copie?", "a file path"),
            ("Cancello «~/backup»?", "a file path"),
            ("Cambio permissions.ts?", "a code file name"),
            ("Lancio `bun test`?", "a command in backticks"),
        ] {
            let said = sentence_refusal(&json!(text), 90).unwrap_or_default();
            assert!(said.contains(&format!("holds {form}")) && said.contains("rather than"), "{text}: {said}");
        }
        for text in ["Lo faccio entro il 28/12?", "Aggiorno a macOS 27.3.1?", "Pubblico su example.com?", "Mando mail e/o messaggio?", "Passo a Node.js 24?", "Spendo 120000 euro?"] {
            assert_eq!(sentence_refusal(&json!(text), 90), None, "{text}");
        }
        assert!(sentence_refusal(&json!("x".repeat(91)), 90).unwrap().contains("at most 90 characters, got 91"));
        assert!(sentence_refusal(&json!("due\nrighe"), 90).unwrap().contains("one line"));
    }

    /// @covers KANBAN-REVIEW-OPTIONS-01
    #[test]
    fn a_question_with_no_answers_is_read_back_whole_and_offers_none() {
        for asked in ["The copies - 6 GB - do I delete them?", "Blue - or grey?", "Copies\n- 6 GB\n- 9 GB\nDo I delete them?", "Do I merge?"] {
            let block = comment_as_question(&json!({ "content": asked, "forPerson": true })).expect("it asks");
            let read = parse_question_block(&block).expect("a block");
            assert_eq!((read.question, read.options.len()), (asked.replace('\n', " "), 0), "{block}");
        }
    }

    /// @covers KANBAN-REVIEW-OPTIONS-01
    #[test]
    fn on_a_card_every_text_is_a_request_and_only_a_call_with_none_is_not() {
        let two = json!(["Blue", "Grey"]);
        for (body, fault) in [
            (json!({ "human_ask_short": "Merge it?" }), Fault::NoQuestion),
            (json!({ "human_ask": "Look at the photos, before and after." }), Fault::BadlyAsked),
            (json!({ "human_ask": "There is nothing to decide." }), Fault::BadlyAsked),
            (json!({ "human_ask": "Merge it?", "human_ask_kind": "soon" }), Fault::BadlyAsked),
            (json!({ "human_ask": "Look at the two covers.", "human_ask_options": two, "human_ask_short": "Look at the two covers.", "human_ask_yes": "It goes out." }), Fault::Nothing),
            (json!({ "human_ask": "The copies are gone.", "human_ask_kind": "news", "human_ask_short": "The copies are gone." }), Fault::Nothing),
        ] {
            let mut of = body.clone();
            of["human_ask_class"] = json!("decision");
            assert_eq!(weigh_delivery(&of).1, fault, "{body}");
        }
        let mut sent = sent_from_patch(&json!({ "humanAskShort": "Blue. Or grey?", "humanAskYes": "It is painted.", "humanAskKind": "soon", "humanAskOptions": ["Blue"] }));
        assert_eq!(leave_out_unfit(&mut sent, "Blue or grey?", true), ["humanAskKind", "humanAskShort", "humanAskOptions"]);
        assert_eq!((sent.yes, sent.short), (json!("It is painted."), Value::Null));
    }

    /// @covers KANBAN-REVIEW-OPTIONS-01
    #[test]
    fn what_a_question_for_a_person_needs_depends_on_its_kind() {
        let fields = |agent: bool, more: Value| {
            let mut patch = json!({ "humanAsk": ASK, "humanAskClass": "money" });
            for (key, value) in more.as_object().unwrap() {
                patch[key] = value.clone();
            }
            let errors = ask_patch_errors(agent, &patch);
            errors.as_array().unwrap().iter().map(|e| e["field"].as_str().unwrap().to_string()).collect::<Vec<_>>()
        };
        let (short, yes, options) = ("Unisco senza il controllo?", "La modifica entra subito.", json!(["Sì (consigliata)", "No"]));
        assert_eq!(fields(true, json!({})), ["human_ask_short", "human_ask_yes", "human_ask_options"]);
        assert!(fields(true, json!({ "humanAskShort": short, "humanAskYes": yes, "humanAskOptions": options })).is_empty());
        for kind in ["open", "password", "phone", "hands", "news"] {
            assert!(fields(true, json!({ "humanAskShort": short, "humanAskKind": kind })).is_empty(), "{kind}");
            assert_eq!(fields(true, json!({ "humanAskShort": short, "humanAskKind": kind, "humanAskYes": yes })), ["human_ask_yes"], "{kind}");
        }
        assert_eq!(fields(true, json!({ "humanAskShort": short, "humanAskKind": "news", "humanAskOptions": options })), ["human_ask_options"]);
        assert_eq!(fields(true, json!({ "humanAskShort": short, "humanAskKind": "maybe" })), ["human_ask_kind"]);
        assert_eq!(fields(true, json!({ "humanAskShort": short, "humanAskYes": yes, "humanAskOptions": ["Sì"] })), ["human_ask_options"]);
        // A technical one goes back to an agent, and a person writing is not held to it.
        assert!(fields(true, json!({ "humanAsk": "Which port does the bench use?", "humanAskClass": "technical" })).is_empty());
        assert!(fields(false, json!({})).is_empty());
        assert_eq!(ask_patch_errors(true, &json!({ "humanAskShort": short }))[0]["field"], "human_ask");
    }

    /// @covers KANBAN-REVIEW-OPTIONS-01
    #[test]
    fn a_comment_a_person_must_read_that_ends_by_asking_carries_the_same_fields() {
        let refusal = |body: Value| comment_ask_refusal(&body);
        for content in ["Do I send it?", "Lo mando?**", "Unisco (consigliato: sì)?)"] {
            assert!(refusal(json!({ "content": content, "forPerson": true })).is_some_and(|said| said.contains("human_ask_short")), "{content}");
        }
        assert_eq!(refusal(json!({ "content": "Do I send it?" })), None, "a note between agents");
        assert_eq!(refusal(json!({ "content": "I asked «ready?» and it was.", "forPerson": true })), None, "an answer");
        assert_eq!(refusal(json!({ "content": "Do I send it?", "options": ["Yes (recommended)", "No"], "human_ask_short": "Mando la mail?", "human_ask_yes": "La mail parte adesso." })), None);
    }

    /// What the server carries out itself is asked with its very words, whatever decorates them, and with no others.
    ///
    /// @covers KANBAN-REVIEW-OPTIONS-01
    #[test]
    fn a_comment_that_offers_an_order_of_the_server_is_no_question_to_read() {
        use crate::pure::board_parking::{BOARD_ACTION_LABELS, PLAN_APPROVE_LABEL, PLAN_REVISE_LABEL};
        let refusal = |options: &[&str]| comment_ask_refusal(&json!({ "content": "I read the code. Here is the plan.", "options": options }));
        for order in BOARD_ACTION_LABELS.into_iter().chain([PLAN_APPROVE_LABEL]) {
            assert_eq!(refusal(&[order, "Wait for Ada"]), None, "{order}");
            assert_eq!(refusal(&["Wait for Ada", &format!("\u{2705} {order}")]), None, "{order}, decorated");
            assert!(refusal(&[&format!("{order} after the proof"), "Wait for Ada"]).is_some(), "{order}, and more");
        }
        assert!(refusal(&[PLAN_REVISE_LABEL, "Wait for Ada"]).is_some(), "a plan is told by its approval");
        assert!(refusal(&["Approve", "Wait for Ada"]).is_some());
    }

    /// A delivery a hurried agent sends: `short` from its title or first words, a choice with two stock answers.
    fn hurried(ask: &str, short: &str) -> Value {
        json!({ "human_ask": ask, "human_ask_class": "decision", "human_ask_short": short, "human_ask_yes": "Il lavoro va avanti.", "human_ask_options": ["Va bene (consigliata)", "Non così"] })
    }

    fn refused(body: &Value) -> Vec<(&'static str, String)> {
        delivery_errors(&body["human_ask"], &body["human_ask_class"], &sent_from_body(body))
    }

    const TOLD: &str = "I margini di sei progetti salgono perché l'acconto IVA di dicembre non è più contato come costo: due dal 9% al 45%, tre dal 25% al 42%, uno dal 14% al 17%. Se ti torna, unisci entro stasera: domattina alle 7:00 parte il giro.";
    const READ_IT: &str = "Leggi le 5 righe del conteggio di metà prova; non c'è niente da decidere.";

    /// The requests of a real day that nobody understood, each held by one rule: without it, its case passes.
    ///
    /// @covers KANBAN-REVIEW-OPTIONS-01
    #[test]
    fn a_request_that_asks_nothing_or_too_much_is_refused_with_its_rewriting() {
        for (ask, short, field, says) in [
            // News: it does not end with «?».
            (TOLD, "I margini di sei progetti salgono", "human_ask_short", "human_ask_kind=\"news\", human_ask_short=\"I margini di sei progetti salgono\""),
            ("Da sapere: nei canali, le tue risposte con lavoro aperto ora finiscono con «Fine di tutto: …», e la leggono anche gli altri presenti nel thread.", "Nei canali la riga «Fine di tutto» non arriva: 0 volte su 8", "human_ask_short", "asks nothing"),
            ("Guarda i quattro testi nelle foto: pagina pubblica, avviso nel calcolatore, dichiarazione 2027. Vanno bene?", "Guarda i quattro testi nelle foto", "human_ask_short", "the long text asks «Vanno bene?»"),
            ("Arrivano domande come «unisco? (sì)». Lo attivo?", "Arrivano domande come «unisco?»", "human_ask_short", "asks nothing"),
            ("Cosa tolgo dal disco: le copie di metà dicembre, dopo che sono state verificate e spostate altrove, oppure i giochi vecchi?", "Cosa tolgo dal disco: le copie di metà dicembre", "human_ask_short", "oppure i giochi vecchi?»: say that in at most 90 characters"),
            // It says so itself, and a «?» put on top does not make it a question.
            (READ_IT, "Ti va bene?", "human_ask_kind", "send human_ask_kind=\"news\", human_ask_short=\"Leggi le 5 righe del conteggio di metà prova; non c'è niente da decidere.\""),
            ("The count is ready: nothing to decide.", "Is it fine?", "human_ask_kind", "«nothing to decide»"),
            // Two requests.
            ("Archivio i due progetti fermi, e tengo il terzo.", "Archivio i due fermi? Tengo il terzo?", "human_ask_short", "keep \"Archivio i due fermi?\" and ask «Tengo il terzo?»"),
            ("Archivio i due progetti fermi? Il browser resta. Il terzo lo tengo?", "Archivio i due progetti fermi?", "human_ask", "ask «Il terzo lo tengo?»"),
            // A paragraph as a title.
            ("Unisco il blocco? Se vuoi anche la segnalazione pubblica, dillo.", "Unisco il blocco? Se vuoi anche la segnalazione pubblica, dillo.", "human_ask_short", "Keep one, \"Unisco il blocco?\""),
        ] {
            let mut body = hurried(ask, short);
            let mut errors = refused(&body);
            // Its answers say what it asks: for the missing «?» alone it is refused only without them.
            if errors.is_empty() {
                body["human_ask_kind"] = json!("open");
                for answer in ["human_ask_options", "human_ask_yes"] {
                    body.as_object_mut().unwrap().remove(answer);
                }
                errors = refused(&body);
                assert!(errors.iter().all(|(_, said)| said.contains("asks nothing")), "{short}: {errors:?}");
            }
            assert!(matches!(&errors[..], [(at, said)] if *at == field && said.contains(says)), "{short}: {errors:?}");
        }
    }

    /// The good ones of the same day, in the words they were asked with and the fields of a careful agent.
    ///
    /// @covers KANBAN-REVIEW-OPTIONS-01
    #[test]
    fn a_question_a_person_reads_at_a_glance_passes() {
        for (ask, short) in [
            ("Guarda i quattro testi nelle foto: pagina pubblica sugli scaglioni, avviso INPS nel calcolatore e nei cedolini, dichiarazione fringe benefit 2027. Vanno bene?", "Vanno bene i quattro testi nuovi sugli scaglioni fino a 55.000 euro?"),
            ("La striscia con riferimento, approvata e vincoli ti va? Se sì la unisco in Darkroom.", "La striscia con riferimento, approvata e vincoli ti va?"),
            ("Unisco la 423 e pubblico i nuovi colori del tema scuro su tutta la dashboard?", "Unisco la 423 e pubblico i nuovi colori del tema scuro su tutta la dashboard?"),
            ("Nella clip le spalle a destra ti sembrano abbastanza ferme?", "Nella clip le spalle a destra ti sembrano abbastanza ferme?"),
            ("Posso cancellare i tre rami vecchi delle addizionali comunali? Consiglio sì: i dati giusti sono già su main.", "Posso cancellare i tre rami vecchi delle addizionali comunali?"),
            ("Da ora, per le schede che toccano soldi o persone, ricevi domande come «unisco? (consigliata: sì) La revisione dice di unire; decidi tu perché tocca persone o soldi». Lo attivo unendo?", "Attivo le domande per le schede che toccano soldi o persone?"),
            ("Tolgo «Niente da decidere?» dal menu della 3.0?", "Tolgo «Niente da decidere?» dal menu della 3.0?"),
        ] {
            assert_eq!(refused(&hurried(ask, short)), [], "{short}");
        }
        let news = json!({ "human_ask": READ_IT, "human_ask_class": "decision", "human_ask_kind": "news", "human_ask_short": READ_IT });
        assert_eq!(delivery_ask_refusal(&news), None);
        assert_eq!(delivery_ask_refusal(&json!({ "human_ask": TOLD, "human_ask_class": "decision", "human_ask_kind": "news", "human_ask_short": "I margini di sei progetti salgono: l'acconto IVA non è più un costo." })), None);
    }

    /// @covers KANBAN-REVIEW-OPTIONS-01
    #[test]
    fn one_refusal_carries_every_reason() {
        let ask = "Ho finito. Va bene? Pubblico? Niente da decidere.";
        let sent = json!({ "human_ask": ask, "human_ask_class": "decision", "human_ask_short": format!("Ho finito la #437 in /srv/copie. {}", "Leggi tutto. ".repeat(6)) });
        let said = delivery_ask_refusal(&sent).unwrap_or_default();
        for reason in ["niente da decidere", "at most 90 characters", "a card or pull request number", "a file path", "asks nothing", "sentences, and it is shown as a title", "human_ask_yes: say what", "human_ask_options: a choice", "human_ask: asks 2 things"] {
            assert!(said.contains(reason), "{reason}: {said}");
        }
        let unknown = json!({ "human_ask": "Unisco?", "human_ask_class": "decision", "human_ask_kind": "maybe", "human_ask_short": "Unisco la #437?" });
        assert_eq!(refused(&unknown).iter().map(|(at, _)| *at).collect::<Vec<_>>(), ["human_ask_kind", "human_ask_short"]);
    }

    /// @covers KANBAN-REVIEW-OPTIONS-01
    #[test]
    fn an_answer_written_in_the_text_is_not_a_button_at_any_door() {
        let asked = "I testi sono pronti.\n\nUnisco? Rispondi unisci.";
        let fields = json!({ "human_ask_short": "Unisco i testi nuovi?", "human_ask_yes": "I testi vanno in linea." });
        let with = |more: Value| Value::Object(fields.as_object().into_iter().chain(more.as_object()).flatten().map(|(k, v)| (k.clone(), v.clone())).collect());
        let delivery = delivery_ask_refusal(&with(json!({ "human_ask": asked, "human_ask_class": "decision" }))).unwrap_or_default();
        assert!(delivery.starts_with("human_ask_options: a choice"), "{delivery}");
        for content in [asked, "I testi sono pronti: rispondi unisci."] {
            let comment = comment_ask_refusal(&with(json!({ "content": content, "forPerson": true }))).unwrap_or_default();
            assert!(comment.starts_with("options: a choice"), "{comment}");
        }
        assert!(comment_ask_refusal(&json!({ "content": asked, "forPerson": true })).is_some_and(|said| said.contains("human_ask_short=\"Unisco?\"")));
        assert_eq!(comment_ask_refusal(&json!({ "content": "Unisco? No, non ancora.\n\nHo corretto i testi.", "forPerson": true, "options": [] })), None, "it asks nothing at its end");
    }

    /// @covers HOLD-31, KANBAN-REVIEW-OPTIONS-01
    #[test]
    fn a_question_asked_before_the_rule_is_read_with_its_refusal() {
        let card = |ask: &str| json!({ "id": "c", "status": "review", "humanAsk": ask, "humanAskClass": "money", "reviewPlace": { "section": "you", "reason": { "key": "board.review.ask.question", "vars": { "question": ask } } } });
        let said = unclear_ask(&card("The copies take 6 GB. Do I delete the old ones?"), 0).expect("refused");
        assert!(said.contains("human_ask_short=\"Do I delete the old ones?\"") && said.contains("human_ask_options"), "{said}");
        assert_eq!(unclear_ask(&card("Do I delete the old copies? They take 6 GB."), 0), None, "it can be read");
        let mut said = card("The copies take 6 GB. Do I delete the old ones?");
        said["humanAskShort"] = json!("Do I delete the old copies?");
        assert_eq!(unclear_ask(&said, 0), None, "its asker said it");
        said["humanAskShort"] = Value::Null;
        said["status"] = json!("done");
        assert_eq!(unclear_ask(&said, 0), None, "it waits for nobody");
    }

    /// @covers KANBAN-REVIEW-OPTIONS-01
    #[test]
    fn a_question_torn_from_its_reasons_is_refused_with_the_one_that_goes_through() {
        let torn = "The copies take 6 GB. Do I delete the old copies tonight?";
        let said = torn_question_refusal(torn, true).expect("refused");
        assert!(said.contains("short=\"Do I delete the old copies tonight?\"") && said.contains("ask again now"), "{said}");
        assert!(!torn_question_refusal(torn, false).expect("refused").contains("short="), "a blocking one has no such field");
        // What the refusal says to send is taken, whatever was asked.
        for asked in [torn, "Merge?", "It is green. Shall I merge it?", "The bar is red."] {
            let said = torn_question_refusal(asked, false).expect("refused");
            let example = said.split("e.g. \"").nth(1).and_then(|rest| rest.split('"').next()).expect("an example");
            assert_eq!(torn_question_refusal(example, true), None, "{example}");
        }
        assert_eq!(torn_question_refusal("Do I delete the old copies tonight? They take 6 GB.", true), None);
    }
}
