//! What a turn tells its provider: the message and the options `POST /api/chat`
//! ends in, read by a provider that only writes them down.

use std::sync::atomic::{AtomicU64, Ordering};

use topics_server_browser_api::async_trait;
use topics_server_providers::api::{Capability, ChatMessage, CompletionOptions, CompletionResult, ContextStrategy, ProviderError, SendOptions, SendOutcome};
use topics_server_providers::registry::config::ProviderConfig;
use topics_server_providers::registry::ports::{ProviderFactory, ProviderHolds, RegistrySettings};
use topics_server_providers::registry::Registry;

use super::*;
use crate::wire::chat::route;

const RULES: &str = "RULE-OF-THE-PERSON: answer in one line";

/// An engine that keeps nothing but what it was sent.
struct Recorder {
    name: String,
    sent: Arc<Mutex<Vec<(String, Value)>>>,
    epoch: Arc<AtomicU64>,
    /// Said by the next turn instead of an answer.
    fails: Arc<Mutex<Option<&'static str>>>,
}

#[async_trait]
impl Provider for Recorder {
    fn name(&self) -> &str {
        &self.name
    }
    fn capabilities(&self) -> &[Capability] {
        &[Capability::Streaming]
    }
    fn context_strategy(&self) -> Option<ContextStrategy> {
        Some(ContextStrategy::InlineSystem)
    }
    fn connected(&self) -> bool {
        true
    }
    fn start(&self) {}
    async fn send_chat(&self, _: &str, message: &str, handler: Handler, options: SendOptions) -> Result<SendOutcome, ProviderError> {
        lock(&self.sent).push((message.to_string(), serde_json::to_value(&options).expect("options")));
        handler.event(StreamEvent::TextDelta { text: "ok".into(), full_text: "ok".into() });
        let failure = lock(&self.fails).take();
        handler.event(match failure {
            Some(error) => StreamEvent::Error { error: error.into() },
            None => StreamEvent::Done { message: None },
        });
        Ok(SendOutcome::default())
    }
    async fn complete(&self, _: Vec<ChatMessage>, _: CompletionOptions) -> Result<CompletionResult, ProviderError> {
        Ok(CompletionResult::default())
    }
    fn context_epoch(&self, _: &str) -> Option<u64> {
        (self.name == "topics").then(|| self.epoch.load(Ordering::SeqCst))
    }
}

/// The recorder as the only engine there is.
#[derive(Default)]
struct Only {
    sent: Arc<Mutex<Vec<(String, Value)>>>,
    epoch: Arc<AtomicU64>,
    fails: Arc<Mutex<Option<&'static str>>>,
}

impl ProviderFactory for Only {
    fn create(&self, config: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
        Ok(Arc::new(Recorder { name: config.provider_name(), sent: self.sent.clone(), epoch: self.epoch.clone(), fails: self.fails.clone() }))
    }
    fn update(&self, _: &Arc<dyn Provider>, _: &ProviderConfig) -> Result<(), String> {
        Ok(())
    }
}

impl RegistrySettings for Only {
    fn ai_provider(&self) -> Option<String> {
        None
    }
    fn agent_runtime(&self) -> String {
        "topics".into()
    }
}

impl ProviderHolds for Only {
    fn is_held(&self, _: &str) -> bool {
        false
    }
}

struct Chat {
    app: Arc<App>,
    engine: Arc<Only>,
}

impl Chat {
    /// A chat on `provider`, for a person with global rules and one skill.
    async fn on(provider: &str, name: &str) -> Self {
        let app = crate::wire::nodes::test_app(name);
        let claude = app.ctx.home.join(".claude");
        std::fs::create_dir_all(claude.join("skills/recap")).expect("skills");
        std::fs::write(claude.join("CLAUDE.md"), RULES).expect("rules");
        std::fs::write(claude.join("skills/recap/SKILL.md"), "---\nname: recap\ndescription: sums up\n---\nSum up.").expect("skill");
        let engine = Arc::new(Only::default());
        let registry = Arc::new(Registry::new(engine.clone(), engine.clone(), engine.clone()));
        registry.register(&ProviderConfig::new(if provider == "topics" { "native" } else { provider })).expect("provider");
        app.services.swap(registry);
        let row = format!(
            "INSERT INTO topics (id, name, slug, session_key, provider, system_prompt, created_at, updated_at) VALUES ('t', 'Chat', 't', 'topic:t', '{provider}', 'PROMPT-OF-THE-CHAT', 'x', 'x')"
        );
        app.ctx.db.write(move |db| db.execute_batch(&row)).await.expect("topic");
        Self { app, engine }
    }

