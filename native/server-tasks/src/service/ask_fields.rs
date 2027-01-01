//! THE RULE FOR A QUESTION TO A PERSON (`tasks/ask-fields.ts`). Beside the question the asker says it in one sentence,
//! what a yes does, what kind of thing is asked, the answers of a choice and which questions go with it. What is
//! missing or unreadable is refused, saying how to rewrite it, and none of it is read out of the long text. Kept on the
//! row (`tasks.human_ask_fields`) with the question they belong to: a rewritten question drops them.

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{params, Connection, OptionalExtension};
use topics_server_shared::shared::ask_forms::form_refusal;
use topics_server_shared::shared::workflow::{ask_needs_person, is_approval_only};

use crate::pure::board_questions::{parse_question_block, pending_question_comment, question_asks_human, ThreadRow};
use crate::pure::js_text;
use crate::service::thread_text::BoardWords;

pub const ASK_KINDS: [&str; 6] = ["choice", "open", "password", "phone", "hands", "news"];
const MIN_ASK_OPTIONS: usize = 2;
const MAX_ASK_OPTIONS: usize = 6;
/// Lengths are UTF-16 units, as `String.length` counts them.
const MAX_ASK_OPTION_CHARS: usize = 200;
pub const MAX_ASK_SHORT_CHARS: usize = 90;
pub const MAX_ASK_YES_CHARS: usize = 140;
const MAX_ASK_TOPIC_CHARS: usize = 60;

fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Why a sentence for a person cannot be taken, or none.
pub fn sentence_refusal(value: &Value, max: usize) -> Option<String> {
    let text = value.as_str().filter(|v| !js_text::trim(v).is_empty() && !v.contains('\n'));
    let Some(text) = text.map(js_text::trim) else { return Some("one sentence on one line, not empty".into()) };
    if units(text) > max {
        return Some(format!("at most {max} characters, got {}: the detail stays in the long text", units(text)));
    }
    form_refusal(text)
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

/// What is wrong with the fields of one question. `required`: it is a person's, so what its kind needs must be there.
fn field_errors(sent: &Sent, required: bool) -> Vec<(&'static str, String)> {
    if !sent.kind.is_null() && !sent.kind.as_str().is_some_and(|k| ASK_KINDS.contains(&k)) {
        return vec![("human_ask_kind", format!("expected one of: {}", ASK_KINDS.join(", ")))];
    }
    let kind = sent.kind.as_str().unwrap_or("choice");
    let choice = kind == "choice";
    let mut errors = Vec::new();
    let mut refuse = |field: &'static str, reason: Option<String>| {
        if let Some(reason) = reason {
            errors.push((field, reason));
        }
    };
    if !sent.short.is_null() {
        refuse("human_ask_short", sentence_refusal(&sent.short, MAX_ASK_SHORT_CHARS));
    } else if required {
        refuse("human_ask_short", Some(format!("a question for a person comes in one sentence of at most {MAX_ASK_SHORT_CHARS} characters, e.g. human_ask_short=\"Unisco la modifica dei colori?\".")));
    }
    if !sent.yes.is_null() {
        refuse("human_ask_yes", if choice { sentence_refusal(&sent.yes, MAX_ASK_YES_CHARS) } else { Some("read only with human_ask_kind=\"choice\": leave it out".into()) });
    } else if required && choice {
        refuse("human_ask_yes", Some(format!("say what a yes does, in one sentence of at most {MAX_ASK_YES_CHARS} characters, e.g. human_ask_yes=\"La modifica entra e arriva a tutti col prossimo aggiornamento.\".")));
    }
    if !sent.options.is_null() {
        refuse("human_ask_options", options_refusal(&sent.options, kind));
    } else if required && choice {
        refuse("human_ask_options", Some(format!("a choice comes with its answers: human_ask_options=[\"<your pick> (recommended)\", \"<the other answer>\"] ({MIN_ASK_OPTIONS} to {MAX_ASK_OPTIONS}, one line each; \" (consigliata)\" in Italian). Not a choice? Say what it is with human_ask_kind=\"open\" (free words), \"password\", \"phone\", \"hands\" or \"news\" (nothing to decide).")));
    }
    if !sent.topic.is_null() {
        let fits = sent.topic.as_str().is_some_and(|t| !js_text::trim(t).is_empty() && !t.contains('\n') && units(t) <= MAX_ASK_TOPIC_CHARS);
        refuse("human_ask_topic", (!fits).then(|| format!("a short key on one line, at most {MAX_ASK_TOPIC_CHARS} characters")));
    }
    errors
}

fn alone() -> Vec<(&'static str, String)> {
    vec![("human_ask", "these fields say a question: send `human_ask` in the same call".into())]
}

