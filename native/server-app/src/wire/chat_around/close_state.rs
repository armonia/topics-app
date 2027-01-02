//! `server/routes/close-state.ts` and the wiring of the close verdicts
//! (CHAT-CLOSE-02): their routes, the frames that move them, the pull requests
//! they watch and what the automatic archive reads.
//!
//! Frames leave from inside writes of the database, so whoever sends one only
//! rings: one thread makes the passes. A request that needs the verdicts makes
//! a pass itself.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, Weak};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::Path;
use axum::response::Response;
use axum::routing::{delete, get, post, put};
use axum::Router;
use serde_json::{json, Value};
use topics_server_attention::api::{read_external_waits, topic_subject, AttentionStore};
use topics_server_attention::attention::compose::is_external_wait_kind;
use topics_server_chat::checks::global_orchestrator_session::is_global_orchestrator_session;
use topics_server_chat::close_state::declaration::{parse_declaration, store_declaration, CloseRefused};
use topics_server_chat::close_state::phrase::{parse_phrases, DEFAULT_CLOSE_PHRASES};
use topics_server_chat::close_state::reader::{ExternalWait, OpenTopic};
use topics_server_chat::close_state::ruling::{parse_ruling, Ruling, Unruled, MODEL, PURPOSE};
use topics_server_chat::close_state::service::{CloseStates, ClosingHook, FrameWatch, Pass, COALESCE_MS};
use topics_server_chat::close_state::verdict::{pr_wait_key, CloseState, CloseWait, WaitKind};
use topics_server_core::js::now_ms;
use topics_server_core::rusqlite::{params, Connection, OptionalExtension};
use topics_server_core::{Ctx, Reply};
use topics_server_metering::schedule::time::parse_date;
use topics_server_prompt::service::PromptService;
use topics_server_providers::registry::Registry;
use topics_server_review::api::ci::{NamedPulls, PrWaits};
use topics_server_shared::server::turn_ceiling_door::TurnDoor;
use topics_server_shared::services::app_settings::get_app_settings;
use topics_server_shared::services::lifecycle_hooks::LifecycleHooks;
use topics_server_system_around::integrations::goal_loop::goal_judge_model;
use topics_server_tasks::side::cards::close_handoff::{record_handoff, undo_handoff, HandedWait, HandoffEnd, HandoffError};

use super::goals::twice;
use super::http::body_of;
use super::wakes::{ask_judge, last_assistant_words};
use crate::wire::tasks::Board;
use crate::App;

/// A timer longer than this is asked again on the way.
const MAX_TIMER_MS: i64 = 3_600_000;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The phrases of the install: none when the setting says `off`.
pub(crate) fn finished_phrases(db: &Connection) -> Vec<String> {
    match get_app_settings(db).finished_session_phrases {
        None => DEFAULT_CLOSE_PHRASES.map(String::from).to_vec(),
        Some(raw) if raw.trim().eq_ignore_ascii_case("off") => Vec::new(),
        Some(raw) => parse_phrases(Some(&raw)),
    }
}

enum Ring {
    /// A fact moved.
    Pass,
    /// A request made a pass: the next moment to wake at may be another.
    Clock,
}

pub(crate) struct Closing {
    app: Weak<App>,
    states: Mutex<CloseStates>,
    watch: Mutex<FrameWatch>,
    /// Before the first reading nobody was told a verdict: a frame moves none.
    read_once: AtomicBool,
    bell: Mutex<Option<Sender<Ring>>>,
    /// Where the judge is called from: a pass runs on a thread of its own.
    runtime: OnceLock<tokio::runtime::Handle>,
    /// The last question of each chat to the judge since the start, and whether it is still out: one at a time.
    judged: Mutex<HashMap<String, (Unruled, bool)>>,
}

/// What the server holds in memory about every chat, read once per pass.
struct Live {
    busy: HashSet<String>,
    door: Option<Arc<TurnDoor>>,
    background: HashSet<String>,
    asking: HashMap<String, String>,
    default_provider: Option<String>,
    hook: ClosingHook,
}

