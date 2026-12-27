//! A card that reaches review with a question for the person gets a Discord
//! thread in its project's channel. Off until it is configured:
//! `TOPICS_REVIEW_THREAD_CHANNELS` (JSON, project id, name or slug to channel
//! id), `TOPICS_REVIEW_THREAD_COMMAND` (the bridge command, split on spaces),
//! `TOPICS_REVIEW_THREAD_OWNER` and `TOPICS_REVIEW_THREAD_CARD_URL` (with `{id}`).
//!
//! The card follows the topic of the thread, never the channel's.

use std::collections::{HashMap, HashSet};
use std::process::Stdio;
use std::sync::{LazyLock, Mutex, MutexGuard};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use topics_server_core::rusqlite::{params, Connection, OptionalExtension};
use topics_server_core::{js, Db};

use super::text::{group, is_match, is_space, js_regexes, slice, squeeze, trim, units};
use crate::ports::evidence::{AskClasses, CardThread, ChannelBridge, PortResult};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewThreadConfig {
    pub channels: HashMap<String, String>,
    pub command: Vec<String>,
    pub owner_id: String,
    pub card_url: String,
}

/// `env` answers a variable by name.
pub fn read_review_thread_config(env: impl Fn(&str) -> Option<String>) -> ReviewThreadConfig {
    let get = |name: &str| trim(&env(name).unwrap_or_default()).to_owned();
    let entries: Vec<(String, Value)> = match serde_json::from_str(&env("TOPICS_REVIEW_THREAD_CHANNELS").unwrap_or_default()) {
        Ok(Value::Object(map)) => map.into_iter().collect(),
        Ok(Value::Array(items)) => items.into_iter().enumerate().map(|(i, v)| (i.to_string(), v)).collect(),
        _ => Vec::new(),
    };
    ReviewThreadConfig {
        channels: entries
            .iter()
            .filter_map(|(key, value)| Some((key.to_lowercase(), trim(value.as_str()?).to_owned())))
            .filter(|(_, channel)| !channel.is_empty())
            .collect(),
        command: get("TOPICS_REVIEW_THREAD_COMMAND").split(is_space).filter(|w| !w.is_empty()).map(str::to_owned).collect(),
        owner_id: get("TOPICS_REVIEW_THREAD_OWNER"),
        card_url: get("TOPICS_REVIEW_THREAD_CARD_URL"),
    }
}

/// A hung bridge must not keep the card in flight forever.
const BRIDGE_TIMEOUT: Duration = Duration::from_secs(60);

