//! A question asked inside a card goes out in the card's thread
//! (`server/services/board-ask-routing.ts`). The registry of who is waiting is
//! process memory: [`RoutedAsks`], one per server. After a restart it is empty
//! and the thread says which question is still waiting.

use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex, MutexGuard};

use regex::Regex;
use serde::Serialize;
use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_shared::shared::ask_class::{parse_person_ask_class, AskClass};

use super::text;
mod reread;
pub use reread::{held_by_asker, mark_reply_read, mark_sent, owe_reply, take_for_asker};
use crate::ports::{ReplyTaken, RunPorts};
use crate::pure::board_questions::{parse_question_block, question_block, read_answers_text, CONFIRM_OPTION};
use crate::pure::comment_author::is_agent_author;
use crate::pure::js_text::{collapse_spaces, pattern};
use crate::service::core::has_column;

/// How long the card is held for an owner that stopped coming back.
const OWNER_HEARTBEAT_MS: i64 = 120_000;

const SUPERSEDED_LINE: &str = "La domanda qui sopra non aspetta più una risposta: la sostituisce quella qui sotto.";
const SUPERSEDED_CANCEL: &str = "the question was replaced on the card: nobody was waiting on it any more";
pub const DEAD_QUESTION_LINE: &str =
    "Il blocco qui sopra non aspettava piu' una risposta: questo clic non e' stato consegnato a nessuno e non e' partito niente.";
/// What an asker coming back reads when the board's message got there before it.
const SENT_ALREADY: &str = "(the person's reply already reached you as a message: read it there, it is not repeated here)";
pub const ENDED_LINE: &str = "La domanda qui sopra non aspetta piu' una risposta: chi l'aveva posta non c'e' piu'.";
const ANSWERED_IN_CHAT_LINE: &str = "La domanda qui sopra ha gia' avuto risposta dalla chat."; // allow-italian: line on the card

#[derive(Debug, Clone)]
struct RoutedAsk {
    task_id: String,
    ask_id: String,
    session_key: String,
    project_id: String,
    question_key: String,
    text: String,
    options: Vec<String>,
    /// Every question of the ask, the first included.
    asked: Vec<Asked>,
    is_child: bool,
    asked_at: i64,
    touched_at: i64,
    /// Its turn was closed (`releaseRoutedAsks`): nobody waits for the reply.
    asker_gone: bool,
}

/// One question of an ask: its key, and what its buttons say next to the label they stand for.
#[derive(Debug, Clone)]
struct Asked {
    key: String,
    words: Vec<String>,
    labels: Vec<String>,
}

impl Asked {
    /// Whoever asked reads the label it wrote, not the explanation beside it.
    fn label_of(&self, said: &str) -> String {
        self.words.iter().position(|w| w == said).and_then(|i| self.labels.get(i)).cloned().unwrap_or_else(|| said.to_string())
    }
}

#[derive(Debug, PartialEq)]
pub struct Ask {
    pub key: String,
    pub text: String,
    pub ask_class: Option<AskClass>,
    pub options: Vec<String>,
    /// The same options as the thread prints them: with their explanation, and the recommended one marked.
    pub words: Vec<String>,
    /// Pictures of the question and of its options, as the agent wrote them.
    pub images: Vec<String>,
    /// Which option carries which picture.
    pub option_images: Vec<(String, String)>,
}

/// The class as the card's thread prints it, in the language of the lines around it.
fn class_label(class: AskClass) -> &'static str {
    match class {
        "visual" => "da vedere",
        "money" => "soldi",
        "public" => "pubblico",
        "people" => "persone",
        "irreversible" => "irreversibile",
        "decision" => "decisione",
        other => other,
    }
}

fn filled(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !text::trim(s).is_empty())
}

/// `Label (explanation) (consigliata)`: one line, so the block's layout holds. // allow-italian: the word the thread prints
fn option_words(option: &Value) -> Option<String> {
    static MARK: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i)[{S}]*\((?:consigliat[oa]|recommended)\)[{S}]*$")); // allow-italian: the word agents write
    static FENCE: LazyLock<Regex> = LazyLock::new(|| pattern(r"`{3,}"));
    let label = text::trim(filled(if option.is_string() { option } else { &option["label"] })?);
    let why = option["description"].as_str().map(|d| collapse_spaces(&FENCE.replace_all(d, ""))).unwrap_or_default();
    let (why, recommended) = (text::trim(&why), option["recommended"] == Value::Bool(true));
    if why.is_empty() && !recommended {
        return Some(label.to_string());
    }
    let marked = recommended || MARK.is_match(label);
    let why = if why.is_empty() { String::new() } else { format!(" ({why})") };
    Some(format!("{}{why}{}", MARK.replace(label, ""), if marked { " (consigliata)" } else { "" })) // allow-italian: the word the thread prints
}

