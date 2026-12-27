//! The pieces of `report.rs` that decide something on their own.

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_fleet::api::nodes::{NodeCallError, NodeError as PairedError, NodeFailureReason, NODE_STALL_MS};
use topics_server_remote_agents::cloud::api::CloudError;

use super::*;
use crate::App;

fn lane() -> RemoteNodes {
    let dir = std::env::temp_dir();
    let bun = topics_server_core::Bun::new(0, "");
    let ctx = topics_server_core::Ctx {
        db: topics_server_core::Db::new(None, []),
        home: dir.clone(),
        data_dir: dir.clone(),
        caller: topics_server_core::Caller::unknown(),
        events: topics_server_core::Events::new(bun.clone()),
        bun,
    };
    // Nothing is installed: these rules read only what they are handed.
    RemoteNodes { app: Arc::new(App { ctx, root: dir, port: 0, services: Default::default() }) }
}

fn said(author: &str, kind: &str, content: &str, at: &str) -> Value {
    json!({ "author": author, "kind": kind, "content": content, "createdAt": at })
}

#[tokio::test]
async fn only_a_persons_words_after_the_brief_count() {
    let lane = lane();
    let briefed = "2026-01-01T10:00:00.000Z";
    let late = "2026-01-01T10:05:00.000Z";
    let not_counted = [
        said("user", "comment", "written before the brief", "2026-01-01T09:00:00.000Z"),
        said("agent", "comment", "the agent on the node", late),
        said("user", "status", "a status row", late),
        said("system", "service", "a service row", late),
        json!({ "author": "user", "kind": "comment", "quiet": true, "content": "a quiet note", "createdAt": late }),
    ];
    assert!(!has_late_person_comment(&lane, &not_counted, briefed));
    let counted = [said("user", "comment", "please also cover Windows", late)];
    assert!(has_late_person_comment(&lane, &counted, briefed));
    assert!(!has_late_person_comment(&lane, &counted, "not a date"));
    assert!(is_thread_speech(&lane, &counted[0]) && !is_thread_speech(&lane, &not_counted[3]));
}

#[tokio::test]
async fn a_run_that_never_moves_is_stalled_and_a_moving_one_is_not() {
    let lane = lane();
    let report = json!({ "status": "in_progress", "dispatchState": "working", "comments": [] });
    let first = observe_run(&lane, &Value::Null, &report, 1_000, Some(1_000));
    assert_eq!(first["stalled"], false);
    let later = 1_000 + NODE_STALL_MS;
    let still = observe_run(&lane, &first["watch"], &report, later, Some(1_000));
    assert_eq!(still["stalled"], true, "{still}");

    let moved = json!({ "status": "in_progress", "dispatchState": "working", "comments": [{ "id": "c1" }] });
    let again = observe_run(&lane, &first["watch"], &moved, later, Some(1_000));
    assert_eq!((again["stalled"].as_bool(), again["watch"]["since"].as_i64()), (Some(false), Some(later)), "{again}");
}

#[test]
fn a_failed_call_keeps_what_the_lane_branches_on() {
    let paired = paired_error(NodeCallError::Node(PairedError { reason: NodeFailureReason::BranchUnreachable, message: "no origin".into(), status: Some(422) }));
    assert_eq!((paired.node, paired.reason.as_deref(), paired.status), (true, Some("branch_unreachable"), Some(422)));
    let cloud = cloud_error(CloudError::Api { status: 404, message: "no session".into() });
    assert_eq!((cloud.node, cloud.reason.as_deref(), cloud.status), (false, None, Some(404)));
    let account = cloud_error(CloudError::Setup { message: "sign in".into(), account: None, refused: false });
    assert_eq!(account.reason.as_deref(), Some("cloud_setup"));
}
