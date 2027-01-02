//! `server/close-state/service.ts`: the close verdict of every open chat, kept
//! current. A pass reads every chat; the tail of one is read again only when
//! that chat moved. Nothing here publishes: a pass returns the frames to send.

use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;
use serde_json::{json, Map, Value};
use topics_server_core::js::{iso_time, stringify};
use topics_server_core::rusqlite::{self, Connection};

use super::declaration::CloseRefused;
use super::reader::{handed_cards, read_declarations, read_followed, read_open_cards, read_open_topics, read_owner_names, read_pending, read_settled, resolve_text_waits, ExternalWait, OpenCards, OpenTopic, ParentChat};
use super::ruling::{Ruling, Unruled};
use super::tail::{agent_spoke_last, follow_up_done, owner_wrote_after, person_wrote_after, read_tail, ChatTail};
use super::verdict::{close_verdict, CloseFacts, CloseState, CloseWait, Declaration, HandoffOffer, Pending, Phase, TextFacts, Verdict, WaitKind};
use crate::external::util::parse_iso_ms;

/// How long a burst of frames waits to become one pass.
pub const COALESCE_MS: u64 = 250;
/// Past this many cards the memory starts again: a forgotten card costs one extra pass.
const CARD_SIGNATURES_KEEP: usize = 5000;
/// A hook has a minute to answer: before twice that, "not on record" only means "not yet".
const FOLLOW_UP_GRACE_MS: i64 = 120_000;
/// A row still half written with its turn over is a write on its way (`write_when_free`), which no frame
/// announces: it is read again this often, for as long as that write is tried.
const UNSETTLED_AGAIN_MS: i64 = 2_000;
const UNSETTLED_FOR_MS: i64 = 20 * 60_000;
const CARD_FIELDS: [&str; 7] = ["status", "archived", "openerTopicId", "text", "topicId", "assignedTopicId", "parentTaskId"];
/// The frames after which the last words of a chat may be others.
const MESSAGE_FRAMES: [&str; 4] = ["message:new", "stream:end", "stream:error", "topic:created"];
/// `local-wait:changed` stands for the `schedule()` Bun calls beside that frame.
const FACT_FRAMES: [&str; 9] =
    ["goal:updated", "open-questions:updated", "mail-wait:changed", "local-wait:changed", "background:changed", "turn:queued", "topic:archived", "topic:updated", "cron:updated"];

/// Does a `turn-end` hook of the install run on a chat's turns, and is one of
/// them declared as the end-of-work turn?
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClosingHook {
    None,
    Undeclared,
    Declared,
}

/// What a pass asks the server, read once for the whole pass.
pub struct Pass<'a> {
    pub now: i64,
    /// The words that say "it can be closed" on this install.
    pub phrases: &'a [String],
    pub external: Vec<ExternalWait>,
    /// A turn, background work, a sub-agent or a command the chat waits for.
    pub working: &'a dyn Fn(&OpenTopic) -> bool,
    /// The chats whose own work still goes and wakes them, by session key.
    pub own_work: &'a HashSet<String>,
    /// The question a chat with no turn left on screen.
    pub asking: &'a dyn Fn(&str) -> Option<String>,
    pub hook: &'a dyn Fn(&OpenTopic) -> ClosingHook,
}

#[derive(Debug, Clone)]
pub struct TopicVerdict {
    pub verdict: Verdict,
    /// The automatic archive may take it: somebody said so as the very end of
    /// the chat, and the end-of-work turn is on record as finished.
    pub archivable: bool,
}

/// What the frames said since the last pass. Its lock is held for an instant:
/// frames leave from inside writes of the database.
#[derive(Default)]
pub struct FrameWatch {
    signatures: HashMap<String, String>,
    topics: HashSet<String>,
    sessions: HashSet<String>,
}

