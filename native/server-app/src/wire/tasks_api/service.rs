//! The port groups that are the card service itself: constants, `TaskService`,
//! fan-out attempts, the dispatcher (which is not translated), the pure readers
//! of `shared/*` and the event stream.

use serde_json::Value;
use topics_server_tasks_api::Answer;

use super::{arg, Env};

mod cards;
mod constants;
mod dispatcher;
mod rules;

/// `None`: not a port of this group.
pub(super) fn call(env: &Env, name: &str, args: &[Value]) -> Option<Answer> {
    if name == "constants" {
        return Some(Ok(constants::all()));
    }
    if name == "broadcast" {
        env.app.ctx.events.publish(arg(args, 0).clone());
        return Some(Ok(Value::Null));
    }
    cards::call(env, name, args)
        .or_else(|| dispatcher::call(name, args))
        .or_else(|| rules::call(env, name, args))
}

/// `args[i]` when it is a string, else empty.
fn text(args: &[Value], i: usize) -> String {
    arg(args, i).as_str().unwrap_or_default().to_string()
}
