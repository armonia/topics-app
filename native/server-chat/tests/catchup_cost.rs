//! What it costs to show a window a turn in flight. A test file of its own: the
//! allocator counts for the whole process.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_chat::api::{build_stream_catchup_frame, CatchupStream};
use topics_server_chat::ports::LeanToolCall;

struct Counting;

static ALLOCATED: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOCATED.fetch_add(layout.size(), Ordering::Relaxed);
        System.alloc(layout)
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        System.dealloc(ptr, layout)
    }
}

#[global_allocator]
static COUNTING: Counting = Counting;

/// A finished call without its output, as the server trims it.
struct Lean;

impl LeanToolCall for Lean {
    fn strip(&self, call: &Value) -> Option<Value> {
        Some(json!({ "id": call["id"], "status": call["status"] }))
    }
}

/// Several windows connect in the same second after a restart, and each is shown every turn
/// in flight: the outputs it does not ship must not be copied for it.
/// @covers PERF-REATTACH-01
#[test]
fn the_outputs_a_window_is_not_sent_are_not_copied_for_it() {
    let blocks: Vec<Value> = (0..200).map(|i| json!({ "kind": "tool", "toolCall": { "id": format!("t{i}"), "status": "success", "result": "x".repeat(20_000) } })).collect();
    let stream = CatchupStream { content: "so far".into(), message_id: "m".into(), replayed_blocks: Some(Arc::new(blocks)), ..Default::default() };

    let before = ALLOCATED.load(Ordering::Relaxed);
    let frame = build_stream_catchup_frame("topic:a", Some("a"), &stream.clone(), &json!({}), &Lean);
    let spent = ALLOCATED.load(Ordering::Relaxed) - before;

    assert!(spent < 1024 * 1024, "{spent} bytes allocated for a frame that ships none of its 4 MB of outputs");
    assert_eq!(frame["reattached"], true);
    assert_eq!(frame["blocks"].as_array().map(Vec::len), Some(200));
    assert_eq!(frame["blocks"][7], json!({ "kind": "tool", "toolCall": { "id": "t7", "status": "success" } }));
}