impl FrameWatch {
    fn card_moved(&mut self, kind: &str, task: &Value) -> bool {
        if !kind.starts_with("task:") || kind == "task:usage-live" {
            return false;
        }
        let Some(id) = task["id"].as_str() else { return true };
        let signature = stringify(&Value::Array(CARD_FIELDS.iter().map(|f| task[*f].clone()).collect()));
        if self.signatures.get(id) == Some(&signature) {
            return false;
        }
        if self.signatures.len() >= CARD_SIGNATURES_KEEP {
            self.signatures.clear();
        }
        self.signatures.insert(id.to_string(), signature);
        true
    }

    /// An outbound frame: does it move a fact a verdict is made of?
    pub fn note(&mut self, m: &Value) -> bool {
        let Some(kind) = m["type"].as_str() else { return false };
        if kind == "attention:updated" {
            let subject = m["row"]["subject"].as_str().or_else(|| m["subject"].as_str());
            let Some(id) = subject.and_then(|s| s.strip_prefix("topic:")).filter(|id| !id.is_empty()) else { return false };
            self.topics.insert(id.to_string());
            return true;
        }
        if MESSAGE_FRAMES.contains(&kind) {
            if let Some(id) = m["topicId"].as_str() {
                self.topics.insert(id.to_string());
            } else if let Some(key) = m["sessionKey"].as_str() {
                self.sessions.insert(key.to_string());
            }
            return true;
        }
        FACT_FRAMES.contains(&kind) || self.card_moved(kind, &m["task"])
    }

    /// The chats to read again, taken.
    pub fn take(&mut self) -> Moved {
        Moved { topics: std::mem::take(&mut self.topics), sessions: std::mem::take(&mut self.sessions) }
    }
}

#[derive(Default)]
pub struct Moved {
    topics: HashSet<String>,
    sessions: HashSet<String>,
}

impl Moved {
    /// With one more chat.
    pub fn and(mut self, topic_id: Option<&str>) -> Self {
        self.topics.extend(topic_id.map(str::to_string));
        self
    }
}

/// What a pass learned from the rows of one chat besides its tail. It stands exactly as
/// long as the tail does: a chat that moved is read again, a still one is not.
#[derive(Default)]
struct Answers {
    /// Did the person write after a declaration made at this moment?
    person_wrote: Option<(String, bool)>,
    /// The last message of an owner of the install after it, when that declaration waits for them by name.
    owner_wrote: Option<(String, Option<String>)>,
    /// Did an agent, and not the person, write to it last?
    for_agent: Option<bool>,
    /// Is the end-of-work turn on record, for a declaration made at this moment?
    follow_up: Option<(Option<String>, bool)>,
}

#[derive(Default)]
pub struct CloseStates {
    /// Since when a chat with nobody at work has its last row half written.
    unsettled_since: HashMap<String, i64>,
    tails: HashMap<String, ChatTail>,
    answers: HashMap<String, Answers>,
    /// How many times the rows of a chat were read.
    reads: u64,
    phrases: Vec<String>,
    verdicts: IndexMap<String, TopicVerdict>,
    published: IndexMap<String, CloseState>,
    started: bool,
    /// When a chat still inside its hook's grace must be looked at again.
    wake_at: Option<i64>,
    /// The waits on an owner only the judge can tell about, as of the last pass.
    unruled: Vec<Unruled>,
}

/// The declaration as it reads; the one on record keeps its words.
fn waits_on_parent(d: &Declaration, parent: &ParentChat) -> Declaration {
    let read = |w: &CloseWait| match w.kind {
        WaitKind::Person => CloseWait::new(format!("parent:{}", parent.id), WaitKind::Parent, parent.name.clone()),
        _ => w.clone(),
    };
    Declaration { waits: d.waits.iter().map(read).collect(), ..d.clone() }
}

/// Is it one of the install's owners this wait names? It is written «who: what», and the client
/// tells the same way whose turn it is (`askOfOwner`).
fn names_owner(wait: &CloseWait, owners: &HashSet<String>) -> bool {
    let who = wait.label.split(':').next().unwrap_or_default().to_lowercase();
    wait.kind == WaitKind::Person && who.split(|c: char| !c.is_alphanumeric()).next().is_some_and(|first| owners.contains(first))
}

