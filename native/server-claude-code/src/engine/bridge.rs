//! The engine's ports answered by the bridge area: the broker client and the
//! offset rules of its cursor.

use crate::api::{AttachResult, Error, SessionHandlers, SessionInfo, SpawnOpts, Task};
use crate::bridge::cursor::{abandon_rewind, admit_frame, tail_plan, BrokerCursor, Tail};
use crate::bridge::AiBridgeClient;
use crate::ports::engine::{Cursor, CursorRules, EngineBroker, Spawned, TailClose};

impl EngineBroker for AiBridgeClient {
    fn register_handlers(&self, id: &str, handlers: std::sync::Arc<dyn SessionHandlers>) {
        AiBridgeClient::register_handlers(self, id, handlers);
    }

    fn unregister(&self, id: &str) {
        AiBridgeClient::unregister(self, id);
    }

    fn spawn_child<'a>(&'a self, id: &'a str, opts: SpawnOpts) -> Task<'a, Result<Spawned, Error>> {
        Box::pin(async move {
            let ack = AiBridgeClient::spawn(self, id, opts).await?;
            Ok(Spawned { pid: ack.pid, resumed: ack.resumed })
        })
    }

    fn attach_from<'a>(&'a self, id: &'a str, from: u64, attempts: Option<u32>) -> Task<'a, Result<AttachResult, Error>> {
        Box::pin(async move { Ok(AiBridgeClient::attach(self, id, from, attempts).await?) })
    }

    fn attach_whole<'a>(&'a self, id: &'a str, from: u64, attempts: Option<u32>) -> Task<'a, Result<AttachResult, Error>> {
        Box::pin(async move { Ok(AiBridgeClient::attach_whole(self, id, from, attempts).await?) })
    }

    fn attach_live<'a>(&'a self, id: &'a str, attempts: Option<u32>) -> Task<'a, Result<(AttachResult, u64), Error>> {
        Box::pin(async move { Ok(AiBridgeClient::attach_live(self, id, attempts).await?) })
    }

    fn peek_sessions(&self) -> Task<'_, Result<Vec<SessionInfo>, Error>> {
        Box::pin(async move { Ok(AiBridgeClient::peek_sessions(self).await?) })
    }

    fn send_write(&self, id: &str, data: &str, mark: Option<&str>) -> Result<(), Error> {
        Ok(self.write_stdin(id, data, mark)?)
    }

    fn send_signal(&self, id: &str, signal: &str) -> Result<(), Error> {
        Ok(AiBridgeClient::send_signal(self, id, signal)?)
    }

    fn send_kill(&self, id: &str) {
        self.kill_session(id);
    }

    fn detach(&self, id: &str) {
        AiBridgeClient::detach(self, id);
    }

    fn daemon_pid(&self) -> Option<i64> {
        AiBridgeClient::daemon_pid(self)
    }

    fn on_reconnect(&self, callback: Box<dyn Fn() + Send + Sync>) -> Box<dyn FnOnce() + Send> {
        Box::new(AiBridgeClient::on_reconnect(self, callback))
    }
}

/// `claude/broker-cursor.ts`, from the bridge area.
pub struct BridgeCursor;

fn broker_cursor(c: &Cursor) -> BrokerCursor {
    BrokerCursor {
        session_key: c.session_key.clone(),
        consumed_offset: c.consumed_offset,
        alive: c.alive,
        replay_mute: c.replay_mute,
        rewind_from: c.rewind_from,
        rewind_lost: c.rewind_lost,
        aborting: c.aborting,
        stopped_exit: c.stopped,
        attach_pending: c.attach_pending,
        reattach_live: c.reattach_live,
        exit_tail: None,
        rewinding: None,
    }
}

fn keep(c: &mut Cursor, moved: &BrokerCursor) {
    c.rewind_from = moved.rewind_from;
    c.rewind_lost = moved.rewind_lost;
    c.reattach_live = moved.reattach_live;
}

impl CursorRules for BridgeCursor {
    fn admit_frame(&self, c: &mut Cursor, chunk: &[u8], offset: u64) -> Option<(usize, u64)> {
        let mut held = broker_cursor(c);
        let admitted = admit_frame(&mut held, chunk, offset).map(|(rest, at)| (chunk.len() - rest.len(), at));
        keep(c, &held);
        admitted
    }

    fn abandon_rewind(&self, c: &mut Cursor) {
        let mut held = broker_cursor(c);
        abandon_rewind(&mut held);
        keep(c, &held);
    }

    fn close_after_tail(&self, c: &Cursor, end_offset: Option<u64>) -> TailClose {
        match tail_plan(&broker_cursor(c), end_offset) {
            Tail::Now => TailClose::Now,
            Tail::Skip { gap, why } => TailClose::Skip { gap, why },
            Tail::Fetch { from, gap } => TailClose::Fetch { from, gap },
        }
    }
}