    /// One whole turn; what the engine was sent.
    async fn say(&self, text: &str) -> (String, Value) {
        self.say_in(text, "full").await
    }

    async fn say_in(&self, text: &str, mode: &str) -> (String, Value) {
        let before = lock(&self.engine.sent).len();
        let body = json!({ "sessionKey": "topic:t", "messages": [{ "role": "user", "content": text }], "contextMode": mode });
        let response = route::post(&self.app, "/api/chat", body.to_string()).await.expect("route");
        let _ = route::drain(response.into_body()).await;
        let streams = self.app.services.get::<topics_server_prompt::service::PromptService>();
        // Long, for a busy machine.
        for _ in 0..2400 {
            if lock(&self.engine.sent).len() > before && streams.streams().is_streaming("topic:t").is_none() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(streams.streams().is_streaming("topic:t").is_none(), "the turn of «{text}» never ended");
        let sent = lock(&self.engine.sent);
        assert_eq!(sent.len(), before + 1, "one send for «{text}»");
        sent[before].clone()
    }
}

/// @covers NATIVE-SKILL-01
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_rules_and_the_skills_of_the_person_reach_the_native_engine() {
    let chat = Chat::on("topics", "context-stable").await;
    let (_, options) = chat.say("hello").await;
    let stable = options["stableContext"].as_str().unwrap_or_else(|| panic!("no stable context: {options}"));
    assert!(stable.contains(RULES) && stable.contains("recap"), "{stable}");
}

/// @covers CMDUI-09
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_skill_travels_bare_with_its_context_beside_it() {
    for provider in ["topics", "claude-code"] {
        let chat = Chat::on(provider, &format!("context-slash-{provider}")).await;
        let (message, options) = chat.say("/recap").await;
        assert!(message.starts_with("/recap"), "{provider}: {message}");
        let beside = options["slashContext"].as_str().unwrap_or_else(|| panic!("{provider}: no slash context: {options}"));
        assert!(beside.starts_with("<context>") && beside.contains("PROMPT-OF-THE-CHAT"), "{provider}: {beside}");
        // A path is not a command: its context stays in front of it.
        let (message, options) = chat.say("/etc/hosts").await;
        assert!(options["slashContext"].is_null(), "{provider}: {options}");
        assert!(message.ends_with("/etc/hosts"), "{provider}: {message}");
    }
}

/// The dispatcher resumes a card lean. Its session leaves memory after an hour
/// without turns: from then on the card worked with no rules at all.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_lean_resume_brings_the_rules_back_when_the_session_is_new() {
    let chat = Chat::on("topics", "context-lean").await;
    let first = chat.say("one").await;
    let held = chat.say_in("carry on", "lean").await;
    assert_eq!(held.1["stableContext"], first.1["stableContext"]);
    assert!(!held.0.contains(RULES), "{held:?}");

    chat.engine.epoch.fetch_add(1, Ordering::SeqCst);
    let resumed = chat.say_in("carry on", "lean").await;
    let stable = resumed.1["stableContext"].as_str().unwrap_or_else(|| panic!("no rules on the resume: {resumed:?}"));
    assert!(stable.contains(RULES) && stable.contains("recap"), "{stable}");
}

/// Whether a send carried the context of the chat, in front of its words or beside them.
fn carried((message, options): &(String, Value)) -> bool {
    message.contains("PROMPT-OF-THE-CHAT") || options["slashContext"].as_str().is_some_and(|c| c.contains("PROMPT-OF-THE-CHAT"))
}

