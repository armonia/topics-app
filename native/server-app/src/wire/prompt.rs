//! `native/server-prompt` in the server without Bun: the ports of the context
//! assembly and of the message thread, and the service the turn engine uses.

mod context_ports;
mod memory_watch;
mod thread_ports;

use topics_server_prompt::ports::ContextPorts;

use std::sync::{Arc, Weak};

use axum::Router;
use topics_server_core::Ctx;
use topics_server_db::compaction_markers::{insert_compaction_marker_if_new, NewMarker};
use topics_server_db::session_context::get_session_context;
use topics_server_db::SystemEnv;
use topics_server_native_agent::host::NativeAgent;
use topics_server_native_agent::session::CompactNow;
use topics_server_prompt::ports::{CeilingPorts, NativeCompact};
use topics_server_prompt::service::PromptService;
use topics_server_prompt::{context_ceiling_tokens, enforce_context_ceiling, is_card_topic, CeilingOutcome, CLI_COMPACT_TIMEOUT_MS};
use topics_server_providers::{Handler, Provider, SendOptions, StreamEvent};

use crate::App;

/// `resolveTopicCwd` for a route that only has the topic's id.
struct TopicCwd(context_ports::Context);

pub(super) fn topic_cwd(app: &App, topic_id: &str) -> Option<String> {
    let context = &app.services.find::<TopicCwd>()?.0;
    context.resolve_topic_cwd(&context.topic_by_id(topic_id)?)
}

pub fn install(app: &Arc<App>) {
    app.services.put(Arc::new(TopicCwd(context_ports::Context::new(Arc::downgrade(app)))));
    let context = context_ports::Context::new(Arc::downgrade(app));
    let thread = thread_ports::Threads::new(Arc::downgrade(app));
    app.services.put(Arc::new(PromptService::new(Box::new(context), Box::new(thread))));
}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

/// Bun arms one timer here, the hourly footprint watch: it files a card through
/// the task service, works on macOS only and stays off under `TOPICS_E2E`.
pub fn start(app: &Arc<App>) {
    if cfg!(target_os = "macos") && std::env::var("TOPICS_E2E").as_deref() != Ok("1") {
        memory_watch::start(app);
    }
}

/// The app, while the server is up.
pub(super) fn upgrade(app: &Weak<App>) -> Option<Arc<App>> {
    app.upgrade()
}

struct Ceiling {
    app: Arc<App>,
    provider: Arc<dyn Provider>,
    topic_id: Option<String>,
}

impl CeilingPorts for Ceiling {
    fn used_tokens(&self, session_key: &str) -> Result<Option<f64>, String> {
        self.app
            .ctx
            .db
            .read_blocking(|db| Ok(get_session_context(db, session_key).map(|c| c.map(|c| c.used_tokens))))
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())
    }

    fn insert_compaction_marker(&self, session_key: &str, topic_id: Option<&str>, pre_tokens: f64, post_tokens: Option<f64>) -> Result<(), String> {
        let marker = NewMarker {
            session_key: session_key.to_string(),
            topic_id: topic_id.map(str::to_string).or_else(|| self.topic_id.clone()),
            after_message_id: None,
            trigger: "auto".into(),
            pre_tokens: Some(pre_tokens),
            post_tokens,
        };
        let db = self.app.ctx.db.clone();
        tokio::task::block_in_place(|| tokio::runtime::Handle::current().block_on(db.write(move |db| Ok(insert_compaction_marker_if_new(db, &SystemEnv, &marker).map(|_| ())))))
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())
    }

    fn provider_name(&self) -> String {
        self.provider.name().to_string()
    }

    /// Only the native engine compacts on request; `Provider` does not carry
    /// that call, so the live one is asked to the agent.
    fn compact_now(&self, session_key: &str) -> Option<Result<NativeCompact, String>> {
        if self.provider.name() != "topics" {
            return None;
        }
        let Some(engine) = self.app.services.find::<NativeAgent>().and_then(|agent| agent.current()) else {
            return Some(Err("not wired: server-native-agent::NativeAgent".into()));
        };
        Some(tokio::task::block_in_place(|| engine.compact_now(session_key)).map(|done| match done {
            CompactNow::Compacted { before, after } => NativeCompact { compacted: true, before: before as f64, after: Some(after as f64) },
            CompactNow::Nothing { before } => NativeCompact { compacted: false, before: before as f64, after: None },
            CompactNow::Busy => NativeCompact { compacted: false, before: 0.0, after: None },
        }))
    }

    async fn compact_cli(&self, session_key: &str, timeout_ms: u64) -> bool {
        let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
        let tx = std::sync::Mutex::new(Some(tx));
        let handler: Handler = Arc::new(move |event: StreamEvent| {
            let ok = match event {
                StreamEvent::Done { .. } => true,
                StreamEvent::Error { .. } | StreamEvent::Aborted { .. } => false,
                _ => return,
            };
            if let Some(tx) = tx.lock().unwrap_or_else(|p| p.into_inner()).take() {
                let _ = tx.send(ok);
            }
        });
        let turn = async {
            if self.provider.send_chat(session_key, "/compact", handler, SendOptions::default()).await.is_err() {
                return false;
            }
            rx.await.unwrap_or(false)
        };
        tokio::time::timeout(std::time::Duration::from_millis(timeout_ms), turn).await.unwrap_or(false)
    }
}

/// `enforceContextCeiling`, before a card turn: compacts the session when it is
/// past the ceiling. The caller adds the delegation nudge on `Nudge`.
#[allow(dead_code)] // for the turn engine (`wire/chat_api/turn.rs`)
pub(crate) async fn enforce_ceiling(app: &Arc<App>, provider: Arc<dyn Provider>, session_key: &str, topic_id: Option<&str>) -> Result<CeilingOutcome, String> {
    let id = topic_id.map(str::to_string);
    let card = match &id {
        Some(topic) => {
            let topic = topic.clone();
            app.ctx.db.read(move |db| Ok(is_card_topic(db, Some(&topic)))).await.map_err(|e| e.to_string())?
        }
        None => false,
    };
    let ports = Ceiling { app: app.clone(), provider, topic_id: id };
    let ceiling = context_ceiling_tokens(std::env::var("TOPICS_CONTEXT_CEILING_TOKENS").ok().as_deref());
    enforce_context_ceiling(&ports, card, session_key, topic_id, ceiling, CLI_COMPACT_TIMEOUT_MS).await
}