impl Live {
    fn read(app: &App) -> Self {
        let mut busy: HashSet<String> = crate::wire::chat::busy_sessions(app).into_iter().collect();
        if let Some(prompt) = app.services.find::<PromptService>() {
            busy.extend(prompt.streams().session_keys());
        }
        let (mut background, mut asking) = (HashSet::new(), HashMap::new());
        // Every subject that is not idle or still has work: the others say nothing here.
        let rows = app.services.find::<Mutex<AttentionStore>>().map(|store| lock(&store).init_frame()).unwrap_or_default();
        for row in rows["rows"].as_array().into_iter().flatten() {
            let Some(subject) = row["subject"].as_str() else { continue };
            let works = |t: &Value| t["recurring"] != true && !is_external_wait_kind(t["kind"].as_str().unwrap_or(""));
            if row["background"].as_array().is_some_and(|tasks| tasks.iter().any(works)) {
                background.insert(subject.to_string());
            }
            if row["state"] == "needs-you" {
                asking.insert(subject.to_string(), row["detail"].as_str().unwrap_or("").to_string());
            }
        }
        let hook = match app.services.find::<LifecycleHooks>() {
            Some(hooks) if hooks.declares_end_of_work() => ClosingHook::Declared,
            Some(hooks) if hooks.declares("turn-end") => ClosingHook::Undeclared,
            _ => ClosingHook::None,
        };
        let default_provider = app.services.find::<Registry>().and_then(|r| r.default_name());
        Self { busy, door: app.services.find::<TurnDoor>(), background, asking, default_provider, hook }
    }

    fn working(&self, topic: &OpenTopic) -> bool {
        self.busy.contains(&topic.session_key)
            || self.door.as_ref().and_then(|d| d.ceiling()).is_some_and(|c| c.is_queued(&topic.session_key))
            || self.background.contains(&topic_subject(&topic.id))
    }

    /// The route runs `turn-end` hooks on the native runtime alone and never
    /// continues a sub-agent's chat.
    fn hook_of(&self, topic: &OpenTopic) -> ClosingHook {
        let native = topic.provider.as_deref().or(self.default_provider.as_deref()) == Some("topics");
        if native && topic.made_by.as_deref() != Some("subagent") { self.hook } else { ClosingHook::None }
    }
}

fn external_waits(db: &Connection, now: i64) -> Vec<ExternalWait> {
    let mut out = Vec::new();
    for (session_key, tasks) in read_external_waits(db, now, &|_| false).0 {
        for (id, task) in tasks {
            let kind = match task["kind"].as_str() {
                Some("mail") => WaitKind::Mail,
                Some("scheduled") => WaitKind::Job,
                _ => continue,
            };
            out.push(ExternalWait { session_key: session_key.clone(), id, kind, label: task["label"].as_str().unwrap_or("").to_string() });
        }
    }
    out
}

/// The chats that wait for something they started and that wakes them, by session key. One that comes back
/// forever ends nothing, and a card that waits is the board's.
fn own_work(db: &Connection, now: i64) -> HashSet<String> {
    let wakes = |t: &Value| t["recurring"] != true && t["kind"] != "card-wait";
    let waits = read_external_waits(db, now, &|_| false).0.into_iter();
    waits.filter(|(_, tasks)| tasks.iter().any(|(_, t)| wakes(t))).map(|(session_key, _)| session_key).collect()
}

struct Chat {
    id: String,
    session_key: String,
}

impl From<Chat> for HandoffEnd {
    fn from(chat: Chat) -> Self {
        Self { topic_id: chat.id, session_key: chat.session_key }
    }
}

fn chat_where(db: &Connection, filter: &str, value: &str) -> Result<Chat, CloseRefused> {
    let sql = format!("SELECT id, session_key FROM topics WHERE {filter}");
    let found = db.query_row(&sql, [value], |r| Ok(Chat { id: r.get(0)?, session_key: r.get(1)? })).optional().map_err(CloseRefused::failed)?;
    found.ok_or(CloseRefused::NotFound("no open chat for this id"))
}

fn handed(wait: &CloseWait) -> HandedWait {
    match (wait.kind, &wait.repo, wait.pr_number, &wait.task_id) {
        (WaitKind::Pr, Some(repo), Some(number), _) => HandedWait::Pr { repo: repo.clone(), number },
        (WaitKind::Card, _, _, Some(id)) => HandedWait::Card(id.clone()),
        _ => HandedWait::Other(json!(wait.kind).as_str().unwrap_or_default().to_string()),
    }
}

