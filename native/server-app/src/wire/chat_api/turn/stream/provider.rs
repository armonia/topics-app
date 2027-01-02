//! The stream and the engine behind a turn: started, followed, stopped, held.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Waker};

use serde_json::{Value};
use topics_server_chat_api::api::TurnMessage;
use topics_server_fleet::api::commands::{NewShell};
use topics_server_shared::server::provider_hold::{HoldRequest, ProviderHolds};

use super::super::ports::{lock, skipped, Ports};
use crate::wire::fleet::processes;
use super::*;

impl Ports {
    pub(super) fn start_stream(&self, session_key: &str, message_id: &str, survives_restart: bool, broker_keeps: bool) {
        let inbox = lock(&self.live).inbox.clone();
        let abort = inbox.map(|inbox| {
            Arc::new(move || {
                let _ = inbox.send(TurnMessage::ExternalAbort);
            }) as Arc<dyn Fn() + Send + Sync>
        });
        self.thread("start stream", |t| {
            self.prompt.streams().start_stream(t, session_key, message_id, abort, survives_restart, broker_keeps);
            Ok(())
        });
    }

    pub(super) fn update_stream_content(&self, session_key: &str, content: &str, thinking: &str) {
        // Before the row's own copy: whoever reads the row and then this finds it at least as far on.
        self.prompt.streams().update_stream_content(self.now(), session_key, content, thinking);
        let mut unsaved = lock(&self.body.unsaved);
        unsaved.content = content.to_string();
        unsaved.thinking = thinking.to_string();
    }

    pub(super) fn provider_resync(&self, session_key: &str) {
        let Some(provider) = self.provider() else { return };
        let key = session_key.to_string();
        tokio::spawn(async move {
            if provider.resync_stream(&key).await {
                eprintln!("[StreamWS] Resync issued for {key}: recovering the stream if it was detached");
            }
        });
    }

    pub(super) fn provider_unregister_handler(&self, session_key: &str) {
        let (provider, handler) = {
            let live = lock(&self.live);
            (live.provider.clone(), live.handler.clone())
        };
        if let Some(provider) = provider {
            provider.unregister_stream_handler(session_key, handler.as_ref());
        }
    }

    pub(super) fn provider_abort(&self, session_key: &str, reason: &str) {
        if let Some(stop) = self.stop_of(session_key, reason) {
            tokio::spawn(stop);
        }
    }

    /// The Stop of the route reaches the provider before the route answers. Left to a task, on
    /// a loaded computer it could run after the message sent next, and stop that one.
    /// Not for a stream's own clocks: the provider may call the stream back, which they hold.
    pub(in crate::wire::chat_api::turn) fn provider_abort_now(&self, session_key: &str, reason: &str) {
        let Some(mut stop) = self.stop_of(session_key, reason) else { return };
        if stop.as_mut().poll(&mut Context::from_waker(Waker::noop())).is_pending() {
            tokio::spawn(stop);
        }
    }

    fn stop_of(&self, session_key: &str, reason: &str) -> Option<Pin<Box<dyn Future<Output = ()> + Send>>> {
        let provider = self.provider()?;
        let (reason, key) = (abort_reason(reason), session_key.to_string());
        Some(Box::pin(async move {
            if let Err(error) = provider.abort(&key, None, reason).await {
                eprintln!("[chat] abort of {key} failed: {error}");
            }
        }))
    }

    pub(super) fn set_provider_hold(&self, hold: Value) {
        let Some(holds) = self.app.services.find::<ProviderHolds>() else { return skipped("server-shared::ProviderHolds") };
        let request = HoldRequest {
            until_ms: hold["untilMs"].as_f64().unwrap_or_default(),
            window: hold["window"].as_str().unwrap_or_default(),
            reason: hold["reason"].as_str().unwrap_or_default(),
            provider: hold["provider"].as_str(),
        };
        holds.set_provider_hold(request, holds.now());
    }

    pub(super) fn register_shell(&self, shell: Value) {
        let Some(commands) = self.commands() else { return };
        let text = |name: &str| shell[name].as_str().map(str::to_string);
        let id = commands.register_background_shell(NewShell {
            session_key: text("sessionKey").unwrap_or_default(),
            topic_id: text("topicId"),
            shell_id: text("shellId").unwrap_or_default(),
            command: text("command").unwrap_or_default(),
            cwd: text("cwd").unwrap_or_default(),
            owner_pid: shell["ownerPid"].as_u64().and_then(|p| u32::try_from(p).ok()),
            output_path: text("outputPath"),
        });
        // Its process is there now: looked up at once, not at the detector's next pass.
        processes::resolve_shell(commands, id);
    }
}
