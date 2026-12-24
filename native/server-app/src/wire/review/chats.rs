//! `ports::ci`: the chats that wait on a pull request.

use topics_server_attention::api::{ChatWakeTarget, Wake};
use topics_server_attention::post::chat_door::wake_through_router;
use topics_server_core::{Caller, Role};
use topics_server_fleet::primary::role::PrimaryRole;
use topics_server_shared::server::quiet_mode::quiet_skip;

use super::*;

/// The name Bun gives to every wake at `whenResumeAllowed`.
const WAKES: &str = "chat wakes (owed answers, process exits, mail, sub-agents, card outcomes, goals)";

/// One turn through the chat route, keyed by the wait: a wake sent twice is one turn.
pub(super) async fn wake_through(routes: Router<Ctx>, ctx: Ctx, open: bool, target: &ChatWakeTarget) -> ci::Wake {
    let owner = Caller { role: Some(Role::Owner), address: std::net::Ipv4Addr::LOCALHOST.into(), via_tunnel: false, ..Caller::unknown() };
    match wake_through_router(routes, ctx, owner, Arc::new(move |_: &str| open), target).await {
        Wake::Done => ci::Wake::Done,
        Wake::Retry => ci::Wake::Retry,
        Wake::Gone => ci::Wake::Gone,
    }
}

impl ci::Chats for ReviewHost {
    // A chat that cannot be read counts as open: a wait is never cancelled by a failure.
    asynk!(fn is_open<'a>(&'z self, session_key: &'a str) -> bool {
        let key = session_key.to_string();
        let archived = self.read(move |db| db.query_row("SELECT archived FROM topics WHERE session_key = ?1", [key], |r| r.get::<_, i64>(0)).optional()).await;
        match archived {
            Ok(row) => row == Some(0),
            Err(_) => true,
        }
    });
    // Only where Bun allows a resume: not on a quiet copy, only on the primary.
    asynk!(fn wake<'a, 'b, 'c>(&'z self, wait_id: &'a str, session_key: &'b str, text: Option<&'c str>) -> ci::Got<ci::Wake> {
        let Some(app) = self.0.app.upgrade() else { return Ok(ci::Wake::Retry) };
        let env = topics_server_shared::api::process_env();
        if quiet_skip(WAKES, &env) || app.services.find::<PrimaryRole>().is_some_and(|role| !role.is_primary()) {
            return Ok(ci::Wake::Retry);
        }
        let key = session_key.to_string();
        // An error is tried again; only a chat read as closed drops its wait.
        let archived = self.read(move |db| db.query_row("SELECT archived FROM topics WHERE session_key = ?1", [key], |r| r.get::<_, Option<i64>>(0)).optional()).await?;
        let open = archived.is_some_and(|archived| archived.unwrap_or(0) == 0);
        let target = ChatWakeTarget { id: wait_id.into(), owner_id: session_key.into(), wake_text: text.map(str::to_string) };
        Ok(wake_through(app.router(), app.ctx.clone(), open, &target).await)
    });
}
