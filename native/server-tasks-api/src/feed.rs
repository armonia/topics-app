//! The general board, read whole or a page at a time (FEEDCOST-06).

use serde_json::{json, Value};
use topics_server_core::page;

use crate::call::{object, Call};
use crate::ports::PortError;

/// How many CLOSED cards the global feed carries.
pub(crate) const DONE_FEED_LIMIT: u32 = 120;
/// How long the later pages of one walk of the feed are cut from what its first page read.
const FEED_WALK_FOR: std::time::Duration = std::time::Duration::from_secs(10);

/// The rows of the general board as its first page found them, for the pages after it.
#[derive(Debug)]
pub(crate) struct FeedWalk {
    pub status: Option<String>,
    pub read_at: std::time::Instant,
    pub rows: Vec<Value>,
}

/// The whole feed, in the order of the service.
pub(crate) fn feed_rows(call: &Call, wanted: Value) -> Result<Value, PortError> {
    let input = object([
        ("scope", Some(json!("all"))),
        ("status", Some(wanted).filter(|s| !s.is_null())),
        ("rootsOnly", Some(json!(true))),
        ("includeOrphanSubtasks", Some(json!(true))),
        ("doneLimit", Some(json!(DONE_FEED_LIMIT))),
    ]);
    call.ports.to_feed_task(call.ports.svc_list(input)?)
}

/// One page (FEEDCOST-06), cut in id order so that a card that moves changes its own page only.
///
/// The first page reads the board, the others are cut from that same read: each page
/// used to read the whole board again, six times for one refresh of a window. A page
/// is never older than the first one of its walk, and a new walk always reads.
pub(crate) fn feed_page(call: &Call, status: Option<String>, wanted: Value, from: usize) -> Result<Value, PortError> {
    let kept = || call.api.feed_walk.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let same_walk = kept().take().filter(|walk| from > 0 && walk.status == status && walk.read_at.elapsed() < FEED_WALK_FOR);
    let walk = match same_walk {
        Some(walk) => walk,
        None => {
            let read_at = std::time::Instant::now();
            let mut rows = match feed_rows(call, wanted)? {
                Value::Array(rows) => rows,
                _ => Vec::new(),
            };
            rows.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
            FeedWalk { status, read_at, rows }
        }
    };
    let (rows, next) = page::take_page(&walk.rows, from);
    let body = json!({ "tasks": rows, "next": next });
    // Nothing is held once the last page has left.
    if next.is_some() {
        *kept() = Some(walk);
    }
    Ok(body)
}
