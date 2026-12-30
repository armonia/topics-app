// The final answer of a turn that showed progress first was written over that message: an edit notifies nobody, so
// whoever waited for it could believe there was no answer. Past a minute from the first progress it must leave as a
// new message, on every channel.
// The module is shared with the steer tests; this file uses only its fake Topics.
mod steer_fake;

use jarvis_channels::channel::{Capabilities, Channel, Inbound, SendResult};
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::Rules;
use jarvis_channels::store;
use jarvis_channels::turn::{Meta, Submit, TurnConfig, TurnQueue};
use serde_json::json;
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use steer_fake::{Knobs, answer, fake_topics, texts, wait_for};

/// A channel that edits: every progress write (handle edited, text) and every removed message is recorded. Its removal
/// does nothing, which is also what a failed removal looks like to the service.
#[derive(Default, Clone)]
struct Seen {
    progress: Arc<Mutex<Vec<(Option<String>, String)>>>,
    removed: Arc<Mutex<Vec<String>>>,
}

struct Fake(&'static str, Seen);

#[async_trait::async_trait]
impl Channel for Fake {
    fn name(&self) -> &str {
        self.0
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities { edits: true, ..Default::default() }
    }
    async fn start(&self, _: tokio::sync::mpsc::UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, _: &str, _: &str, _: Option<&str>) -> SendResult {
        SendResult::ok_id("sent")
    }
    async fn progress(&self, _chat: &str, _thread: Option<&str>, handle: Option<&str>, text: &str) -> Option<String> {
        self.1.progress.lock().unwrap().push((handle.map(str::to_string), text.to_string()));
        Some("p1".into())
    }
    async fn progress_end(&self, _chat: &str, _thread: Option<&str>, handle: &str) {
        self.1.removed.lock().unwrap().push(handle.to_string());
    }
    async fn stop(&self) {}
}

/// One owner turn whose first progress is `age_ms` old when the answer comes. Returns what the channel saw and the
/// answers queued as new messages.
async fn turn(dir: &std::path::Path, channel: &'static str, age_ms: i64) -> (Seen, Vec<String>) {
    let knobs = Knobs::default();
    let release = Arc::clone(&knobs.release);
    let (url, _took) = fake_topics(knobs);
    std::fs::write(dir.join("engine.json"), json!({"agents": {"main": {"workspace": dir.display().to_string()}}, "topics": url}).to_string()).unwrap();
    let db = store::open(dir.join(format!("{channel}-{age_ms}.sqlite")).to_str().unwrap()).unwrap();
    let seen = Seen::default();
    let channels: HashMap<String, Arc<dyn Channel>> = HashMap::from([(channel.to_string(), Arc::new(Fake(channel, seen.clone())) as Arc<dyn Channel>)]);
    let outbox = Arc::new(Outbox::new(db.clone(), channels, None));
    let queue = TurnQueue::new(db.clone(), outbox, TurnConfig { cmd: vec![], max_seconds: 60 }, Rules::default());
    let meta = Meta { agent: "main".into(), owner: true, sender_id: "7".into(), ..Default::default() };
    queue.submit(Submit { key: format!("{channel}:dm:{age_ms}"), channel, chat: "100", thread: None, chat_type: "dm", text: "a che punto siamo?", meta });
    wait_for("the progress message in the chat", || !seen.progress.lock().unwrap().is_empty()).await;
    queue.set_clock(Some(store::now_ms() + age_ms));
    release.store(true, Ordering::SeqCst);
    queue.idle().await;
    let queued = texts(&db, "SELECT text FROM outbox WHERE chat = '100' AND origin LIKE 'turno:%' AND status = 'pending'");
    (seen, queued)
}

/// @covers CHANNELS-STEER-02
#[tokio::test(flavor = "multi_thread")]
async fn an_answer_more_than_a_minute_after_the_first_progress_rings_on_every_channel() {
    let dir = std::env::temp_dir().join(format!("jc-progress-answer-rings-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    // SAFETY: one test in this file, set before any queue starts a thread that reads it
    unsafe { std::env::set_var("JARVIS_CHANNELS_HOME", &dir) };
    for channel in ["discord", "whatsapp", "telegram"] {
        let edited = |s: &Seen| s.progress.lock().unwrap().iter().any(|(h, t)| h.is_some() && t == &answer(1));

        let (seen, queued) = turn(&dir, channel, 90_000).await;
        assert!(!edited(&seen), "{channel}: a late answer became an edit, which notifies nobody");
        assert_eq!(*seen.removed.lock().unwrap(), ["p1"], "{channel}: the progress message is removed");
        assert_eq!(queued, [answer(1)], "{channel}: the answer leaves once, as a new message");

        let (seen, queued) = turn(&dir, channel, 0).await;
        assert!(edited(&seen), "{channel}: a quick answer still edits the progress message");
        assert!(seen.removed.lock().unwrap().is_empty(), "{channel}");
        assert!(queued.is_empty(), "{channel}: no second copy of the edited answer: {queued:?}");
    }
    std::fs::remove_dir_all(&dir).ok();
}