/// An agent's `human_ask` and its fields.
fn delivery_errors(ask: &Value, ask_class: &Value, sent: &Sent) -> Vec<(&'static str, String)> {
    let Some(ask) = ask.as_str().filter(|a| !js_text::trim(a).is_empty()) else {
        return if sent.any() { alone() } else { Vec::new() };
    };
    // The server's own reading of whose question it is: a technical one goes back to an agent, not to a person.
    field_errors(sent, ask_needs_person(&BoardWords, ask, ask_class.as_str()))
}

fn error_text(errors: &[(&str, String)]) -> String {
    errors.iter().map(|(field, reason)| format!("{field}: {reason}")).collect::<Vec<_>>().join(" ")
}

/// `askPatchErrors`: the errors of a PATCH, as `[{field, reason}]`. A person writing on the board is asking themselves
/// or an agent: only an agent's question must be whole.
pub fn ask_patch_errors(agent: bool, patch: &Value) -> Value {
    let get = |key: &str| patch.get(key).cloned().unwrap_or(Value::Null);
    let sent = Sent { options: get("humanAskOptions"), short: get("humanAskShort"), yes: get("humanAskYes"), kind: get("humanAskKind"), topic: get("humanAskTopic") };
    let ask = get("humanAsk");
    let errors = if agent {
        delivery_errors(&ask, &get("humanAskClass"), &sent)
    } else if sent.any() && ask.as_str().is_none_or(str::is_empty) {
        alone()
    } else {
        field_errors(&sent, false)
    };
    json!(errors.into_iter().map(|(field, reason)| json!({ "field": field, "reason": reason })).collect::<Vec<_>>())
}

/// Why a delivery's question cannot be taken, before any check runs.
pub fn delivery_ask_refusal(body: &Value) -> Option<String> {
    let errors = delivery_errors(&said(body, "human_ask", "humanAsk"), &said(body, "human_ask_class", "humanAskClass"), &sent_from_body(body));
    (!errors.is_empty()).then(|| error_text(&errors))
}

/// A comment's last words are a question: punctuation and markdown that close it aside.
fn ends_asking(content: &str) -> bool {
    content.trim_end_matches(|c: char| js_text::is_space(c) || "\"'»”)]*_`".contains(c)).ends_with('?')
}

/// Is this comment a question for a person? One they must read that ends by asking, or one whose options a person has
/// to choose between.
fn comment_asks_person(content: &Value, for_person: &Value, options: &Value) -> bool {
    let Some(content) = content.as_str() else { return false };
    if let Some(list) = listed(options) {
        let words: Vec<String> = list.iter().filter_map(Value::as_str).map(str::to_string).collect();
        return question_asks_human(Some(&words)) && !is_approval_only(&BoardWords, Some(content), &words);
    }
    for_person == &Value::Bool(true) && ends_asking(js_text::trim(content))
}

/// Why an agent's comment cannot be taken: a question for a person carries the same fields as a delivery's.
pub fn comment_ask_refusal(body: &Value) -> Option<String> {
    let sent = sent_from_body(body);
    let get = |key: &str| body.get(key).cloned().unwrap_or(Value::Null);
    if !comment_asks_person(&get("content"), &get("forPerson"), &sent.options) {
        return None;
    }
    let errors = field_errors(&sent, true);
    (!errors.is_empty()).then(|| error_text(&errors).replace("human_ask_options", "options"))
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

/// Keeps on the card how a comment's question is said, under the question itself. A card whose delivery asks something
/// else keeps its own.
pub fn store_comment_ask(db: &Connection, task_id: &str, body: &Value, by: &str) -> topics_server_core::rusqlite::Result<()> {
    let sent = sent_from_body(body);
    let get = |key: &str| body.get(key).cloned().unwrap_or(Value::Null);
    if sent.short.is_null() || !comment_asks_person(&get("content"), &get("forPerson"), &sent.options) {
        return Ok(());
    }
    let ask = js_text::trim(body.get("content").and_then(Value::as_str).unwrap_or_default());
    db.execute("UPDATE tasks SET human_ask_fields = ? WHERE id = ? AND (human_ask IS NULL OR human_ask = ?)", params![encode(Some(ask), &sent, Some(by)), task_id, ask])?;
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
    let errors = field_errors(&merged, true);
    if !errors.is_empty() {
        return Ok(json!({ "ok": false, "status": 400, "code": "ask_incomplete", "error": error_text(&errors) }));
    }
    db.execute("UPDATE tasks SET human_ask_fields = ? WHERE id = ?", params![encode(Some(&ask), &merged, Some(by)), task_id])?;
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