/// A declaration once an owner wrote in the chat: they had their say, and nobody knows yet whether the agent
/// still asks. Set aside, its wait on them stays in the list as one nobody can check, which asks nobody;
/// `answered`, it is gone. A wait on anybody else stays as it is.
fn owner_set_aside(d: &Declaration, owners: &HashSet<String>, answered: bool) -> Declaration {
    let waits = d.waits.iter().filter(|w| !(answered && names_owner(w, owners))).cloned();
    let read = |w: CloseWait| if names_owner(&w, owners) { CloseWait { kind: WaitKind::Other, ..w } } else { w };
    Declaration { waits: waits.map(read).collect(), ..d.clone() }
}

/// A declaration while the chat's own work goes: whoever is needed once it is over is not called yet, so the
/// wait on them reads as one nobody can check. The work ended, lost or expired, they are asked.
fn not_yet(d: &Declaration) -> Declaration {
    let read = |w: &CloseWait| if w.after_work { CloseWait { kind: WaitKind::Other, ..w.clone() } } else { w.clone() };
    Declaration { waits: d.waits.iter().map(read).collect(), ..d.clone() }
}

/// The one other chat that already follows everything `waits` names.
fn offer_of(topic_id: &str, waits: &[CloseWait], followers: &HashMap<String, Vec<&OpenTopic>>, cards: &OpenCards, tails: &HashMap<String, ChatTail>) -> Option<HandoffOffer> {
    if waits.is_empty() || waits.iter().any(|w| !matches!(w.kind, WaitKind::Pr | WaitKind::Card)) {
        return None;
    }
    let mut candidates: Option<Vec<&OpenTopic>> = None;
    for wait in waits {
        let opener = wait.task_id.as_deref().and_then(|id| cards.get(id)).and_then(|c| c.opener.as_deref());
        let fits = followers.get(&wait.key).into_iter().flatten().copied().filter(|t| t.id != topic_id && opener.is_none_or(|o| o == topic_id || o == t.id));
        candidates = Some(match candidates {
            None => fits.collect(),
            Some(before) => {
                let ids: HashSet<&str> = fits.map(|t| t.id.as_str()).collect();
                before.into_iter().filter(|t| ids.contains(t.id.as_str())).collect()
            }
        });
    }
    let last_at = |t: &OpenTopic| tails.get(&t.id).map_or("", |tail| tail.last_at.as_str());
    let best = candidates?.into_iter().min_by(|a, b| last_at(b).cmp(last_at(a)).then_with(|| a.id.cmp(&b.id)))?;
    Some(HandoffOffer { topic_id: best.id.clone(), name: best.name.clone() })
}

impl CloseStates {
    /// Reads again; the frames of every chat whose verdict changed.
    pub fn refresh(&mut self, db: &Connection, mut pass: Pass, moved: Moved) -> rusqlite::Result<Vec<Value>> {
        if pass.phrases != self.phrases {
            self.tails.clear();
            self.phrases = pass.phrases.to_vec();
        }
        let topics = read_open_topics(db)?;
        let open: HashSet<&str> = topics.iter().map(|t| t.id.as_str()).collect();
        self.tails.retain(|id, _| open.contains(id.as_str()) && !moved.topics.contains(id));
        for topic in topics.iter().filter(|t| moved.sessions.contains(&t.session_key)) {
            self.tails.remove(&topic.id);
        }
        self.answers.retain(|id, _| open.contains(id.as_str()));
        self.unsettled_since.retain(|id, _| open.contains(id.as_str()));
        let external = std::mem::take(&mut pass.external);
        let next = self.compute(db, &pass, external, &topics)?;
        let mut frames = Vec::new();
        if self.started {
            for (id, state) in &next {
                if self.published.get(id) != Some(state) {
                    frames.push(json!({ "type": "close-state:updated", "topicId": id, "state": state }));
                }
            }
            for id in self.published.keys().filter(|id| !next.contains_key(*id)) {
                frames.push(json!({ "type": "close-state:updated", "topicId": id, "state": null }));
            }
        }
        self.published = next;
        self.started = true;
        Ok(frames)
    }

