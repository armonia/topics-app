//! The ports of the task routes about who is asking (identity, grants, the
//! person's gestures) and about what `ctx` holds (topics, streams, stores).
//! Nothing is granted by default: what cannot be judged here is an error.

use serde_json::{json, Value};
use topics_server_chat::checks::global_orchestrator_session as orchestrator;
use topics_server_shared::server::abort_cause;
use topics_server_shared::server::message_route::party_for_guest;
use topics_server_tasks_api::{Answer, PortError};

use super::{arg, Env};

mod delegated;
mod grants;
pub(super) mod signer;
pub(crate) use signer::request_author;
pub(crate) use store::media_allowed;
pub(in crate::wire::tasks_api) mod store;

pub(super) fn call(env: &Env, name: &str, args: &[Value]) -> Option<Answer> {
    people(env, name, args).or_else(|| stores(env, name, args))
}

/// A string argument; `null` and what is not a string read as empty, which names nothing.
fn text(args: &[Value], i: usize) -> &str {
    arg(args, i).as_str().unwrap_or("")
}

/// "Request identity and people".
fn people(env: &Env, name: &str, args: &[Value]) -> Option<Answer> {
    let headers = || signer::Headers::of(arg(args, 0));
    Some(match name {
        "resolve_principals" => store::read(env, |db| grants::resolve_principals(db, text(args, 0))),
        "readable_task_ids" => {
            let principals = grants::principals_of(arg(args, 0));
            store::read(env, |db| grants::readable_task_ids(db, &principals)).map(|ids| json!(ids))
        }
        "level_for" => {
            let principals = grants::principals_of(arg(args, 0));
            store::read(env, |db| grants::level_for_task(db, &principals, text(args, 1))).map(|level| json!(level))
        }
        "comments_for_guest" => {
            let principals = grants::principals_of(arg(args, 0));
            let mut comments = arg(args, 1).clone();
            store::read(env, |db| {
                let shared = |kind: &str, id: &str| grants::has_grant(db, &principals, kind, id).unwrap_or(false);
                for comment in comments.as_array_mut().into_iter().flatten() {
                    if let Some(sender) = comment.get_mut("sender") {
                        *sender = party_for_guest(sender, &shared);
                    }
                }
                Ok(comments)
            })
        }
        "meets_level" => Ok(json!(grants::meets_level(text(args, 0), text(args, 1)))),
        "live_agent_start_capability" => live_capability(env, args),
        "queue_delegated_run" => queue_run(env, arg(args, 0).clone()),
        "request_signer" => Ok(json!(signer::request_signer(env, &headers()))),
        "is_verified_person" => signer::is_verified_person(env, &headers()).map(|v| json!(v)),
        "is_person_by_interface" => Ok(json!(signer::is_person_by_interface(env, &headers()))),
        "person_only_body" => Ok(signer::person_only_body(text(args, 0))),
        "session_proof" => signer::session_proof(&headers(), text(args, 1)).map(|p| json!(p.as_str())),
        // `true`: the HTTP door drops the header, so one that is here was built by the server.
        "stop_cause_of" => Ok(json!(abort_cause::stop_cause_of(true, arg(args, 1)))),
        "resolve_created_by" => Ok(json!(signer::resolve_created_by(&headers(), arg(args, 1)))),
        "resolve_created_source" => Ok(json!(signer::resolve_created_source(&headers(), arg(args, 1)))),
        "known_topic_id" => store::read(env, |db| {
            Ok(topics_server_agents_around::services::created_by::known_topic_id(db, Some(arg(args, 0))))
        })
        .map(|id| json!(id)),
        _ => return None,
    })
}

fn live_capability(env: &Env, args: &[Value]) -> Answer {
    let principals = grants::principals_of(arg(args, 0));
    // Without this computer's id the machine filter would widen: an error, which the route refuses.
    let local = store::local_machine_id(env)?;
    store::read(env, |db| delegated::live_capability(db, &principals, text(args, 1), &local, topics_server_core::js::now_ms()))
}

fn queue_run(env: &Env, input: Value) -> Answer {
    store::write(env, move |db| Ok(delegated::queue_run(db, &input, topics_server_core::js::now_ms())))?
        .map(|()| Value::Null)
        .map_err(PortError::new)
}

/// "Topics, streams, stores (ctx)".
fn stores(env: &Env, name: &str, args: &[Value]) -> Option<Answer> {
    Some(match name {
        "topic_by_session_key" => store::topic_by_session_key(env, text(args, 0)),
        "topic_by_id" => store::topic_by_id(env, text(args, 0)),
        "archive_topic_fully" => store::archive_topic_fully(env, arg(args, 0).as_str().unwrap_or_default()),
        "stream_of" => store::stream(env, text(args, 0)),
        "streaming_message_id" => store::stream(env, text(args, 0)).map(|s| s["messageId"].clone()),
        "message_by_id" => store::message_by_id(env, text(args, 0)),
        "machine_get" => store::machine_get(env, text(args, 0)),
        "machine_upsert_local_id" => store::local_machine_id(env).map(|id| json!(id)),
        "is_node_card" => store::is_node_card(env, arg(args, 0)),
        "worktree_get" => store::worktree_get(env, text(args, 0)),
        "worktree_delete" => store::worktree_delete(env, text(args, 0)),
        "project_store_path" => store::project_store_path(env, text(args, 0)),
        "terminal_session_cwd" => store::terminal_session_cwd(env, text(args, 0)),
        "is_global_orchestrator_session" => {
            store::read(env, |db| Ok(orchestrator::is_global_orchestrator_session(db, text(args, 0)))).map(|v| json!(v))
        }
        "eligible_global_orchestrator" => store::read(env, |db| Ok(orchestrator::eligible_session_by_session_key(db, text(args, 0))))
            .map(|session| json!(session)),
        "is_path_allowed" => Ok(json!(store::is_path_allowed(env, text(args, 0)))),
        "file_exists" => Ok(json!(std::path::Path::new(text(args, 0)).exists())),
        "file_size" => Ok(store::file_size(text(args, 0))),
        "image_shape_of" => Ok(store::image_shape_of(text(args, 0))),
        "is_blank_like_image" => Ok(json!(store::is_blank_like(arg(args, 0)))),
        "is_previewable_path" => Ok(json!(store::is_previewable(text(args, 0)))),
        _ => return None,
    })
}
