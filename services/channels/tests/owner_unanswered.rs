// The owner-unanswered beat (owner_beat.rs): when the last line of a chat is a real message of the owner that became a
// turn of one of our agents, the turn is closed and nobody answered for 20 minutes, the agent gets ONE extra round where
// NO_REPLY is not allowed. Everything enters from TurnQueue::bg_tick with the clock as argument; the engine is a `sh -c`
// that records what it receives. Never real texts nor names of people.
//
// Each test pairs the case that must stay silent with one that must get its round, so without the beat every test fails.
use chrono::{TimeZone, Utc};
use jarvis_channels::outbox::Outbox;
use jarvis_channels::route::Identities;
use jarvis_channels::rules::Rules;
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{Meta, TurnConfig, TurnQueue};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

const MIN: i64 = 60_000;
/// The Jarvis bot (account «default») and the channel bot (account «visione») on Discord.
const JARVIS_BOT: &str = "111";
const CHANNEL_BOT: &str = "222";
/// A real person in the chat, not the owner.
const PERSON: &str = "333";
const OWNER_WHO: &str = "Owner (900) proprietario";
const ANSWER: &str = "Visto: il cavo è sul PC, riparto io con la prova.";

/// 11:00 in Rome, daytime.
fn day() -> i64 {
    Utc.with_ymd_and_hms(2026, 11, 4, 10, 0, 0).unwrap().timestamp_millis()
}

fn owner() -> Meta {
    Meta { agent: "gtm".into(), owner: true, sender_id: "900".into(), ..Default::default() }
}

struct H {
    db: Db,
    queue: Arc<TurnQueue>,
    dir: PathBuf,
}