    fn compute(&mut self, db: &Connection, pass: &Pass, external: Vec<ExternalWait>, topics: &[OpenTopic]) -> rusqlite::Result<IndexMap<String, CloseState>> {
        struct Input<'a> {
            topic: &'a OpenTopic,
            working: bool,
            waits: Vec<CloseWait>,
        }
        let cards = read_open_cards(db)?;
        let declarations = read_declarations(db)?;
        let handed = handed_cards(&cards, &declarations);
        let followed = read_followed(db)?;
        let owners = read_owner_names(db)?;
        let mut pending = read_pending(db, topics, &cards, &handed, external, &iso_time(pass.now))?;
        let (mut inputs, mut again) = (Vec::new(), None);
        for topic in topics {
            let working = (pass.working)(topic);
            let current = self.tails.get(&topic.id).is_some_and(|t| !t.unsettled && t.last_order == topic.last_order);
            if !current {
                self.reads += 1;
                self.answers.remove(&topic.id);
                self.tails.insert(topic.id.clone(), read_tail(db, &topic.session_key, pass.phrases)?);
            }
            let tail = &self.tails[&topic.id];
            if tail.unsettled && !working {
                let since = *self.unsettled_since.entry(topic.id.clone()).or_insert(pass.now);
                if pass.now - since < UNSETTLED_FOR_MS {
                    again = Some(pass.now + UNSETTLED_AGAIN_MS);
                }
            } else {
                self.unsettled_since.remove(&topic.id);
            }
            if !tail.empty {
                inputs.push(Input { topic, working, waits: resolve_text_waits(db, &topic.session_key, &tail.phrase)? });
            }
        }
        let named = inputs.iter().flat_map(|i| i.waits.iter().chain(declarations.get(&i.topic.id).into_iter().flat_map(|d| &d.waits)));
        let settled = read_settled(db, named, &cards)?;