/// @covers CTX-DEDUP-01, CTX-DEDUP-02, CTX-STABLE-02
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_context_goes_once_and_again_when_the_engine_lost_the_conversation() {
    let chat = Chat::on("topics", "context-dedup").await;
    let first = chat.say("one").await;
    assert!(carried(&first), "{first:?}");
    let second = chat.say("two").await;
    assert_eq!(second.0, "two");
    // The system prompt keeps the copy the conversation started with, at every turn.
    std::fs::write(chat.app.ctx.home.join(".claude/CLAUDE.md"), "NEW-RULE").expect("rules");
    let third = chat.say("three").await;
    assert_eq!(third.1["stableContext"], first.1["stableContext"]);
    assert!(third.0.contains("NEW-RULE") && !carried(&third), "{third:?}");

    // Evicted or reset: the engine rebuilds the conversation, without the context.
    chat.engine.epoch.fetch_add(1, Ordering::SeqCst);
    let fourth = chat.say("four").await;
    assert!(carried(&fourth), "{fourth:?}");
    assert!(fourth.1["stableContext"].as_str().is_some_and(|c| c.contains("NEW-RULE")), "{fourth:?}");

    // A compaction takes the context away with the turns it folds.
    let marker = "INSERT INTO compaction_markers (id, session_key, trigger, created_at) VALUES ('m', 'topic:t', 'auto', 'x')";
    chat.app.ctx.db.write(|db| db.execute_batch(marker)).await.expect("marker");
    let fifth = chat.say("five").await;
    assert!(carried(&fifth), "{fifth:?}");
    assert!(!carried(&chat.say("six").await));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_failed_turn_gives_the_context_back_unless_the_engine_still_holds_it() {
    for (provider, again) in [("claude-code", true), ("topics", false)] {
        let chat = Chat::on(provider, &format!("context-failed-{provider}")).await;
        *lock(&chat.engine.fails) = Some("RATE_LIMIT");
        assert!(carried(&chat.say("one").await), "{provider}");
        assert_eq!(carried(&chat.say("two").await), again, "{provider}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cli_session_that_dies_under_a_message_has_the_whole_context_ready() {
    let chat = Chat::on("claude-code", "context-fallback").await;
    let session = |id: &str| format!("INSERT OR REPLACE INTO claude_code_sessions (session_key, claude_session_id, created_at, updated_at) VALUES ('topic:t', '{id}', 1, 1)");
    let row = session("s1");
    chat.app.ctx.db.write(move |db| db.execute_batch(&row)).await.expect("session");
    let first = chat.say("one").await;
    assert!(carried(&first) && first.1["resetFallbackContent"].is_null(), "{first:?}");

    let second = chat.say("two").await;
    assert_eq!(second.0, "two");
    let whole = second.1["resetFallbackContent"].as_str().unwrap_or_default();
    assert!(whole.contains("PROMPT-OF-THE-CHAT") && whole.ends_with("two"), "{second:?}");
    let skill = chat.say("/recap").await;
    assert!(skill.0 == "/recap" && skill.1["slashContext"].is_null(), "{skill:?}");
    assert!(skill.1["resetFallbackSlashContext"].as_str().is_some_and(|c| c.contains("PROMPT-OF-THE-CHAT")), "{skill:?}");

    // `/clear` and a new session: nothing of the old one counts.
    let row = session("s2");
    chat.app.ctx.db.write(move |db| db.execute_batch(&row)).await.expect("session");
    assert!(carried(&chat.say("three").await));
}

/// A card resumed lean on a CLI whose session is gone worked with no rules at all.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_lean_resume_on_a_new_cli_session_brings_the_whole_context() {
    let chat = Chat::on("claude-code", "context-lean-cli").await;
    let row = "INSERT INTO claude_code_sessions (session_key, claude_session_id, created_at, updated_at) VALUES ('topic:t', 's1', 1, 1)";
    chat.app.ctx.db.write(move |db| db.execute_batch(row)).await.expect("session");
    assert!(carried(&chat.say("one").await));
    assert!(!carried(&chat.say_in("carry on", "lean").await), "the session still holds it");

    chat.app.ctx.db.write(|db| db.execute_batch("DELETE FROM claude_code_sessions")).await.expect("gone");
    let resumed = chat.say_in("carry on", "lean").await;
    assert!(carried(&resumed), "{resumed:?}");
}
