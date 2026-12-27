//! One pass of `server/close-state/service.ts` over every open chat.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Mutex, MutexGuard, PoisonError};

use serde::Serialize;
use serde_json::Value;
use topics_server_attention::api::{read_external_waits, topic_subject, AttentionStore, ExternalWaits, EXTERNAL_WAIT_KINDS};
use topics_server_chat::external::finished_session_archive::parse_phrases;
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::{self, Connection};
use topics_server_prompt::service::PromptService;
use topics_server_providers::registry::Registry;
use topics_server_shared::services::app_settings::get_app_settings;
use topics_server_shared::services::lifecycle_hooks::LifecycleHooks;

use super::facts::{self, Card, External, OpenTopic};
use super::reader::{self, Tail};
use super::verdict::{at_ms, verdict, Declaration, Fact, Facts, Text, Wait};
use super::phrase;
use crate::App;

/// A hook has a minute to answer: before twice that, "not on record" only means "not yet".
const FOLLOW_UP_GRACE_MS: i64 = 120_000;

#[derive(Clone, Debug, PartialEq, Serialize)]
pub(super) struct Offer {
    #[serde(rename = "topicId")]
    pub topic_id: String,
    name: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub(super) struct CloseState {
    pub phase: &'static str,
    pub waits: Vec<Wait>,
    pub handoff: Option<Offer>,
    #[serde(rename = "followUp", skip_serializing_if = "Option::is_none")]
    pub follow_up: Option<&'static str>,
}

#[derive(Default)]
pub(super) struct Memory {
    /// The tail of each chat, and whether it was read while the chat was working.
    pub tails: HashMap<String, (Tail, bool)>,
    phrases: Vec<String>,
    /// Phase and waits of every chat, board chats too.
    pub verdicts: HashMap<String, (&'static str, Vec<Wait>)>,
    pub archivable: HashSet<String>,
    pub published: BTreeMap<String, CloseState>,
    pub started: bool,
}

/// What the running server knows of a chat and no table says.
#[derive(Default)]
struct Live {
    working: HashSet<String>,
    asking: HashMap<String, String>,
    external: Vec<External>,
}

pub(super) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The words that say "it can be closed" here. `off` stops the automatic
/// archive, not the reading of what a chat says.
fn phrases_of(db: &Connection) -> Vec<String> {
    let own = match get_app_settings(db).finished_session_phrases {
        Some(raw) if !raw.trim().eq_ignore_ascii_case("off") => parse_phrases(Some(&raw)),
        _ => Vec::new(),
    };
    if own.is_empty() {
        phrase::DEFAULT_PHRASES.iter().map(|p| p.to_string()).collect()
    } else {
        own
    }
}

fn live_facts(app: &App, db: &Connection, topics: &[OpenTopic]) -> Live {
    let mut live = Live::default();
    let prompt = app.services.find::<PromptService>();
    let ceiling = crate::wire::turn_ceiling::door(app).and_then(|door| door.ceiling().cloned());
    let attention = app.services.find::<Mutex<AttentionStore>>();
    let waits = app.services.find::<Mutex<ExternalWaits>>();
    let read = waits.is_none().then(|| read_external_waits(db, now_ms(), &|_| false));
    for topic in topics {
        let session = topic.session_key.as_str();
        let mut working = prompt.as_ref().is_some_and(|p| p.streams().is_streaming(session).is_some())
            || ceiling.as_ref().is_some_and(|c| c.is_queued(session));
        if let Some(store) = &attention {
            let row = lock(store).get_attention(&topic_subject(&topic.id));
            let tasks: Vec<&Value> = match &row["background"] {
                Value::Array(list) => list.iter().collect(),
                Value::Object(map) => map.values().collect(),
                _ => Vec::new(),
            };
            working |= tasks.iter().any(|t| t["recurring"] != true && !EXTERNAL_WAIT_KINDS.contains(&t["kind"].as_str().unwrap_or("")));
            if row["state"] == "needs-you" {
                live.asking.insert(topic.id.clone(), row["detail"].as_str().unwrap_or("").to_string());
            }
        }
        if working {
            live.working.insert(topic.id.clone());
        }
        let tasks = match (&waits, &read) {
            (Some(waits), _) => Some(lock(waits).of(session)),
            (None, Some(read)) => read.get(session).cloned(),
            (None, None) => None,
        };
        for (id, task) in tasks.into_iter().flatten() {
            let text = |key: &str| task[key].as_str().unwrap_or("").to_string();
            live.external.push(External { session_key: session.to_string(), id, kind: text("kind"), label: text("label") });
        }
    }
    live
}

/// Is the end-of-work turn something this chat's `turn-end` hooks will tell?
/// `None`: no hook runs on its turns. `Some(false)`: hooks, none declared so.
/// The route runs them on the native runtime alone and never continues a sub-agent's chat.
fn hooked(app: &App, topic: &OpenTopic) -> Option<bool> {
    let hooks = app.services.find::<LifecycleHooks>().filter(|h| h.declares("turn-end"))?;
    let provider = topic.provider.clone().or_else(|| app.services.find::<Registry>().and_then(|r| r.default_name()));
    let runs = topic.made_by.as_deref() != Some("subagent") && provider.as_deref() == Some("topics");
    runs.then(|| hooks.declares_end_of_work())
}

/// The one other chat that already follows everything `waits` names.
fn offer_of(
    topic_id: &str,
    waits: &[Wait],
    followers: &HashMap<String, HashSet<String>>,
    cards: &HashMap<&str, &Card>,
    topics: &HashMap<&str, &OpenTopic>,
    tails: &HashMap<String, (Tail, bool)>,
) -> Option<Offer> {
    if waits.is_empty() || waits.iter().any(|w| w.kind != "pr" && w.kind != "card") {
        return None;
    }
    let mut candidates: Option<Vec<&str>> = None;
    for wait in waits {
        let opener = wait.task_id.as_deref().and_then(|id| cards.get(id)).and_then(|c| c.opener.as_deref());
        let fits: Vec<&str> = followers
            .get(&wait.key)
            .into_iter()
            .flatten()
            .map(String::as_str)
            .filter(|id| *id != topic_id && opener.is_none_or(|o| o == topic_id || o == *id))
            .collect();
        let left: Vec<&str> = match candidates {
            None => fits,
            Some(list) => list.into_iter().filter(|id| fits.contains(id)).collect(),
        };
        if left.is_empty() {
            return None;
        }
        candidates = Some(left);
    }
    let last_at = |id: &str| tails.get(id).map_or("", |(t, _)| t.last_at.as_str());
    let best = candidates?.into_iter().min_by(|a, b| last_at(b).cmp(last_at(a)).then_with(|| a.cmp(b)))?;
    topics.get(best).map(|t| Offer { topic_id: t.id.clone(), name: t.name.clone() })
}

/// Reads, leaves the verdicts in `memory` and returns what the windows are told.
pub(super) fn pass(app: &App, db: &Connection, memory: &mut Memory, now: i64) -> rusqlite::Result<BTreeMap<String, CloseState>> {
    let phrases = phrases_of(db);
    if phrases != memory.phrases {
        memory.tails.clear();
        memory.phrases = phrases.clone();
    }
    let list = facts::open_topics(db)?;
    let topics: HashMap<&str, &OpenTopic> = list.iter().map(|t| (t.id.as_str(), t)).collect();
    memory.tails.retain(|id, _| topics.contains_key(id.as_str()));
    let live = live_facts(app, db, &list);
    let cards = facts::open_cards(db)?;
    let card_index: HashMap<&str, &Card> = cards.iter().map(|c| (c.id.as_str(), c)).collect();
    let mut pending = facts::pending(db, &list, &cards, &live.external, &iso_time(now))?;
    let declarations = facts::declarations(db)?;

    let mut inputs: Vec<(&OpenTopic, Tail, Option<&Declaration>, Vec<Wait>)> = Vec::new();
    for topic in &list {
        let working = live.working.contains(&topic.id);
        let stale = memory.tails.get(&topic.id).is_none_or(|(tail, while_working)| {
            tail.unsettled || working || *while_working || tail.last_order != topic.last_order
        });
        if stale {
            memory.tails.insert(topic.id.clone(), (reader::read_tail(db, &topic.session_key, &phrases)?, working));
        }
        let Some((tail, _)) = memory.tails.get(&topic.id).filter(|(t, _)| !t.empty) else { continue };
        let text_waits = facts::text_waits(db, &topic.session_key, &tail.phrase)?;
        inputs.push((topic, tail.clone(), declarations.get(&topic.id), text_waits));
    }
    let named = inputs.iter().flat_map(|(_, _, declaration, text)| text.iter().chain(declaration.iter().flat_map(|d| &d.waits)));
    let settled = facts::settled(db, named, &cards)?;

    let mut verdicts = HashMap::new();
    let mut archivable = HashSet::new();
    let mut unfollowed = HashSet::new();
    let mut followers: HashMap<String, HashSet<String>> = HashMap::new();
    for (topic, tail, declaration, text_waits) in &inputs {
        let declaration = *declaration;
        let mut waiting = pending.remove(&topic.id).unwrap_or_default();
        if let Some(asked) = live.asking.get(&topic.id) {
            waiting.push(Fact { wait: Wait::new("question:on-screen".to_string(), "question", asked.clone()), parked: false });
        }
        let stands = declaration.is_some_and(|d| tail.broken_at.as_deref().is_none_or(|at| at <= d.declared_at.as_str()));
        let wrote_since = match declaration {
            Some(d) => reader::person_wrote_after(db, &topic.session_key, &d.declared_at)?,
            None => false,
        };
        let found = verdict(&Facts {
            working: live.working.contains(&topic.id),
            declaration,
            declaration_stands: stands,
            person_wrote_since: wrote_since,
            text: Text { verdict: tail.phrase.verdict, stands: tail.stands, asks: tail.asks, questions: tail.questions, waits: text_waits.clone() },
            unanswered: tail.unanswered,
            cut_short: tail.cut_short,
            pending: &waiting,
            settled: &settled,
            now,
        });
        let declared = declaration.filter(|d| d.closable && stands);
        let ended = found.explicit && found.phase == "closable";
        let hook = if ended { hooked(app, topic) } else { None };
        let mut followed_up = hook.is_none();
        if hook == Some(true) {
            followed_up = reader::follow_up_done(db, &topic.session_key, declared.map(|d| d.declared_at.as_str()), &phrases)?;
            let in_grace = at_ms(&tail.last_at).is_some_and(|at| at + FOLLOW_UP_GRACE_MS > now);
            if !followed_up && !in_grace {
                unfollowed.insert(topic.id.clone());
            }
        }
        if ended && (declared.is_some() || tail.phrase_is_last) && followed_up {
            archivable.insert(topic.id.clone());
        }
        if topic.made_by.is_none() {
            for wait in &found.waits {
                followers.entry(wait.key.clone()).or_default().insert(topic.id.clone());
            }
        }
        verdicts.insert(topic.id.clone(), (found.phase, found.waits));
    }

    // The board closes the chat of a card still open.
    let board_chats = facts::chats_of_cards(&cards);
    let states = verdicts
        .iter()
        .filter(|(id, _)| !board_chats.contains_key(id.as_str()))
        .map(|(id, (phase, waits))| {
            let handoff = (*phase == "waiting").then(|| offer_of(id, waits, &followers, &card_index, &topics, &memory.tails)).flatten();
            let follow_up = unfollowed.contains(id).then_some("missing");
            (id.clone(), CloseState { phase, waits: waits.clone(), handoff, follow_up })
        })
        .collect();
    memory.verdicts = verdicts;
    memory.archivable = archivable;
    Ok(states)
}