impl H {
    fn new(name: &str) -> H {
        let dir = std::env::temp_dir().join(format!("jc-owner-beat-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
        let script = format!("export JARVIS_CHANNELS_HOME='{d}'; n=$(ls '{d}'/call.* 2>/dev/null | wc -l | tr -d ' '); cat > '{d}'/call.$n; printf '%s' '{ANSWER}'", d = dir.display());
        let outbox = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
        let cfg = TurnConfig { cmd: vec!["/bin/sh".into(), "-c".into(), script], max_seconds: 20 };
        let queue = TurnQueue::new(db.clone(), outbox, cfg, Rules::default());
        let ours = Arc::new(Identities::default());
        ours.register("discord", "default", JARVIS_BOT, &[]);
        ours.register("discord", "visione", CHANNEL_BOT, &[]);
        queue.set_identities(ours);
        H { db, queue, dir }
    }

    /// A line seen in the chat (`chat_log`), at `t`.
    fn line(&self, channel: &str, chat: &str, t: i64, who: &str, text: &str) {
        self.db.lock().unwrap().execute("INSERT INTO chat_log (channel, chat, thread, t, who, text) VALUES (?1, ?2, NULL, ?3, ?4, ?5)", rusqlite::params![channel, chat, t, who, text]).unwrap();
    }

    /// The owner's message as both our accounts record it (twin channels of the same Discord chat).
    fn owner_says(&self, chat: &str, t: i64, text: &str) {
        self.line("discord", chat, t, OWNER_WHO, text);
        self.line("discord:visione", chat, t, OWNER_WHO, text);
    }

    fn turn(&self, channel: &str, chat: &str, status: &str, meta: &Meta, at: i64, text: &str) -> i64 {
        let c = self.db.lock().unwrap();
        c.execute(
            "INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES (?1, ?2, ?3, NULL, 'group', ?4, ?5, ?6, ?7)",
            rusqlite::params![format!("{channel}:{chat}:"), channel, chat, text, status, at, serde_json::to_string(meta).unwrap()],
        )
        .unwrap();
        c.last_insert_rowid()
    }

    async fn tick(&self, now: i64) {
        self.queue.bg_tick(now).await;
        self.queue.idle().await;
    }

    fn calls(&self) -> Vec<String> {
        let mut out = vec![];
        let mut n = 0;
        while let Ok(s) = std::fs::read_to_string(self.dir.join(format!("call.{n}"))) {
            out.push(s);
            n += 1;
        }
        out
    }

    fn logged(&self, what: &str) -> i64 {
        self.db.lock().unwrap().query_row("SELECT COUNT(*) FROM log WHERE what = ?1", [what], |r| r.get(0)).unwrap()
    }

    fn queued(&self, origin: &str) -> Vec<String> {
        let c = self.db.lock().unwrap();
        let mut q = c.prepare("SELECT text FROM outbox WHERE origin = ?1").unwrap();
        q.query_map([origin], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
    }

    fn done(self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Turn 997684 (02/12, #zeno-growth): the owner writes a report with no «?», the channel agent closes in 10 s with
/// NO_REPLY, the Jarvis bot drops the message, and the chat holds a walled turn opened earlier by the Jarvis bot (which
/// made the chat look shared with another person). After 20 minutes ONE round, never a second one.
#[tokio::test]
async fn the_997684_case_gets_one_round_after_20_minutes_and_never_two() {
    let h = H::new("caso");
    let t0 = day();
    // 53 minutes earlier the Jarvis bot took the work in this chat: a walled turn of the channel agent, written by our bot
    let bot = Meta { agent: "gtm".into(), owner: false, walled: true, sender_id: JARVIS_BOT.into(), ..Default::default() };
    h.turn("discord:visione", "c1", "done", &bot, t0 - 53 * MIN, "");
    h.line("discord", "c1", t0 - 50 * MIN, "Jarvis", "Prendo io la prova sul PC.");
    h.owner_says("c1", t0, "fatto. il cavo è sul windows");
    let id = h.turn("discord:visione", "c1", "done", &owner(), t0, "fatto. il cavo è sul windows");
    h.tick(t0 + 19 * MIN).await;
    assert!(h.calls().is_empty(), "before 20 minutes nothing");
    h.tick(t0 + 21 * MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(calls[0].contains("«fatto. il cavo è sul windows»") && calls[0].contains("NO_REPLY qui non è ammesso"), "{}", calls[0]);
    // in a group the answer tags the owner, like every late answer there
    assert_eq!(h.queued(&format!("turno:{id}")), vec![format!("<@900> {ANSWER}")], "the final text of the round is the answer");
    for at in [22, 60, 300] {
        h.tick(t0 + at * MIN).await;
    }
    assert_eq!(h.calls().len(), 1, "one round per message");
    assert_eq!(h.logged("proprietario_battito"), 1);
    h.done();
}

#[tokio::test]
async fn a_bare_acknowledgement_gets_no_round() {
    let h = H::new("presa-d-atto");
    let t0 = day();
    h.owner_says("c1", t0, "ok perfetto 👍");
    h.turn("discord", "c1", "done", &owner(), t0, "ok perfetto 👍");
    h.owner_says("c2", t0, "manda il report al gruppo");
    h.turn("discord", "c2", "done", &owner(), t0, "manda il report al gruppo");
    h.tick(t0 + 21 * MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "only the request, not the «ok»: {calls:?}");
    assert!(calls[0].contains("manda il report al gruppo"), "{}", calls[0]);
    h.done();
}

#[tokio::test]
async fn a_message_tagging_only_another_person_gets_no_round() {
    let h = H::new("tag-persona");
    let t0 = day();
    let person = Meta { agent: "gtm".into(), owner: false, walled: true, sender_id: PERSON.into(), ..Default::default() };
    // for the person, not for us
    h.owner_says("c1", t0, &format!("<@{PERSON}> attende te"));
    h.turn("discord", "c1", "done", &owner(), t0, "attende te");
    // a chat shared with a real person: silent unless the owner names one of our bots
    h.turn("discord", "c2", "done", &person, t0 - 60 * MIN, "");
    h.owner_says("c2", t0, "manda il report al gruppo");
    h.turn("discord", "c2", "done", &owner(), t0, "manda il report al gruppo");
    h.turn("discord", "c3", "done", &person, t0 - 60 * MIN, "");
    h.owner_says("c3", t0, &format!("<@{JARVIS_BOT}> ci sei"));
    h.turn("discord", "c3", "done", &owner(), t0, "ci sei");
    h.tick(t0 + 21 * MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "only the message naming our bot: {calls:?}");
    assert!(calls[0].contains(&format!("<@{JARVIS_BOT}> ci sei")), "{}", calls[0]);
    h.done();
}

#[tokio::test]
async fn an_answer_from_one_of_our_bots_means_no_round() {
    let h = H::new("risposta-bot");
    let t0 = day();
    // the answer came from the other account: the twin channel counts
    h.owner_says("c1", t0, "rifai la prova sul PC");
    h.turn("discord", "c1", "done", &owner(), t0, "rifai la prova sul PC");
    h.line("discord:visione", "c1", t0 + 2 * MIN, "Jarvis", "Rifatta: passa.");
    // the answer of the channel bot as the Jarvis account sees it
    h.owner_says("c2", t0, "rifai la prova sul PC");
    h.turn("discord", "c2", "done", &owner(), t0, "rifai la prova sul PC");
    h.line("discord", "c2", t0 + 3 * MIN, &format!("Channel ({CHANNEL_BOT}) bot"), "Rifatta: passa.");
    // nobody answered here
    h.owner_says("c3", t0, "rifai la prova sul server");
    h.turn("discord", "c3", "done", &owner(), t0, "rifai la prova sul server");
    h.tick(t0 + 21 * MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "only the unanswered chat: {calls:?}");
    assert!(calls[0].contains("rifai la prova sul server"), "{}", calls[0]);
    h.done();
}

/// Seen on 07/12: the owner writes in the main channel, our answer opens a thread under the message. The main-channel line stays
/// the «last line without an answer» and its turn lives in the thread, so the beat used to fire a duplicate «I had answered you».
#[tokio::test]
async fn a_main_channel_message_answered_in_a_later_thread_gets_no_round() {
    let h = H::new("risposta-in-thread");
    let t0 = day();
    for chat in ["c1", "c2"] {
        h.owner_says(chat, t0, "manda il report al gruppo");
        h.turn("discord", chat, "done", &owner(), t0, "manda il report al gruppo");
    }
    // c1: the answer lives in a thread born after the message, and the turn too
    {
        let c = h.db.lock().unwrap();
        c.execute("INSERT INTO threads (marker, channel, chat, thread, title, link, origin, created) VALUES ('m1', 'discord', 'c1', 't9', 'x', '', 'o', ?1)", [t0 + MIN]).unwrap();
        c.execute("UPDATE turns SET thread = 't9' WHERE chat = 'c1'", []).unwrap();
        c.execute("INSERT INTO chat_log (channel, chat, thread, t, who, text) VALUES ('discord', 'c1', 't9', ?1, 'Jarvis', 'Fatto.')", [t0 + 2 * MIN]).unwrap();
    }
    h.tick(t0 + 21 * MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "only the chat with no answer anywhere: {calls:?}");
    assert!(calls[0].contains("manda il report al gruppo"), "{}", calls[0]);
    assert_eq!(h.logged("proprietario_battito"), 1);
    h.done();
}

/// A Discord channel that delivers everything: the notices reach `chat_log` through the real delivery of the outbox.
struct Delivers;

#[async_trait::async_trait]
impl jarvis_channels::channel::Channel for Delivers {
    fn name(&self) -> &str {
        "discord"
    }
    async fn start(&self, _: tokio::sync::mpsc::UnboundedSender<jarvis_channels::channel::Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, _: &str, _: &str, _: Option<&str>) -> jarvis_channels::channel::SendResult {
        jarvis_channels::channel::SendResult::ok_id("d1".to_string())
    }
    async fn stop(&self) {}
}

/// 08/12, a client thread: the engine answered «API error 402», the owner's message got only «⏳ Riprendo da solo» notices
/// and then the closing «❌ Non riesco a rispondere». The last line of the chat was ours, so the beat never started. A notice
/// is not an answer: while the resume is scheduled the beat waits, once the resumes are over it starts.
#[tokio::test]
async fn a_resume_notice_is_not_an_answer() {
    let h = H::new("avviso");
    // chat_said keeps two days of chat_log against the real clock: the test's day is yesterday, 11:00 in Rome
    let t0 = (Utc::now().date_naive() - chrono::Days::new(1)).and_hms_opt(10, 0, 0).unwrap().and_utc().timestamp_millis();
    // in a thread, like the client's demo: the notices stay there instead of opening one
    let (chat, thread) = ("1500000000000000001", "1500000000000000002");
    for channel in ["discord", "discord:visione"] {
        h.db.lock().unwrap().execute("INSERT INTO chat_log (channel, chat, thread, t, who, text) VALUES (?1, ?2, ?3, ?4, ?5, 'rifai la prova sul server')", rusqlite::params![channel, chat, thread, t0, OWNER_WHO]).unwrap();
    }
    let id = h.turn("discord", chat, "done", &owner(), t0, "rifai la prova sul server");
    let wake = t0 + 25 * MIN;
    h.db.lock().unwrap().execute("UPDATE turns SET status = 'held', thread = ?1, meta = json_set(meta, '$.wake_at', ?2) WHERE id = ?3", rusqlite::params![thread, wake, id]).unwrap();
    let channels: HashMap<String, Arc<dyn jarvis_channels::channel::Channel>> = HashMap::from([("discord".to_string(), Arc::new(Delivers) as Arc<_>)]);
    let delivery = Outbox::new(h.db.clone(), channels, None);
    let say = |text: &str, origin: String| delivery.enqueue(jarvis_channels::outbox::Message { channel: "discord", chat, thread: Some(thread), text, origin: &origin, media: None });
    say("⏳ Mi sono fermato: errore del motore: Topics: ⚠️ Rate limit. Riprendo da solo fra 5 minuti, da dove ero arrivato (ripresa 1 di 3).", format!("ripresa:{id}"));
    delivery.tick().await;
    // chat_said stamps the real clock: the delivered line goes back to the test's day, two minutes after the message
    h.db.lock().unwrap().execute("UPDATE chat_log SET t = ?1 WHERE t > ?2", [t0 + 2 * MIN, t0 + MIN]).unwrap();
    h.tick(t0 + 21 * MIN).await;
    assert!(h.calls().is_empty(), "a resume is scheduled: the answer is still coming");
    // the resumes are over: the closing line of the service, then the turn fails
    say("❌ Non riesco a rispondere ora: riprova tra qualche minuto.", format!("turno:{id}"));
    delivery.tick().await;
    h.db.lock().unwrap().execute("UPDATE chat_log SET t = ?1 WHERE t > ?2", [t0 + 70 * MIN, t0 + 3 * MIN]).unwrap();
    h.db.lock().unwrap().execute("UPDATE turns SET status = 'failed' WHERE id = ?1", [id]).unwrap();
    let ours: i64 = h.db.lock().unwrap().query_row("SELECT COUNT(*) FROM chat_log WHERE chat = ?1 AND who = 'Sistema'", [chat], |r| r.get(0)).unwrap();
    assert_eq!(ours, 2, "both notices are in the chat log, as the service's");
    h.tick(t0 + 71 * MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(calls[0].contains("«rifai la prova sul server»"), "{}", calls[0]);
    h.done();
}