/// The first question of an `ask_user_question`.
pub fn normalize_ask(questions: &[Value]) -> Option<Ask> {
    let q = questions.first()?;
    let question = text::trim(q["question"].as_str()?);
    if question.is_empty() {
        return None;
    }
    let named = |v: &Value| v.as_str().filter(|s| !s.is_empty()).map(str::to_string);
    let key = named(&q["key"]).or_else(|| named(&q["header"])).unwrap_or_else(|| "answer".into());
    let choices = q["options"].as_array().map(Vec::as_slice).unwrap_or_default();
    let options = choices.iter().filter_map(|o| filled(if o.is_string() { o } else { &o["label"] })).map(|l| text::trim(l).to_string()).collect();
    let words = choices.iter().filter_map(option_words).collect();
    let option_images: Vec<(String, String)> = choices
        .iter()
        .filter_map(|o| Some((text::trim(o["label"].as_str()?).to_string(), text::trim(filled(&o["image"])?).to_string())))
        .collect();
    let mut images: Vec<String> = Vec::new();
    let of_question = q["images"].as_array().map(Vec::as_slice).unwrap_or_default().iter().filter_map(filled).map(|i| text::trim(i).to_string());
    for image in of_question.chain(option_images.iter().map(|(_, i)| i.clone())) {
        if !images.contains(&image) {
            images.push(image);
        }
    }
    let ask_class = parse_person_ask_class(&q["class"]);
    Some(Ask { key, text: question.to_string(), ask_class, options, words, images, option_images })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Busy {
    pub session_key: String,
    pub asked_at: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutedAskOutcome {
    pub task_id: String,
    pub project_id: String,
    /// The question is in the thread.
    pub shown: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ask_id: Option<String>,
    /// This call opened the question: it wrote the row, or took back the one a
    /// restart left in the thread. The caller owns it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created: Option<bool>,
    /// The card is taken by a question somebody is still polling for.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub busy: Option<Busy>,
}

#[derive(Debug, Serialize)]
pub struct Stale {
    #[serde(rename = "askId")]
    pub ask_id: String,
    pub open: String,
}

#[derive(Debug, Serialize)]
pub struct RoutedAnswer {
    pub delivered: bool,
    /// The answer named another question: not delivered.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stale: Option<Stale>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    pub session_key: String,
    pub is_child: bool,
    pub ask_id: String,
}

/// A question as it stands on a card.
pub struct CardAsk {
    task_id: String,
    project_id: String,
    session_key: String,
    pub ask_id: String,
    /// Nobody has replied on the card.
    waiting: bool,
}

#[derive(Default)]
pub struct RoutedAsks {
    /// One per card, in the order they were opened.
    open: Mutex<Vec<RoutedAsk>>,
    /// Questions answered away from the thread, which keeps no trace of it.
    settled: Mutex<HashSet<String>>,
    /// Questions answered in the thread whose asker has not come for the answer
    /// yet: who asked, and what.
    replied: Mutex<HashMap<String, (String, String)>>,
}

/// The card's row for these questions: its text, its buttons and its pictures.
fn composed(all: &[Ask], is_child: bool) -> (String, Vec<String>, Vec<&String>) {
    let intro = if is_child { "Una sessione di lavoro di questo task chiede:" } else { "Domanda a meta' turno:" };
    let mut images: Vec<&String> = Vec::new();
    all.iter().flat_map(|one| &one.images).for_each(|i| if !images.contains(&i) { images.push(i) });
    let body_of = |one: &Ask, opening: &str| {
        let list: Vec<String> = one
            .option_images
            .iter()
            .map(|(label, image)| format!("{label} = n. {}", images.iter().position(|i| *i == image).map_or(0, |p| p + 1)))
            .collect();
        let pictures = if list.is_empty() { String::new() } else { format!("\n\nImmagini: {}", list.join(", ")) };
        let class = one.ask_class.map(|c| format!("\n\nClasse: {}", class_label(c))).unwrap_or_default();
        format!("{opening}{}{pictures}{class}", one.text)
    };
    // More than one question: a block each, written whole here. One alone keeps the thread's own writer.
    let (content, options) = if all.len() > 1 {
        let opening = format!("{intro} ");
        let blocks: Vec<String> = all.iter().enumerate().map(|(i, one)| question_block(&body_of(one, if i == 0 { &opening } else { "" }), &one.words)).collect();
        (blocks.join("\n\n"), Vec::new())
    } else {
        let content = body_of(&all[0], &format!("{intro}\n\n"));
        // With no answers the writer would leave a plain line, and a card at work would say nobody asks anything.
        let content = if all[0].words.is_empty() && !content.contains("```") { question_block::<&str>(&content, &[]) } else { content };
        (content, all[0].words.clone())
    };
    (content, options, images)
}

/// What the asker reads for the words a person said.
fn answers_for(asked: &[Asked], key: &str, said: &str) -> Value {
    let mut answers = Map::new();
    let each = (asked.len() > 1).then(|| read_answers_text(said, asked.len())).flatten();
    match each {
        Some(each) => asked.iter().zip(each).for_each(|(q, one)| drop(answers.insert(q.key.clone(), q.label_of(&one).into()))),
        None => drop(answers.insert(key.into(), asked.first().map_or_else(|| said.to_string(), |q| q.label_of(said)).into())),
    }
    Value::Object(answers)
}

/// The question as the thread's writer puts it in a row.
fn as_written(content: &str, options: &[String]) -> String {
    let content = text::trim(content);
    if options.is_empty() {
        content.to_string()
    } else {
        question_block(content, options)
    }
}

/// The row asking exactly this, when it is still the last thing said in the
/// card's thread: the same rows the card draws its buttons from. A reply, a
/// closing line or anything said since makes the question a new one.
fn unanswered_row(db: &Connection, task_id: &str, written: &str) -> Option<String> {
    last_said(db, task_id).filter(|(_, author, said)| is_agent_author(author.as_deref()) && reread::without_note(said) == written).map(|(id, ..)| id)
}

/// The last thing said in the thread: its id, who said it, the words.
fn last_said(db: &Connection, task_id: &str) -> Option<(String, Option<String>, String)> {
    let quiet = if has_column(db, "task_comments", "quiet") { "AND COALESCE(quiet, 0) = 0" } else { "" };
    let sql = format!(
        "SELECT id, author, content FROM task_comments WHERE task_id = ? AND COALESCE(kind, 'comment') NOT IN ('status', 'service') {quiet} \
         ORDER BY created_at DESC, rowid DESC LIMIT 1"
    );
    db.query_row(&sql, [task_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, String>(2)?)))
        .optional()
        .map_err(|e| eprintln!("[tasks] open question in the thread: {e}"))
        .ok()
        .flatten()
}

/// `again` writes the row even when the same words were written a moment ago.
#[allow(clippy::too_many_arguments)]
fn comment(ports: &dyn RunPorts, task_id: &str, project_id: &str, content: &str, options: &[String], media: &[String], session_key: &str, again: bool) -> Option<String> {
    let mut args = Map::new();
    args.insert("taskId".into(), task_id.into());
    args.insert("projectId".into(), project_id.into());
    args.insert("content".into(), content.into());
    args.insert("options".into(), json!(options));
    if !media.is_empty() {
        args.insert("media".into(), json!(media));
    }
    args.insert("sessionKey".into(), session_key.into());
    if again {
        args.insert("again".into(), true.into());
    }
    ports.ask_comment(Value::Object(args)).filter(|id| !id.is_empty())
}

impl RoutedAsks {
    fn lock(&self) -> MutexGuard<'_, Vec<RoutedAsk>> {
        self.open.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn take(&self, matches: impl Fn(&RoutedAsk) -> bool) -> Option<RoutedAsk> {
        let mut open = self.lock();
        let at = open.iter().position(matches)?;
        Some(open.remove(at))
    }

    fn of(&self, task_id: &str) -> Option<RoutedAsk> {
        self.lock().iter().find(|r| r.task_id == task_id).cloned()
    }

    /// The question goes out in the thread of the session's card; `None` when
    /// the session has no card. One question per card.
    pub fn route(&self, db: &Connection, ports: &dyn RunPorts, session_key: &str, questions: &[Value]) -> Option<RoutedAskOutcome> {
        let owner = ports.board_task_for_session(db, session_key)?;
        let all: Vec<Ask> = questions.iter().filter_map(|one| normalize_ask(std::slice::from_ref(one))).collect();
        let first = all.first()?;
        // One rendez-vous, so one row and one identity, however many questions it holds.
        let (key, said) = (first.key.clone(), all.iter().map(|one| one.text.as_str()).collect::<Vec<_>>().join("\n"));
        let now = ports.now_ms();
        let outcome = |shown: bool, ask_id: Option<String>, created: Option<bool>, busy: Option<Busy>| RoutedAskOutcome {
            task_id: owner.task_id.clone(),
            project_id: owner.project_id.clone(),
            shown,
            ask_id,
            created,
            busy,
        };
        if let Some(open) = self.of(&owner.task_id) {
            // The same question again: this leg is the heartbeat.
            if open.session_key == session_key && open.question_key == key && open.text == said {
                self.lock().iter_mut().filter(|r| r.task_id == owner.task_id).for_each(|r| r.touched_at = now);
                return Some(outcome(true, Some(open.ask_id), Some(false), None));
            }
            if now - open.touched_at < OWNER_HEARTBEAT_MS && ports.has_pending_ask(&open.session_key) {
                return Some(outcome(false, None, None, Some(Busy { session_key: open.session_key, asked_at: open.asked_at })));
            }
            comment(ports, &owner.task_id, &owner.project_id, SUPERSEDED_LINE, &[], &[], &open.session_key, false);
            self.take(|r| r.task_id == owner.task_id);
            // Not on the same session: the rendez-vous is keyed by session.
            if open.session_key != session_key {
                ports.cancel_ask(&open.session_key, SUPERSEDED_CANCEL);
            }
        }
        // A reply still held for this very question: it goes out before anything is written again, however long it took.
        let held = {
            let replied = self.replied.lock().unwrap_or_else(|p| p.into_inner());
            replied.iter().find(|(_, (asker, asked))| asker == session_key && *asked == said).map(|(id, _)| id.clone())
        };
        if let Some(ask_id) = held {
            if ports.holds_answer(session_key) {
                return Some(outcome(true, Some(ask_id), Some(true), None));
            }
            // Expired before anyone collected it: the thread still has it.
            self.replied.lock().unwrap_or_else(|p| p.into_inner()).remove(&ask_id);
        }
        let (content, options, images) = composed(&all, owner.is_child);
        let media: Vec<String> = images.iter().map(|i| ports.ask_image_path(i)).collect();
        let asked: Vec<Asked> = all
            .iter()
            .enumerate()
            .map(|(i, one)| Asked {
                // Two questions with no key of their own share the default one: the text tells them apart.
                key: if all[..i].iter().any(|other| other.key == one.key) { one.text.clone() } else { one.key.clone() },
                words: one.words.clone(),
                labels: one.options.clone(),
            })
            .collect();
        let written = as_written(&content, &options);
        let settled = |id: &str| self.settled.lock().unwrap_or_else(|p| p.into_inner()).contains(id);
        let unanswered = unanswered_row(db, &owner.task_id, &written);
        let left = unanswered.clone().filter(|id| !settled(id) && !reread::was_read(db, id));
        // A row its asker was already answered on is left behind: this one is written anew.
        let mut again = unanswered.is_some_and(|id| left.is_none() && reread::was_read(db, &id));
        // A person spoke after this question and no reply is held for its asker here: a restart lost it, or it was given away.
        let past = left.is_none().then(|| reread::replied_row(db, &owner.task_id, &written)).flatten();
        // A choice that will never be handed over: named on the question asked again.
        let mut unsent = None;
        if let Some(past) = past.filter(|p| !self.replied.lock().unwrap_or_else(|l| l.into_inner()).contains_key(&p.ask_id)) {
            // A reply read back never confirms anything: what sends, spends or publishes is asked again.
            let risky = all.iter().any(|one| {
                one.options.iter().any(|o| text::trim(o).to_lowercase() == CONFIRM_OPTION) || matches!(one.ask_class, Some("money" | "public" | "irreversible"))
            });
            // One delivery per reply, whichever road takes it.
            let words = past.reply.filter(|_| !settled(&past.ask_id)).and_then(|r| {
                if !r.clean && !risky && !reread::sent_as_message(db, &r.id) {
                    return None;
                }
                match ports.take_reply(&r.id) {
                    ReplyTaken::SentAsMessage => Some(SENT_ALREADY.to_string()),
                    // Taken so the queued message does not leave either, and not handed over.
                    ReplyTaken::Fresh if risky => {
                        unsent = Some(r.words);
                        None
                    }
                    ReplyTaken::Fresh => Some(r.words),
                    ReplyTaken::Before => None,
                }
            });
            if let Some(words) = words {
                self.replied.lock().unwrap_or_else(|p| p.into_inner()).insert(past.ask_id.clone(), (session_key.to_string(), said.clone()));
                // Buffered for the leg that is about to wait: no question stays open, so a press finds none.
                if ports.ask_deliver(session_key, answers_for(&asked, &key, &words)).unwrap_or(false) {
                    return Some(outcome(true, Some(past.ask_id), Some(true), None));
                }
                self.replied.lock().unwrap_or_else(|p| p.into_inner()).remove(&past.ask_id);
            }
            again = true;
        }
        let content = match unsent {
            Some(choice) => format!("{content}\n\n{}", reread::unsent_note(db, &choice)),
            None => content,
        };
        let Some(ask_id) = left.or_else(|| comment(ports, &owner.task_id, &owner.project_id, &content, &options, &media, session_key, again)) else {
            return Some(outcome(false, None, None, None));
        };
        let mut open = self.lock();
        open.retain(|r| r.task_id != owner.task_id);
        open.push(RoutedAsk {
            task_id: owner.task_id.clone(),
            ask_id: ask_id.clone(),
            session_key: session_key.into(),
            project_id: owner.project_id.clone(),
            question_key: key,
            text: said,
            options: first.options.clone(),
            asked,
            is_child: owner.is_child,
            asked_at: now,
            touched_at: now,
            asker_gone: false,
        });
        drop(open);
        Some(outcome(true, Some(ask_id), Some(true), None))
    }

    pub fn pending(&self, task_id: &str) -> Option<Pending> {
        self.of(task_id).map(|r| Pending { session_key: r.session_key, is_child: r.is_child, ask_id: r.ask_id })
    }

    /// The open question offers the confirm word: a send confirmation.
    pub fn is_confirmation(&self, task_id: &str) -> bool {
        self.of(task_id).is_some_and(|r| r.options.iter().any(|o| o == "Conferma"))
    }

    /// A person answered in the thread. The yes belongs to the question read.
    pub fn answer(&self, ports: &dyn RunPorts, task_id: &str, answer: &str, ask_id: Option<&str>) -> RoutedAnswer {
        let nothing = RoutedAnswer { delivered: false, stale: None };
        let Some(open) = self.of(task_id) else { return nothing };
        // Nobody waits any more: the reply is an ordinary comment, which reaches the card.
        if open.asker_gone {
            self.take(|r| r.task_id == task_id);
            return nothing;
        }
        let named = text::trim(ask_id.unwrap_or(""));
        if !named.is_empty() && named != open.ask_id {
            return RoutedAnswer { delivered: false, stale: Some(Stale { ask_id: named.into(), open: open.ask_id }) };
        }
        self.take(|r| r.task_id == task_id);
        let body = text::trim(answer);
        if body.is_empty() {
            return nothing;
        }
        self.replied.lock().unwrap_or_else(|p| p.into_inner()).insert(open.ask_id.clone(), (open.session_key.clone(), open.text.clone()));
        let answers = answers_for(&open.asked, &open.question_key, body);
        RoutedAnswer { delivered: ports.ask_deliver(&open.session_key, answers).unwrap_or(false), stale: None }
    }

    /// The card row of the questions a chat just answered, if the session has a card.
    pub fn asked_on_card(&self, db: &Connection, ports: &dyn RunPorts, session_key: &str, questions: &[Value]) -> Option<CardAsk> {
        let owner = ports.board_task_for_session(db, session_key)?;
        let all: Vec<Ask> = questions.iter().filter_map(|one| normalize_ask(std::slice::from_ref(one))).collect();
        all.first()?;
        let (content, options, _) = composed(&all, owner.is_child);
        let (ask_id, waiting) = reread::asking_row(db, &owner.task_id, &as_written(&content, &options))?;
        Some(CardAsk { task_id: owner.task_id, project_id: owner.project_id, session_key: session_key.into(), ask_id, waiting })
    }

    /// The chat answered a question the card was still waiting on: the card says so and stops asking.
    pub fn say_answered_in_chat(&self, ports: &dyn RunPorts, card: &CardAsk) {
        if !card.waiting {
            return;
        }
        // Out of memory first, so the asker's return does not write the line a second time.
        self.clear(&card.ask_id);
        comment(ports, &card.task_id, &card.project_id, ANSWERED_IN_CHAT_LINE, &[], &[], &card.session_key, false);
    }

    /// `releaseRoutedAsks`: the session's turn is being closed with its question
    /// unanswered. The thread keeps the question and its buttons; a send
    /// confirmation is dropped, being answered from its register row.
    pub fn release(&self, session_key: &str) {
        let mut open = self.lock();
        open.retain_mut(|r| {
            if r.session_key != session_key {
                return true;
            }
            r.asker_gone = true;
            !r.options.iter().any(|o| o == "Conferma")
        });
    }

    /// My question is over: drop it, writing nothing.
    pub fn clear(&self, ask_id: &str) {
        if !ask_id.is_empty() {
            self.lock().retain(|r| r.ask_id != ask_id);
            self.settled.lock().unwrap_or_else(|p| p.into_inner()).insert(ask_id.into());
        }
    }

    /// The asker holds its answer. One given in the chat leaves no trace in the thread: a line says so.
    /// A reply pressed on the card between two legs is there to read, and the next leg had only opened
    /// its question again.
    /// True when the answer is the one given on the card.
    pub fn answered(&self, ports: &dyn RunPorts, ask_id: &str) -> bool {
        let on_card = self.replied.lock().unwrap_or_else(|p| p.into_inner()).remove(ask_id).is_some();
        if !on_card {
            self.close(ports, Some(ask_id), ANSWERED_IN_CHAT_LINE);
        }
        self.clear(ask_id);
        on_card
    }

    /// The person answered in the chat a question whose asker is gone: a restart cut its turn, or
    /// its turn was closed. No leg comes back for the answer, so [`Self::answered`] never runs,
    /// and the thread still offers the buttons: a press there would be a second answer.
    ///
    /// The row is found by the question and not by its whole text: the server that wrote it may
    /// be an older one, with other words around it. `false`: the card waits on something else.
    pub fn answered_without_asker(&self, db: &Connection, ports: &dyn RunPorts, session_key: &str, questions: &[Value]) -> bool {
        let Some(owner) = ports.board_task_for_session(db, session_key) else { return false };
        let asked: Vec<String> = questions.iter().filter_map(|one| normalize_ask(std::slice::from_ref(one))).map(|one| collapse_spaces(&one.text)).collect();
        let Some((ask_id, author, said)) = last_said(db, &owner.task_id) else { return false };
        let words = collapse_spaces(&said);
        let same = !asked.is_empty() && asked.iter().all(|text| words.contains(text.as_str()));
        if !same || !is_agent_author(author.as_deref()) || parse_question_block(&said).is_none() {
            return false;
        }
        self.take(|r| r.ask_id == ask_id);
        self.clear(&ask_id);
        comment(ports, &owner.task_id, &owner.project_id, ANSWERED_IN_CHAT_LINE, &[], &[], session_key, false);
        true
    }

    /// My question is over and nobody answered it in the thread: say so there.
    pub fn close(&self, ports: &dyn RunPorts, ask_id: Option<&str>, line: &str) -> bool {
        let Some(ask_id) = ask_id.filter(|a| !a.is_empty()) else { return false };
        // Left open on purpose ([`Self::release`]): its cancelled leg ends nothing.
        if self.lock().iter().any(|r| r.ask_id == ask_id && r.asker_gone) {
            return false;
        }
        let Some(open) = self.take(|r| r.ask_id == ask_id) else { return false };
        comment(ports, &open.task_id, &open.project_id, line, &[], &[], &open.session_key, false);
        true
    }
}

#[cfg(test)]
mod tests;