fn handoff_error(error: HandoffError) -> CloseRefused {
    match error {
        HandoffError::Refused(why) => CloseRefused::Stale(why),
        HandoffError::Db(error) => CloseRefused::failed(error),
    }
}

/// Every method that reads blocks: call them off the async threads.
impl Closing {
    fn ring(&self, ring: Ring) {
        if let Some(bell) = lock(&self.bell).as_ref() {
            let _ = bell.send(ring);
        }
    }

    pub(crate) fn note_frame(&self, message: &Value) {
        if self.read_once.load(Ordering::Relaxed) && message["type"] != "close-state:updated" && lock(&self.watch).note(message) {
            self.ring(Ring::Pass);
        }
    }

    fn app(&self) -> Result<Arc<App>, CloseRefused> {
        self.app.upgrade().ok_or_else(|| CloseRefused::Failed("the server is stopping".into()))
    }

    /// Reads again, tells the windows every chat whose verdict changed, and
    /// leaves the verdicts locked for the caller.
    fn refresh(&self, also: Option<&str>) -> Result<MutexGuard<'_, CloseStates>, CloseRefused> {
        let app = self.app()?;
        let mut states = lock(&self.states);
        let live = Live::read(&app);
        let moved = lock(&self.watch).take().and(also);
        let frames = app
            .ctx
            .db
            .read_blocking(|db| {
                let own = finished_phrases(db);
                // `off` stops the automatic archive, not the reading of what a chat says.
                let phrases = if own.is_empty() { DEFAULT_CLOSE_PHRASES.map(String::from).to_vec() } else { own };
                let now = now_ms();
                let own_work = own_work(db, now);
                let pass = Pass {
                    now,
                    own_work: &own_work,
                    phrases: &phrases,
                    external: external_waits(db, now),
                    working: &|topic| live.working(topic),
                    asking: &|id| live.asking.get(&topic_subject(id)).cloned(),
                    hook: &|topic| live.hook_of(topic),
                };
                states.refresh(db, pass, moved)
            })
            .map_err(CloseRefused::failed)?;
        self.read_once.store(true, Ordering::Relaxed);
        for frame in frames {
            app.ctx.events.publish(frame);
        }
        self.ask_about(states.unruled());
        Ok(states)
    }

    /// The judge, at each end of turn until it says yes or no of the owner's last message (CHAT-CLOSE-02).
    fn ask_about(&self, unruled: &[Unruled]) {
        let Some(runtime) = self.runtime.get() else { return };
        let mut judged = lock(&self.judged);
        for ask in unruled {
            if judged.get(&ask.topic_id).is_none_or(|(last, out)| !out && last != ask) {
                judged.insert(ask.topic_id.clone(), (ask.clone(), true));
                runtime.spawn(rule(self.app.clone(), ask.clone()));
            }
        }
    }

    /// [`Self::refresh`] for a request: the clock of the passes follows it.
    fn current(&self, also: Option<&str>) -> Result<MutexGuard<'_, CloseStates>, CloseRefused> {
        let states = self.refresh(also)?;
        self.ring(Ring::Clock);
        Ok(states)
    }

    /// The chats the automatic archive may take, as they are now.
    pub(crate) fn archivable(&self) -> Result<HashSet<String>, String> {
        self.current(None).map(|states| states.archivable()).map_err(|e| format!("{e:?}"))
    }

    /// The verdicts as `GET /api/close-states` says them (topic id to verdict), for a count made inside the server.
    pub(crate) fn verdicts(&self) -> Result<Value, String> {
        self.current(None).map(|states| states.all()).map_err(|e| format!("{e:?}"))
    }

    fn all(&self) -> Result<Response, CloseRefused> {
        Ok(Reply::json(json!({ "states": self.current(None)?.all() })))
    }

    fn declare(&self, session_key: &str, body: &Value) -> Result<CloseState, CloseRefused> {
        let app = self.app()?;
        let zone = topics_server_prefs::zone::device(app.ctx.db.read_blocking(|db| Ok(get_app_settings(db).time_zone)).ok().flatten().as_deref()).name().to_string();
        let topic = app
            .ctx
            .db
            .write_blocking(|db| {
                Ok(chat_where(db, "session_key = ? AND archived = 0", session_key).and_then(|topic| {
                    let now = now_ms();
                    let declaration = parse_declaration(db, body, now, own_work(db, now).contains(session_key), &|at| parse_date(at, &zone))?;
                    store_declaration(db, &topic.id, &declaration)?;
                    Ok(topic)
                }))
            })
            .map_err(CloseRefused::failed)??;
        Ok(self.current(Some(&topic.id))?.answer_for(&topic.id))
    }

    fn hand_off(&self, from: &str, to: &str) -> Result<String, CloseRefused> {
        let app = self.app()?;
        let open = |id: &str| app.ctx.db.read_blocking(|db| Ok(chat_where(db, "id = ? AND archived = 0", id))).map_err(CloseRefused::failed)?;
        let (giver, receiver) = (HandoffEnd::from(open(from)?), HandoffEnd::from(open(to)?));
        let waits: Vec<HandedWait> = self.current(None)?.offered(from, to)?.iter().map(handed).collect();
        let new_id = || uuid();
        let done = app
            .ctx
            .db
            .write_blocking(|db| Ok(record_handoff(db, &giver, &receiver, &waits, now_ms(), &new_id)))
            .map_err(CloseRefused::failed)?
            .map_err(handoff_error)?;
        self.cards_changed(&app, &done.cards);
        Ok(done.id)
    }

    fn undo_hand_off(&self, from: &str, handoff_id: &str) -> Result<Value, CloseRefused> {
        let app = self.app()?;
        let done = app
            .ctx
            .db
            .write_blocking(|db| {
                Ok(match chat_where(db, "id = ?", from) {
                    Ok(chat) => undo_handoff(db, &chat.into(), handoff_id, now_ms()).map_err(handoff_error),
                    Err(CloseRefused::NotFound(_)) => Ok(None),
                    Err(error) => Err(error),
                })
            })
            .map_err(CloseRefused::failed)??
            .ok_or(CloseRefused::NotFound("no such hand-over"))?;
        self.cards_changed(&app, &done.cards);
        Ok(json!({ "restored": done.restored, "missed": done.missed }))
    }

    /// A card changed hands: its frame goes out again.
    fn cards_changed(&self, app: &App, cards: &[String]) {
        if let Some(board) = app.services.find::<Board>() {
            for id in cards {
                match board.read(|svc| svc.get(id, None)) {
                    Ok(Some(found)) => app.ctx.events.publish(json!({ "type": "task:updated", "projectId": found.task.project_id, "task": found.task })),
                    Ok(None) => {}
                    Err(error) => eprintln!("[close-state] card {id}: {}", error.message),
                }
            }
        }
        self.ring(Ring::Pass);
    }

    /// One pass serves a whole burst; a moment a chat waits for asks for its own.
    fn run(closing: Weak<Closing>, bell: Receiver<Ring>) {
        let mut next: Option<i64> = None;
        loop {
            let wait = next.map_or(MAX_TIMER_MS, |at| (at - now_ms()).max(0) + 50).min(MAX_TIMER_MS);
            let rung = match bell.recv_timeout(Duration::from_millis(wait as u64)) {
                Ok(Ring::Pass) => true,
                Ok(Ring::Clock) => false,
                Err(RecvTimeoutError::Timeout) => next.is_some_and(|at| at <= now_ms()),
                Err(RecvTimeoutError::Disconnected) => return,
            };
            if rung {
                std::thread::sleep(Duration::from_millis(COALESCE_MS));
                while bell.try_recv().is_ok() {}
            }
            let Some(closing) = closing.upgrade() else { return };
            if rung {
                match closing.refresh(None) {
                    Ok(states) => next = states.next_moment(),
                    Err(error) => {
                        eprintln!("[close-state] pass failed: {error:?}");
                        next = None;
                    }
                }
            } else {
                next = lock(&closing.states).next_moment();
            }
        }
    }
}