pub(crate) async fn run_bridge(argv: Vec<String>) -> PortResult<Option<i32>> {
    let (program, args) = argv.split_first().ok_or("no command")?;
    let mut child = tokio::process::Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| e.to_string())?;
    match tokio::time::timeout(BRIDGE_TIMEOUT, child.wait()).await {
        Ok(status) => Ok(status.map_err(|e| e.to_string())?.code()),
        Err(_) => {
            let _ = child.kill().await;
            Ok(None)
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReviewThreadCard {
    pub id: String,
    pub text: String,
    pub project_id: Option<String>,
    pub human_ask: Option<String>,
    pub human_ask_class: Option<String>,
    pub channel_topic_id: Option<String>,
    pub preview_image: Option<String>,
}

js_regexes! {
    // A line that reads as agent shell output: a log, a commit, a command.
    AGENT_NOISE = r"\b[0-9a-f]{7,40}\b|^\s*[$>#]|\bgit\b|exit code|\bHEAD\b|^\s*at\s|\.(ts|tsx|js|json|md)\b", "i";
    RECOMMENDED_LINE = r"^(consigliata|recommended)\b", "i";
    RECOMMENDED = r"(?:consigliata|recommended)\s*:?\s*([^\n]+)", "i";
}

fn filled(text: &Option<String>) -> Option<&str> {
    text.as_deref().filter(|t| !t.is_empty())
}

/// The question in plain words: the clean lines of the agent's text, capped.
fn plain_question(raw: &str) -> String {
    let clean: Vec<&str> =
        raw.split('\n').map(trim).filter(|l| !l.is_empty() && !is_match(&AGENT_NOISE, l) && !is_match(&RECOMMENDED_LINE, l)).collect();
    let text = squeeze(&clean.join(" "));
    if units(&text) > 280 { format!("{}...", slice(&text, 277)) } else { text }
}

/// The recommended answer the agent wrote, if any.
fn recommended_answer(raw: &str) -> Option<String> {
    let found = RECOMMENDED.find(raw)?;
    let answer = group(&found, raw, 1)?;
    (!is_match(&AGENT_NOISE, answer)).then(|| slice(trim(answer), 200))
}

fn title_of(card: &ReviewThreadCard) -> String {
    slice(trim(&squeeze(&card.text)), 90)
}

fn thread_message(card: &ReviewThreadCard, config: &ReviewThreadConfig) -> String {
    let ask = card.human_ask.as_deref().unwrap_or_default();
    let mention = if config.owner_id.is_empty() { String::new() } else { format!("<@{}> ", config.owner_id) };
    let mut lines = vec![format!("{mention}serve la tua risposta su «{}»", title_of(card))];
    let question = plain_question(ask);
    if !question.is_empty() {
        lines.push(format!("Domanda: {question}"));
    }
    if let Some(answer) = recommended_answer(ask).filter(|a| !a.is_empty()) {
        lines.push(format!("Consigliata: {answer}"));
    }
    if !config.card_url.is_empty() {
        lines.push(format!("Scheda: {}", config.card_url.replacen("{id}", &card.id, 1)));
    }
    if let Some(image) = filled(&card.preview_image) {
        lines.push(format!("MEDIA:{image}"));
    }
    lines.join("\n")
}

/// The topic the bridge keeps for a channel, or for one of its threads.
async fn channel_topic_id(db: &Db, bridge: &impl ChannelBridge, channel: &str, thread: &str) -> Option<String> {
    let map: Value = serde_json::from_slice(&std::fs::read(bridge.channels_db_path().with_file_name("topics.json")).ok()?).ok()?;
    let key = map.get(format!("discord:{channel}:{thread}"))?.get("sessionKey")?.as_str().filter(|k| !k.is_empty())?.to_owned();
    db.read(move |c| c.query_row("SELECT id FROM topics WHERE session_key = ?", [key], |r| r.get(0)).optional()).await.ok()?
}

/// How far back a sibling card's thread still counts as the live thread of the same work.
const SIBLING_WINDOW_MS: i64 = 72 * 3_600_000;

/// The live thread of the same work: a card of the same project, already linked
/// to a thread and touched in the last 72 hours.
async fn sibling_thread(db: &Db, bridge: &impl ChannelBridge, card: &ReviewThreadCard) -> Option<CardThread> {
    let (project, id) = (filled(&card.project_id)?.to_owned(), card.id.clone());
    let since = js::iso_time(js::now_ms() - SIBLING_WINDOW_MS);
    let siblings = move |c: &Connection| {
        c.prepare("SELECT id FROM tasks WHERE project_id = ? AND id <> ? AND channel_topic_id IS NOT NULL AND updated_at >= ? ORDER BY updated_at DESC LIMIT 20")?
            .query_map(params![project, id, since], |r| r.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()
    };
    db.read(siblings).await.ok()?.iter().find_map(|sibling| bridge.card_threads(sibling).pop())
}

async fn channel_of(db: &Db, card: &ReviewThreadCard, config: &ReviewThreadConfig) -> Option<String> {
    let project = filled(&card.project_id)?.to_owned();
    let mut keys = vec![Some(project.clone())];
    let row = db
        .read(move |c| c.query_row("SELECT name, slug FROM projects WHERE id = ?", [project], |r| Ok([r.get(0)?, r.get(1)?])).optional())
        .await;
    // A database without the projects table: the id alone is the key.
    keys.extend(row.ok().flatten().into_iter().flatten());
    keys.iter().filter_map(filled).find_map(|key| config.channels.get(&key.to_lowercase()).cloned())
}

/// Cards a thread is being opened for right now: a second review pass must not open another.
static IN_FLIGHT: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Mutex::default);

fn in_flight() -> MutexGuard<'static, HashSet<String>> {
    IN_FLIGHT.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

struct Opening(String);

impl Opening {
    fn start(id: &str) -> Option<Self> {
        in_flight().insert(id.to_owned()).then(|| Self(id.to_owned()))
    }
}

impl Drop for Opening {
    fn drop(&mut self) {
        in_flight().remove(&self.0);
    }
}

/// Opens the thread and links the card. The linked topic id, or `None` when
/// nothing was done (off, already linked, no channel for the project, bridge failed).
pub async fn open_review_thread(
    db: &Db,
    classes: &(impl AskClasses + Sync),
    bridge: &impl ChannelBridge,
    card: &ReviewThreadCard,
    config: &ReviewThreadConfig,
) -> PortResult<Option<String>> {
    let person = card.human_ask_class.as_ref().is_some_and(|class| classes.person_classes().contains(class));
    if config.command.is_empty() || filled(&card.human_ask).is_none() || !person || filled(&card.channel_topic_id).is_some() {
        return Ok(None);
    }
    let Some(opening) = Opening::start(&card.id) else { return Ok(None) };
    let Some(channel) = channel_of(db, card, config).await else { return Ok(None) };
    // Read again: another pass may have linked the card since the caller read it.
    let id = card.id.clone();
    let linked: Option<Option<String>> = db
        .read(move |c| c.query_row("SELECT channel_topic_id FROM tasks WHERE id = ?", [id], |r| r.get(0)).optional())
        .await
        .map_err(|e| e.to_string())?;
    if linked.is_none_or(|topic| filled(&topic).is_some()) {
        return Ok(None);
    }
    let chat_of = |found: &CardThread| if found.chat.is_empty() { channel.clone() } else { found.chat.clone() };
    let existing = match bridge.card_threads(&card.id).pop() {
        Some(found) => Some(found),
        None => sibling_thread(db, bridge, card).await,
    };
    let mut topic = None;
    let mut argv = config.command.clone();
    argv.extend(["send-to".into(), "discord".into()]);
    match &existing {
        Some(found) => {
            topic = channel_topic_id(db, bridge, &chat_of(found), &found.thread).await;
            argv.push(found.thread.clone());
        }
        // `nuovo:` is what the bridge reads as "open a new thread".
        None => argv.extend([channel.clone(), "--thread".into(), format!("nuovo:{}:{}|{}", uuid::Uuid::new_v4(), card.id, title_of(card))]),
    }
    argv.push(thread_message(card, config));
    if bridge.run(&argv).await? != Some(0) {
        return Ok(None);
    }
    if topic.is_none() {
        // A thread the bridge just opened is read back from its table.
        if let Some(opened) = bridge.card_threads(&card.id).pop() {
            topic = channel_topic_id(db, bridge, &chat_of(&opened), &opened.thread).await;
        }
    }
    if let Some(topic) = &topic {
        bridge.link_card_topic(&card.id, topic).await?;
    }
    drop(opening);
    Ok(topic)
}