        self.wake_at = again;
        let mut verdicts = IndexMap::new();
        let (mut unfollowed, mut to_rule) = (HashSet::new(), Vec::new());
        let mut followers: HashMap<String, Vec<&OpenTopic>> = HashMap::new();
        for Input { topic, working, waits } in inputs {
            let tail = &self.tails[&topic.id];
            let declaration = declarations.get(&topic.id);
            let stands = declaration.is_some_and(|d| tail.broken_at.as_ref().is_none_or(|at| *at <= d.declared_at));
            let answers = self.answers.entry(topic.id.clone()).or_default();
            let mut facts = pending.remove(&topic.id).unwrap_or_default();
            if let Some(asked) = (pass.asking)(&topic.id) {
                facts.push(Pending { wait: CloseWait::new("question:on-screen", WaitKind::Question, asked), parked: false });
            }
            let parent = followed.get(&topic.id);
            let names_a_person = declaration.is_some_and(|d| d.waits.iter().any(|w| w.kind == WaitKind::Person));
            let for_agent = parent.is_some()
                && (tail.asks || names_a_person)
                && match answers.for_agent {
                    Some(known) => known,
                    None => {
                        self.reads += 1;
                        *answers.for_agent.insert(agent_spoke_last(db, &topic.session_key)?)
                    }
                };
            // What a sub-agent asks the agent that wrote to it is that one's to answer, and so is
            // the person it says it waits for: one it asks nothing is whoever runs it.
            let asks_the_person = facts.iter().any(|f| f.wait.kind == WaitKind::Question);
            let read = parent.zip(declaration).filter(|_| for_agent && names_a_person && !asks_the_person).map(|(parent, d)| waits_on_parent(d, parent));
            let owner_wrote = match declaration.filter(|d| read.is_none() && d.waits.iter().any(|w| names_owner(w, &owners))) {
                Some(d) => match &answers.owner_wrote {
                    Some((at, wrote)) if *at == d.declared_at => wrote.clone(),
                    _ => {
                        self.reads += 1;
                        let wrote = owner_wrote_after(db, &topic.session_key, &d.declared_at)?;
                        answers.owner_wrote = Some((d.declared_at.clone(), wrote.clone()));
                        wrote
                    }
                },
                None => None,
            };
            // What the judge said belongs to one message of theirs: a newer one is another question.
            let ruled = declaration.and_then(|d| d.owner_ruled.as_ref()).filter(|r| Some(&r.message) == owner_wrote.as_ref());
            let ruling = ruled.and_then(|r| r.standing());
            let set_aside = declaration.filter(|_| owner_wrote.is_some() && ruling != Some(Ruling::Asked));
            let read = read.or_else(|| set_aside.map(|d| owner_set_aside(d, &owners, ruling == Some(Ruling::Answered))));
            let goes_on = working || pass.own_work.contains(&topic.session_key);
            let later = read.as_ref().or(declaration).filter(|d| goes_on && d.waits.iter().any(|w| w.after_work)).map(not_yet);
            let read = later.or(read);
            let verdict = close_verdict(CloseFacts {
                working,
                declaration: read.as_ref().or(declaration),
                declaration_stands: stands,
                person_wrote_since: match declaration {
                    Some(d) => match &answers.person_wrote {
                        Some((at, wrote)) if *at == d.declared_at => *wrote,
                        _ => {
                            self.reads += 1;
                            let wrote = person_wrote_after(db, &topic.session_key, &d.declared_at)?;
                            answers.person_wrote = Some((d.declared_at.clone(), wrote));
                            wrote
                        }
                    },
                    None => false,
                },
                text: TextFacts { verdict: tail.phrase.verdict, stands: tail.stands, asks: tail.asks && !for_agent, questions: tail.questions, waits },
                unanswered: tail.unanswered,
                cut_short: tail.cut_short,
                pending: facts,
                settled: &settled,
                now: pass.now,
            });
            // The turn is over, it declared nothing since, and its words did not close the chat.
            let over = !(working || tail.unanswered || tail.unsettled || tail.cut_short || verdict.explicit);
            if let Some((message, d)) = owner_wrote.zip(declaration).filter(|_| over && ruled.is_none_or(|r| r.open_at(tail.said_at))) {
                let request: Vec<&str> = d.waits.iter().filter(|w| names_owner(w, &owners)).map(|w| w.label.as_str()).collect();
                to_rule.push(Unruled {
                    topic_id: topic.id.clone(),
                    session_key: topic.session_key.clone(),
                    declared_at: d.declared_at.clone(),
                    message,
                    said_at: tail.said_at,
                    request: request.join("\n"),
                });
            }
            let declared = declaration.filter(|d| d.closable && stands);
            let ended = verdict.explicit && verdict.phase == Phase::Closable;
            let followed = match if ended { (pass.hook)(topic) } else { ClosingHook::None } {
                ClosingHook::None => true,
                ClosingHook::Undeclared => false,
                ClosingHook::Declared => {
                    let since = declared.map(|d| d.declared_at.as_str());
                    let grace = parse_iso_ms(&tail.last_at).map(|at| at + FOLLOW_UP_GRACE_MS).filter(|end| *end > pass.now);
                    let done = match &answers.follow_up {
                        Some((at, done)) if at.as_deref() == since => *done,
                        _ => {
                            self.reads += 1;
                            let done = follow_up_done(db, &topic.session_key, since, pass.phrases)?;
                            // Inside the grace, "not on record" only means "not yet".
                            if done || grace.is_none() {
                                answers.follow_up = Some((since.map(str::to_string), done));
                            }
                            done
                        }
                    };
                    if !done {
                        match grace {
                            Some(end) => self.wake_at = Some(self.wake_at.map_or(end, |at| at.min(end))),
                            None => drop(unfollowed.insert(topic.id.clone())),
                        }
                    }
                    done
                }
            };
            if topic.made_by.is_none() {
                for wait in &verdict.waits {
                    followers.entry(wait.key.clone()).or_default().push(topic);
                }
            }
            // The automatic archive still keeps a chat whose card goes on; one in the backlog never held it.
            let card_goes_on = handed.get(topic.id.as_str()).is_some_and(|ids| ids.iter().filter_map(|id| cards.get(id)).any(|c| c.status != "backlog"));
            let archivable = ended && (declared.is_some() || tail.phrase_is_last) && followed && !card_goes_on;
            verdicts.insert(topic.id.clone(), TopicVerdict { archivable, verdict });
        }