fn uuid() -> String {
    topics_server_metering::schedule::time::uuid()
}

/// How long after a call that failed the judge is asked again. Left for the next turn, a chat that really
/// waits for its owner stayed dark for as long as the provider was out of quota.
const JUDGE_AGAIN: std::time::Duration = std::time::Duration::from_secs(if cfg!(test) { 10 } else { 600 });
/// A judge that never answers would hold its chat until the next start: nobody asks twice while a call is out.
const JUDGE_LIMIT: std::time::Duration = std::time::Duration::from_secs(if cfg!(test) { 1 } else { 120 });

/// What the judge says is kept and moves the verdict. With no answer the wait stays as it is: in the list, asking
/// nobody. A call that failed, or an answer that could not be kept, takes none of the times a message may be asked about.
async fn rule(weak: Weak<App>, ask: Unruled) {
    let Some(app) = weak.upgrade() else { return };
    let id = ask.topic_id.clone();
    let said = tokio::time::timeout(JUDGE_LIMIT, still_asked(&app, &ask)).await;
    let kept = match said.unwrap_or_else(|_| Err("the judge did not answer in time".into())) {
        Ok(ruling) => {
            let kept = ask.clone();
            app.ctx.db.write(move |db| kept.store(db, ruling)).await.map(drop).map_err(|e| e.to_string())
        }
        Err(error) => Err(error),
    };
    if let Err(error) = &kept {
        eprintln!("[close-state] what {id} still asks: {error}");
    }
    let closing = app.services.get::<Closing>();
    if let Some((_, out)) = lock(&closing.judged).get_mut(&id) {
        *out = false;
    }
    // Also for the turn that ended meanwhile.
    closing.ring(Ring::Pass);
    if kept.is_ok() {
        return;
    }
    drop((closing, app));
    tokio::time::sleep(JUDGE_AGAIN).await;
    let Some(closing) = weak.upgrade().and_then(|app| app.services.find::<Closing>()) else { return };
    let mut judged = lock(&closing.judged);
    if judged.get(&id).is_some_and(|(last, out)| !out && *last == ask) {
        judged.remove(&id);
    }
    drop(judged);
    closing.ring(Ring::Pass);
}

