//! The wake of a chat through the server's own chat route, without a socket
//! (`server/mail/waits/chat-wake.ts` calls the router the same way).

use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::http::Request;
use axum::Router;
use http_body_util::BodyExt;
use serde_json::Value;
use tower::ServiceExt;

use super::waits::wake::{chat_wake, ChatWakeTarget, ChatWakeTiming, Wake};
use crate::ports::{BoxFuture, ChatReply, ChatWakePorts};

const MAX_REFUSAL: usize = 64 * 1024;

/// A question about a session key.
pub type Ask = Arc<dyn Fn(&str) -> bool + Send + Sync>;

/// What the server knows of a chat. No default: a door that does not know who is
/// busy posts to a busy chat on every round.
#[derive(Clone)]
pub struct ChatState {
    pub open: Ask,
    /// A turn in flight: the chat route would answer 409.
    pub busy: Ask,
    pub provider_held: Ask,
    /// The route answered 503: the provider of this chat is not connected.
    pub unavailable: Arc<dyn Fn(&str) + Send + Sync>,
}

struct Door<S> {
    router: Router<S>,
    state: S,
    caller: topics_server_core::Caller,
    chat: ChatState,
}

impl<S: Clone + Send + Sync + 'static> ChatWakePorts for Door<S> {
    fn chat_open(&self, session_key: &str) -> bool {
        (self.chat.open)(session_key)
    }

    fn is_busy(&self, session_key: &str) -> bool {
        (self.chat.busy)(session_key)
    }

    fn provider_held(&self, session_key: &str) -> bool {
        (self.chat.provider_held)(session_key)
    }

    fn post_chat<'a>(&'a self, key: String, body: Value) -> BoxFuture<'a, Option<ChatReply>> {
        Box::pin(async move {
            let mut request = Request::post("/api/chat")
                .header("content-type", "application/json")
                .header("x-idempotency-key", key)
                .body(Body::from(body.to_string()))
                .ok()?;
            request.extensions_mut().insert(self.caller.clone());
            let response = self.router.clone().with_state(self.state.clone()).oneshot(request).await.ok()?;
            let status = response.status().as_u16();
            if status == 503 {
                if let Some(chat) = body.get("sessionKey").and_then(Value::as_str) {
                    (self.chat.unavailable)(chat);
                }
            }
            let mut answer = response.into_body();
            if status == 409 {
                let body: Bytes = axum::body::to_bytes(answer, MAX_REFUSAL).await.unwrap_or_default();
                let code = serde_json::from_slice::<Value>(&body).ok().and_then(|v| v.get("code").cloned());
                return Some(ChatReply { status, code, stream: None });
            }
            let (send, stream) = tokio::sync::mpsc::channel(1);
            // The turn runs inside the stream: it has to be read for the turn to go on.
            tokio::spawn(async move {
                while let Some(Ok(_)) = answer.frame().await {
                    let _ = send.try_send(());
                }
            });
            Some(ChatReply { status, code: None, stream: Some(stream) })
        })
    }

    fn log(&self, message: &str) {
        println!("[mail-wait] {message}");
    }
}

/// One turn for a chat, keyed by the wait (or rule action) id.
pub async fn wake_through_router<S: Clone + Send + Sync + 'static>(
    router: Router<S>,
    state: S,
    caller: topics_server_core::Caller,
    chat: ChatState,
    target: &ChatWakeTarget,
) -> Wake {
    let door = Door { router, state, caller, chat };
    chat_wake(&door, &ChatWakeTiming::default(), target).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::post;

    async fn wake(answer: (StatusCode, &'static str), open: bool) -> Wake {
        wake_of(answer, open, false, false).await
    }

    async fn wake_of(answer: (StatusCode, &'static str), open: bool, busy: bool, held: bool) -> Wake {
        let router: Router<()> = Router::new().route(
            "/api/chat",
            post(move |headers: HeaderMap| async move {
                assert_eq!(headers["x-idempotency-key"], "mail-wait:w1");
                answer
            }),
        );
        let target = ChatWakeTarget { id: "w1".into(), owner_id: "topic:a".into(), wake_text: Some("text".into()) };
        let chat = ChatState { open: Arc::new(move |_: &str| open), busy: Arc::new(move |_: &str| busy), provider_held: Arc::new(move |_: &str| held), unavailable: Arc::new(|_| {}) };
        wake_through_router(router, (), topics_server_core::Caller::unknown(), chat, &target).await
    }

    #[tokio::test]
    async fn the_answer_of_the_chat_route_decides_the_wake() {
        assert_eq!(wake((StatusCode::OK, "data"), true).await, Wake::Done);
        assert_eq!(wake((StatusCode::CONFLICT, r#"{"code":"duplicate_message"}"#), true).await, Wake::Done);
        // A route nobody serves yet leaves the wake owed.
        assert_eq!(wake((StatusCode::NOT_IMPLEMENTED, ""), true).await, Wake::Retry);
        assert_eq!(wake((StatusCode::OK, ""), false).await, Wake::Gone);
        // Last: the wake is then not posted again for a while.
        assert_eq!(wake((StatusCode::CONFLICT, r#"{"code":"stream_in_flight"}"#), true).await, Wake::Retry);
    }

    /// The route here would answer `Done`: `Retry` says it was not asked.
    #[tokio::test]
    async fn a_busy_chat_or_a_held_provider_is_not_posted_to() {
        assert_eq!(wake_of((StatusCode::OK, "data"), true, true, false).await, Wake::Retry);
        assert_eq!(wake_of((StatusCode::OK, "data"), true, false, true).await, Wake::Retry);
    }
}
