//! The chat routes: `native/server-chat-api`. Only what that crate answers in
//! full with `Ctx` alone is claimed; every other chat route stays in Bun.

use axum::Router;
use topics_server_chat_api::api;
use topics_server_core::{Ctx, Slice};

#[derive(Default)]
pub struct ChatApi;

impl Slice for ChatApi {
    fn id(&self) -> &str {
        "chat-api"
    }

    fn router(&self) -> Router<Ctx> {
        api::sessions_router()
    }
}