async fn still_asked(app: &App, ask: &Unruled) -> Result<Option<Ruling>, String> {
    let id = ask.message.clone();
    let wrote = app.ctx.db.read(move |db| db.query_row("SELECT COALESCE(content, '') FROM messages WHERE id = ?", [id], |r| r.get::<_, String>(0))).await.map_err(|e| e.to_string())?;
    let words = last_assistant_words(app, &ask.session_key)?.unwrap_or_default();
    let model = |provider: &str| goal_judge_model(provider).map(|_| MODEL);
    Ok(parse_ruling(&ask_judge(app, &ask.topic_id, PURPOSE, model, &ask.prompt(&wrote, &words)).await?))
}

/// The pull requests the chats name, for the round that looks at GitHub.
struct Named(Weak<Closing>);

impl NamedPulls for Named {
    fn watched(&self) -> Vec<(String, i64)> {
        let Some(closing) = self.0.upgrade() else { return Vec::new() };
        let Ok(app) = closing.app() else { return Vec::new() };
        let mut named = lock(&closing.states).named_pull_requests();
        let polled = app.ctx.db.read_blocking(|db| {
            let mut query = db.prepare("SELECT repo, pr_number FROM pr_waits WHERE state = 'open'")?;
            let keys = query.query_map([], |r| Ok(pr_wait_key(&r.get::<_, String>(0)?, r.get(1)?)))?.collect::<Result<HashSet<_>, _>>();
            keys
        });
        match polled {
            Ok(polled) => named.retain(|key, _| !polled.contains(key)),
            Err(error) => eprintln!("[close-state] pull request waits: {error}"),
        }
        named.into_values().collect()
    }

