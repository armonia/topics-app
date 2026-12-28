//! What it costs to learn that a chat waits for nobody. A test file of its own: the
//! allocator counts for the whole process.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};

use serde_json::json;
use topics_server_chat_around::waiting_ask::waiting_ask_started_at;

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

/// The turn ceiling asks this of every open chat, at every admission and every two
/// seconds while somebody is in line: a long turn must not be parsed each time.
#[test]
fn a_long_turn_that_waits_for_nobody_is_not_parsed() {
    let tool = |i: usize, status: &str| json!({ "kind": "tool", "toolCall": { "id": format!("t{i}"), "status": status, "startedAt": 7, "result": "x".repeat(4_000) } });
    let mut blocks: Vec<_> = (0..500).map(|i| tool(i, "success")).collect();
    let quiet = serde_json::to_string(&blocks).unwrap();
    blocks.push(tool(500, "waiting_for_input"));
    let asking = serde_json::to_string(&blocks).unwrap();

    let before = ALLOCATED.load(Ordering::Relaxed);
    assert_eq!(waiting_ask_started_at(Some("[]"), Some(&quiet), Some(1.0), false), None);
    let spent = ALLOCATED.load(Ordering::Relaxed) - before;
    assert!(spent < 64 * 1024, "{spent} bytes allocated to read a row of {} that waits for nobody", quiet.len());
    assert_eq!(waiting_ask_started_at(Some("[]"), Some(&asking), Some(1.0), false), Some(7.0));
}