        // The board closes the chat of a card still open.
        let board = cards.chats();
        let mut states = IndexMap::new();
        for (id, TopicVerdict { verdict, .. }) in verdicts.iter().filter(|(id, _)| !board.contains_key(id.as_str())) {
            let handoff = if verdict.phase == Phase::Waiting { offer_of(id, &verdict.waits, &followers, &cards, &self.tails) } else { None };
            let follow_up = unfollowed.contains(id).then_some("missing");
            let state = CloseState {
                phase: verdict.phase,
                waits: verdict.waits.clone(),
                follow_up,
                handoff,
                handed_cards: handed.get(id.as_str()).cloned().unwrap_or_default(),
            };
            states.insert(id.clone(), state);
        }
        to_rule.retain(|ask: &Unruled| states.contains_key(&ask.topic_id));
        self.unruled = to_rule;
        self.verdicts = verdicts;
        Ok(states)
    }

    /// How many times the rows of a chat were read, since the start.
    pub fn reads(&self) -> u64 {
        self.reads
    }

    /// The first moment that moves a verdict with no frame to say so.
    pub fn next_moment(&self) -> Option<i64> {
        let named = self.verdicts.values().flat_map(|v| &v.verdict.waits).filter_map(|w| w.at.as_deref().and_then(parse_iso_ms));
        named.chain(self.wake_at).min()
    }

    pub fn unruled(&self) -> &[Unruled] {
        &self.unruled
    }

    pub fn published(&self, topic_id: &str) -> Option<&CloseState> {
        self.published.get(topic_id)
    }

    /// Every verdict on the wire, by topic id.
    pub fn all(&self) -> Value {
        Value::Object(self.published.iter().map(|(id, state)| (id.clone(), json!(state))).collect::<Map<_, _>>())
    }

    /// What a declaration answers: the verdict, also of a chat the windows are not told of.
    pub fn answer_for(&self, topic_id: &str) -> CloseState {
        self.published.get(topic_id).cloned().unwrap_or_else(|| {
            let known = self.verdicts.get(topic_id).map(|v| &v.verdict);
            CloseState { phase: known.map_or(Phase::Working, |v| v.phase), waits: known.map(|v| v.waits.clone()).unwrap_or_default(), follow_up: None, handoff: None, handed_cards: Vec::new() }
        })
    }

    /// The chats the automatic archive may take.
    pub fn archivable(&self) -> HashSet<String> {
        self.verdicts.iter().filter(|(_, v)| v.archivable).map(|(id, _)| id.clone()).collect()
    }

    /// The pull requests the chats name, by the key of their wait.
    pub fn named_pull_requests(&self) -> IndexMap<String, (String, i64)> {
        let waits = self.verdicts.values().flat_map(|v| &v.verdict.waits);
        waits.filter_map(|w| Some((w.key.clone(), (w.repo.clone()?, w.pr_number?)))).collect()
    }

    /// The waits of `from` that `to` can take. Between the frame and the click
    /// the other chat may have closed or stopped waiting.
    pub fn offered(&self, from: &str, to: &str) -> Result<Vec<CloseWait>, CloseRefused> {
        match self.published.get(from) {
            Some(state) if state.handoff.as_ref().is_some_and(|h| h.topic_id == to) => Ok(state.waits.clone()),
            _ => Err(CloseRefused::Stale("that chat does not follow what this one waits for any more".into())),
        }
    }
}