    fn ended(&self, repo: &str, number: i64, state: &str) {
        let Some(closing) = self.0.upgrade() else { return };
        let Ok(app) = closing.app() else { return };
        let at = topics_server_core::js::iso_time(now_ms());
        let sql = "INSERT INTO pull_request_ends (repo, pr_number, state, seen_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING";
        match app.ctx.db.write_blocking(|db| db.execute(sql, params![repo, number, state, at])) {
            Ok(0) => {}
            Ok(_) => closing.ring(Ring::Pass),
            Err(error) => eprintln!("[close-state] end of {repo}#{number}: {error}"),
        }
    }
}

fn refused(error: CloseRefused) -> Response {
    let (status, message, code) = match error {
        CloseRefused::Invalid(why) => (400, why, "invalid"),
        CloseRefused::NotFound(why) => (404, why.to_string(), "not_found"),
        CloseRefused::Stale(why) => (409, why, "stale"),
        CloseRefused::Failed(why) => return super::http::failed("close state", why),
    };
    Reply::json_status(status, json!({ "error": message, "code": code }))
}

async fn answer(closing: Arc<Closing>, work: impl FnOnce(&Closing) -> Result<Response, CloseRefused> + Send + 'static) -> Response {
    match tokio::task::spawn_blocking(move || work(&closing)).await {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => refused(error),
        Err(error) => super::http::failed("close state", error),
    }
}

async fn declare(closing: Arc<Closing>, ctx: Ctx, key: String, bytes: Bytes) -> Response {
    let key = twice(key);
    answer(closing, move |closing| {
        let global = ctx.db.read_blocking(|db| Ok(is_global_orchestrator_session(db, &key))).map_err(CloseRefused::failed)?;
        if global {
            return Ok(Reply::json_status(403, json!({ "error": "the global coordinator is never closed", "code": "orchestrator_topic_invariant" })));
        }
        Ok(Reply::json(json!({ "state": closing.declare(&key, &body_of(&bytes))? })))
    })
    .await
}

async fn hand_off(closing: Arc<Closing>, id: String, bytes: Bytes) -> Response {
    let to = body_of(&bytes)["toTopicId"].as_str().filter(|t| !t.is_empty()).map(str::to_string);
    let Some(to) = to else { return refused(CloseRefused::Invalid("toTopicId required".into())) };
    answer(closing, move |closing| Ok(Reply::json_status(201, json!({ "handoffId": closing.hand_off(&id, &to)? })))).await
}

fn closing(app: &Arc<App>) -> Arc<Closing> {
    Arc::new(Closing {
        app: Arc::downgrade(app),
        states: Mutex::default(),
        watch: Mutex::default(),
        read_once: AtomicBool::new(false),
        bell: Mutex::new(None),
        runtime: OnceLock::new(),
        judged: Mutex::default(),
    })
}

pub(super) fn install(app: &Arc<App>) {
    app.services.put(closing(app));
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let closing = app.services.get::<Closing>();
    let (all, declared, given, undone) = (closing.clone(), closing.clone(), closing.clone(), closing);
    Router::new()
        .route("/api/close-states", get(move || answer(all.clone(), Closing::all)))
        .route("/api/sessions/{sessionKey}/close-state", put(move |ctx: Ctx, Path(key): Path<String>, bytes: Bytes| declare(declared.clone(), ctx, key, bytes)))
        .route("/api/topics/{id}/close-handoff", post(move |Path(id): Path<String>, bytes: Bytes| hand_off(given.clone(), id, bytes)))
        .route(
            "/api/topics/{id}/close-handoff/{handoffId}",
            delete(move |Path((id, handoff)): Path<(String, String)>| answer(undone.clone(), move |closing| Ok(Reply::json(closing.undo_hand_off(&id, &handoff)?)))),
        )
}

pub(super) fn start(app: &Arc<App>) {
    let closing = app.services.get::<Closing>();
    if let Some(waits) = app.services.find::<PrWaits>() {
        waits.name_pulls(Arc::new(Named(Arc::downgrade(&closing))));
    }
    let (sender, bell) = channel();
    *lock(&closing.bell) = Some(sender);
    let _ = closing.runtime.set(tokio::runtime::Handle::current());
    let closing = Arc::downgrade(&closing);
    std::thread::Builder::new().name("close-state".into()).spawn(move || Closing::run(closing, bell)).expect("a thread starts");
}

#[cfg(test)]
#[path = "close_state_tests.rs"]
mod tests;
